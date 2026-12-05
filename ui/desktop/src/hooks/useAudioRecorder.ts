import { useState, useRef, useCallback, useEffect } from 'react';
import { getDictationConfig, transcribeDictation } from '../acp/dictation';
import { useConfig } from '../components/ConfigContext';
import type { DictationProvider } from '../types/dictation';
import { errorMessage } from '../utils/conversionUtils';

interface UseAudioRecorderOptions {
  // Receives the whole transcript of the current recording every time it changes.
  // Earlier text may be revised: interim results are replaced by final ones.
  onTranscript: (text: string) => void;
  onError: (message: string) => void;
}

const SAMPLE_RATE = 16000;
const SILENCE_MS = 800;
// RMS threshold for speech detection. Audio samples are Float32 in [-1, 1] range.
// 0.015 (~1.5% of full-scale) distinguishes normal speech from background noise
// without clipping early speech onsets. Determined empirically for 16kHz mono input.
const RMS_THRESHOLD = 0.015;
// Speech starts only after this much continuous loud audio, so clicks and key
// presses (a few ms each) never open an utterance. Whisper turns such near-silent
// chunks into "Thank you." / "Bye." hallucinations.
const ONSET_MS = 100;
// Short quiet gaps allowed inside the onset run.
const ONSET_GAP_MS = 30;
// Utterances with less loud audio than this in total are dropped.
const MIN_VOICED_MS = 200;
// Audio kept from before the onset so the first syllable is not clipped.
const PRE_ROLL_MS = 400;
// While speaking, re-transcribe the utterance after this much new audio to show
// the words live. Only one interim request per utterance is in flight at a time.
const INTERIM_EVERY_MS = 1000;
// Long monologues are cut into utterances of at most this length.
const MAX_UTTERANCE_MS = 30000;

// Whole-utterance outputs that Whisper-style models produce from noise or silence.
const HALLUCINATIONS = new Set([
  'thank you',
  'thank you very much',
  'thank you so much',
  'thanks',
  'thanks for watching',
  'thank you for watching',
  'thanks for watching and see you next time',
  'please subscribe',
  'bye',
  'bye bye',
  'goodbye',
  'you',
  'so',
  'okay',
  'продолжение следует',
  'спасибо за просмотр',
  'субтитры сделал dimatorzok',
  'субтитры создавал dimatorzok',
]);
const HALLUCINATION_PREFIXES = ['редактор субтитров', 'субтитры сделал', 'субтитры создавал'];

export function isLikelyHallucination(text: string): boolean {
  const normalized = text
    .toLowerCase()
    .replace(/[\p{P}\p{S}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return true;
  return (
    HALLUCINATIONS.has(normalized) ||
    HALLUCINATION_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  );
}

function cleanTranscript(text: string): string {
  // Drop "(music)", "[BLANK_AUDIO]" style annotations.
  const cleaned = text
    .replace(/\([^)]*\)|\[[^\]]*\]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return isLikelyHallucination(cleaned) ? '' : cleaned;
}

const msToSamples = (ms: number) => (ms * SAMPLE_RATE) / 1000;

interface Segment {
  text: string;
  final: boolean;
}

interface Utterance {
  index: number;
  chunks: Float32Array[];
  samples: number;
  voicedSamples: number;
  samplesAtLastInterim: number;
  interimInFlight: boolean;
}

interface RecorderGeneration {
  audioContext: AudioContext | null;
  cancelled: boolean;
  stopped: boolean;
  pendingTranscriptions: number;
  segments: Segment[];
  waiters: ((text: string) => void)[];
  stream: MediaStream | null;
  worklet: AudioWorkletNode | null;
}

function newGeneration(): RecorderGeneration {
  return {
    audioContext: null,
    cancelled: false,
    stopped: false,
    pendingTranscriptions: 0,
    segments: [],
    waiters: [],
    stream: null,
    worklet: null,
  };
}

function transcriptOf(generation: RecorderGeneration): string {
  return generation.segments
    .map((segment) => segment.text)
    .filter(Boolean)
    .join(' ');
}

function releaseAudio(generation: RecorderGeneration) {
  const worklet = generation.worklet;
  generation.worklet = null;
  if (worklet) {
    worklet.port.onmessage = null;
    worklet.disconnect();
  }

  const audioContext = generation.audioContext;
  generation.audioContext = null;
  if (audioContext) {
    void audioContext.close();
  }

  const stream = generation.stream;
  generation.stream = null;
  stream?.getTracks().forEach((track) => track.stop());
}

function cleanupGeneration(generation: RecorderGeneration) {
  generation.cancelled = true;
  releaseAudio(generation);
  const waiters = generation.waiters;
  generation.waiters = [];
  waiters.forEach((resolve) => resolve(''));
}

// Resolve worklet URL at runtime from window.location so it works under both
// the dev server (http://localhost) and packaged builds (file://).
const WORKLET_URL = new URL('audio-capture-worklet.js', window.location.href.split('#')[0]).href;

function encodeWav(samples: Float32Array, sampleRate: number): ArrayBuffer {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const w = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  w(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  w(8, 'WAVE');
  w(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  w(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  let o = 44;
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    o += 2;
  }
  return buf;
}

function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

function mergeSamples(chunks: Float32Array[]): Float32Array {
  const total = chunks.reduce((length, chunk) => length + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onloadend = () => resolve((r.result as string).split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(blob);
  });
}

export const useAudioRecorder = ({ onTranscript, onError }: UseAudioRecorderOptions) => {
  const [isRecording, setIsRecording] = useState(false);
  const [isTranscribing, setIsTranscribing] = useState(false);
  const [isEnabled, setIsEnabled] = useState(false);
  const [provider, setProvider] = useState<DictationProvider | null>(null);

  const { read, config } = useConfig();

  const activeGenerationRef = useRef<RecorderGeneration | null>(null);
  const mountedRef = useRef(true);

  // VAD state (all refs to avoid re-render/stale closure issues)
  const utteranceRef = useRef<Utterance | null>(null);
  const preRollRef = useRef<Float32Array[]>([]);
  const onsetSamplesRef = useRef(0);
  const onsetGapSamplesRef = useRef(0);
  const silenceStartRef = useRef(0);
  const providerRef = useRef(provider);
  providerRef.current = provider;

  // Keep callback refs fresh
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    const check = async () => {
      try {
        const val = await read('voice_dictation_provider', false);
        const pref = (val as DictationProvider) || null;
        if (!pref) {
          setIsEnabled(false);
          setProvider(null);
          return;
        }
        const providers = await getDictationConfig();
        setIsEnabled(!!providers[pref]?.configured);
        setProvider(pref);
      } catch (error) {
        console.error('Failed to check dictation config:', error);
        setIsEnabled(false);
        setProvider(null);
      }
    };
    check();
  }, [read, config]);

  const resetSpeech = useCallback(() => {
    utteranceRef.current = null;
    preRollRef.current = [];
    onsetSamplesRef.current = 0;
    onsetGapSamplesRef.current = 0;
    silenceStartRef.current = 0;
  }, []);

  const isLive = useCallback(
    (generation: RecorderGeneration) =>
      mountedRef.current && activeGenerationRef.current === generation && !generation.cancelled,
    []
  );

  const settle = useCallback(
    (generation: RecorderGeneration) => {
      if (generation.pendingTranscriptions > 0 || !isLive(generation)) return;
      setIsTranscribing(false);
      if (generation.stopped) {
        activeGenerationRef.current = null;
        generation.cancelled = true;
        const waiters = generation.waiters;
        generation.waiters = [];
        const text = transcriptOf(generation);
        waiters.forEach((resolve) => resolve(text));
      }
    },
    [isLive]
  );

  const updateSegment = useCallback(
    (generation: RecorderGeneration, index: number, text: string, final: boolean) => {
      const segment = generation.segments[index];
      if (!segment || (segment.final && !final)) return;
      segment.text = text;
      segment.final = final;
      onTranscriptRef.current(transcriptOf(generation));
    },
    []
  );

  const transcribe = useCallback(
    async (
      generation: RecorderGeneration,
      index: number,
      samples: Float32Array,
      final: boolean
    ) => {
      const prov = providerRef.current;
      if (!prov || !isLive(generation)) return;

      generation.pendingTranscriptions++;
      setIsTranscribing(true);

      try {
        const wav = new Blob([encodeWav(samples, SAMPLE_RATE)], { type: 'audio/wav' });
        const base64 = await blobToBase64(wav);
        if (!isLive(generation)) return;

        const text = await transcribeDictation(base64, 'audio/wav', prov);
        if (isLive(generation)) {
          updateSegment(generation, index, cleanTranscript(text ?? ''), final);
        }
      } catch (error) {
        if (isLive(generation) && final) {
          updateSegment(generation, index, '', true);
          onErrorRef.current(errorMessage(error));
        }
      } finally {
        generation.pendingTranscriptions--;
        settle(generation);
      }
    },
    [isLive, settle, updateSegment]
  );

  const finishUtterance = useCallback(
    (generation: RecorderGeneration) => {
      const utterance = utteranceRef.current;
      utteranceRef.current = null;
      silenceStartRef.current = 0;
      if (!utterance || !isLive(generation)) return;

      if (utterance.voicedSamples < msToSamples(MIN_VOICED_MS)) {
        updateSegment(generation, utterance.index, '', true);
        return;
      }
      void transcribe(generation, utterance.index, mergeSamples(utterance.chunks), true);
    },
    [isLive, transcribe, updateSegment]
  );

  const handleSamples = useCallback(
    (samples: Float32Array, generation: RecorderGeneration) => {
      if (!isLive(generation) || generation.stopped) return;

      const now = Date.now();
      const chunk = new Float32Array(samples);
      const loud = rms(samples) > RMS_THRESHOLD;
      let utterance = utteranceRef.current;

      if (!utterance) {
        preRollRef.current.push(chunk);
        let preRollSamples = preRollRef.current.reduce((n, c) => n + c.length, 0);
        while (preRollSamples > msToSamples(PRE_ROLL_MS) && preRollRef.current.length > 1) {
          preRollSamples -= preRollRef.current.shift()!.length;
        }

        if (loud) {
          onsetSamplesRef.current += chunk.length;
          onsetGapSamplesRef.current = 0;
        } else if (onsetSamplesRef.current > 0) {
          onsetGapSamplesRef.current += chunk.length;
          if (onsetGapSamplesRef.current > msToSamples(ONSET_GAP_MS)) {
            onsetSamplesRef.current = 0;
            onsetGapSamplesRef.current = 0;
          }
        }
        if (onsetSamplesRef.current < msToSamples(ONSET_MS)) return;

        utterance = {
          index: generation.segments.length,
          chunks: preRollRef.current,
          samples: preRollSamples,
          voicedSamples: onsetSamplesRef.current,
          samplesAtLastInterim: 0,
          interimInFlight: false,
        };
        generation.segments.push({ text: '', final: false });
        utteranceRef.current = utterance;
        preRollRef.current = [];
        onsetSamplesRef.current = 0;
        onsetGapSamplesRef.current = 0;
        silenceStartRef.current = 0;
        // The onset chunk is already in the pre-roll.
      } else {
        utterance.chunks.push(chunk);
        utterance.samples += chunk.length;
        if (loud) utterance.voicedSamples += chunk.length;
      }

      if (loud) {
        silenceStartRef.current = 0;
      } else if (silenceStartRef.current === 0) {
        silenceStartRef.current = now;
      } else if (now - silenceStartRef.current > SILENCE_MS) {
        finishUtterance(generation);
        return;
      }

      if (utterance.samples >= msToSamples(MAX_UTTERANCE_MS)) {
        finishUtterance(generation);
        return;
      }

      if (
        !utterance.interimInFlight &&
        utterance.samples - utterance.samplesAtLastInterim >= msToSamples(INTERIM_EVERY_MS) &&
        utterance.voicedSamples >= msToSamples(MIN_VOICED_MS)
      ) {
        const current = utterance;
        current.samplesAtLastInterim = current.samples;
        current.interimInFlight = true;
        void transcribe(generation, current.index, mergeSamples(current.chunks), false).finally(
          () => {
            current.interimInFlight = false;
          }
        );
      }
    },
    [finishUtterance, isLive, transcribe]
  );

  const cancelRecording = useCallback(() => {
    const generation = activeGenerationRef.current;
    activeGenerationRef.current = null;
    if (generation) cleanupGeneration(generation);
    resetSpeech();

    if (mountedRef.current) {
      setIsRecording(false);
      setIsTranscribing(false);
    }
  }, [resetSpeech]);

  // Stops listening and resolves with the final transcript once every pending
  // transcription has landed ('' if the recording is cancelled meanwhile).
  const stopRecording = useCallback((): Promise<string> => {
    const generation = activeGenerationRef.current;
    if (!generation || generation.cancelled) {
      cancelRecording();
      return Promise.resolve('');
    }
    if (generation.stopped) {
      return new Promise((resolve) => generation.waiters.push(resolve));
    }

    generation.stopped = true;
    releaseAudio(generation);
    finishUtterance(generation);
    resetSpeech();
    if (mountedRef.current) setIsRecording(false);

    const done = new Promise<string>((resolve) => generation.waiters.push(resolve));
    settle(generation);
    return done;
  }, [cancelRecording, finishUtterance, resetSpeech, settle]);

  const startRecording = useCallback(async () => {
    if (!isEnabled) {
      onErrorRef.current('Voice dictation is not enabled');
      return;
    }

    cancelRecording();
    const generation = newGeneration();
    activeGenerationRef.current = generation;

    try {
      const preferredMic = await read('voice_dictation_preferred_mic', false);
      if (!isLive(generation) || generation.stopped) return;

      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      };
      if (preferredMic && typeof preferredMic === 'string') {
        audioConstraints.deviceId = { exact: preferredMic };
      }

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
      } catch (e) {
        if (!isLive(generation) || generation.stopped) return;
        if (
          preferredMic &&
          e instanceof DOMException &&
          (e.name === 'NotFoundError' || e.name === 'OverconstrainedError')
        ) {
          delete audioConstraints.deviceId;
          stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
        } else {
          throw e;
        }
      }
      generation.stream = stream;
      if (!isLive(generation) || generation.stopped) {
        releaseAudio(generation);
        return;
      }

      const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
      generation.audioContext = ctx;

      await ctx.audioWorklet.addModule(WORKLET_URL);
      if (!isLive(generation) || generation.stopped) {
        releaseAudio(generation);
        return;
      }

      const source = ctx.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(ctx, 'audio-capture');
      generation.worklet = worklet;

      worklet.port.onmessage = (e: MessageEvent<Float32Array>) => handleSamples(e.data, generation);

      // Connect through silent gain to keep worklet processing alive
      const silence = ctx.createGain();
      silence.gain.value = 0;
      source.connect(worklet);
      worklet.connect(silence);
      silence.connect(ctx.destination);

      if (isLive(generation)) {
        setIsRecording(true);
      }
    } catch (error) {
      const isCurrent = isLive(generation) && !generation.stopped;
      if (activeGenerationRef.current === generation) {
        activeGenerationRef.current = null;
      }
      cleanupGeneration(generation);
      if (isCurrent) {
        resetSpeech();
        setIsRecording(false);
        setIsTranscribing(false);
        onErrorRef.current(errorMessage(error));
      }
    }
  }, [cancelRecording, handleSamples, isEnabled, isLive, read, resetSpeech]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelRecording();
    };
  }, [cancelRecording]);

  return {
    isEnabled,
    dictationProvider: provider,
    isRecording,
    isTranscribing,
    startRecording,
    stopRecording,
    cancelRecording,
  };
};

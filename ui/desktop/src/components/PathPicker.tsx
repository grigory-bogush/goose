// A keyboard-first folder picker, ported from MD Viewer's path widget (its tickets 14 and 31): type or paste
// an absolute path (/…, ~/…, a file:// URL, a quoted or shell-escaped path), Tab completes the last segment,
// a typo gets "did you mean", recent folders and a folder on the clipboard are offered, and Browse… opens the
// Finder dialog as a fallback (its path goes into the field).
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Clipboard, Folder, FolderOpen, Home } from 'lucide-react';
import * as PQ from '../utils/pathQuery';

type Icon = 'dir' | 'accept' | 'home' | 'clip' | 'warn';

interface ItemRow {
  sep?: undefined;
  icon: Icon;
  name: React.ReactNode;
  mono?: boolean;
  desc?: string | null;
  hint?: string;
  err?: boolean;
  accept?: boolean;
  run?: () => void;
  // Tab: what goes into the field.
  complete?: string;
  // ⌘↵: take this folder at once instead of going in.
  cmdRun?: () => void;
}
type Row = ItemRow | { sep: string };

interface PathPickerProps {
  open: boolean;
  title: string;
  verb: string;
  current?: string;
  recent: string[];
  onPick: (dir: string) => void;
  onClose: () => void;
}

const ICONS: Record<Icon, React.ReactNode> = {
  dir: <Folder className="h-3.5 w-3.5 text-amber-500" />,
  accept: <FolderOpen className="h-3.5 w-3.5 text-blue-500" />,
  home: <Home className="h-3.5 w-3.5 text-blue-500" />,
  clip: <Clipboard className="h-3.5 w-3.5 text-blue-500" />,
  warn: <AlertTriangle className="h-3.5 w-3.5 text-red-500" />,
};

const isItem = (r: Row | undefined): r is ItemRow => !!r && !('sep' in r && r.sep !== undefined);

// ↵ on a row; ⌘↵ takes a folder at once instead of going in.
const activate = (r: Row | undefined, meta: boolean) => {
  if (!isItem(r)) return;
  if (meta) (r.cmdRun || (r.accept ? r.run : undefined))?.();
  else r.run?.();
};

export const PathPicker: React.FC<PathPickerProps> = ({
  open,
  title,
  verb,
  current,
  recent,
  onPick,
  onClose,
}) => {
  const [query, setQueryState] = useState('');
  const [rows, setRows] = useState<Row[]>([]);
  const [sel, setSel] = useState(-1);
  const [isPath, setIsPath] = useState(false);
  // The query the rows were built for: until it matches what is typed, the rows are stale.
  const [rowsFor, setRowsFor] = useState<string | null>(null);
  const [home, setHome] = useState('');
  const [clip, setClip] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const browsing = useRef(false);
  // ↵ pressed before the rows for the typed text came in: run it once they do.
  const pendingEnter = useRef<{ meta: boolean } | null>(null);
  // The latest callbacks, so that a parent passing new closures on each render does not rebuild the rows (and
  // reset the selection) every time.
  const onPickRef = useRef(onPick);
  const onCloseRef = useRef(onClose);
  useLayoutEffect(() => {
    onPickRef.current = onPick;
    onCloseRef.current = onClose;
  });

  const close = useCallback(() => {
    seq.current++;
    pendingEnter.current = null;
    onCloseRef.current();
  }, []);

  const pick = useCallback((dir: string) => {
    seq.current++;
    pendingEnter.current = null;
    onPickRef.current(dir);
  }, []);

  const setQuery = useCallback((text: string) => {
    setQueryState(text);
    inputRef.current?.focus();
  }, []);

  // Opening: reset, learn the home folder, offer a folder that is on the clipboard.
  useEffect(() => {
    if (!open) return;
    setQueryState('');
    setClip(null);
    // Never show (or run) the rows left from the last time it was open.
    setRows([]);
    setSel(-1);
    setIsPath(false);
    setRowsFor(null);
    pendingEnter.current = null;
    let alive = true;
    void (async () => {
      const h = await window.electron.homeDir();
      if (!alive) return;
      setHome(h);
      const text = await window.electron.clipboardPath();
      const q = text ? PQ.parse(text, h) : null;
      if (!q || q.kind !== 'abs') return;
      const info = await window.electron.pathInfo(q.path);
      if (alive && info.kind === 'dir') setClip(info.abs);
    })();
    // Focus once the opener (a menu, a dialog) has finished moving focus around.
    const focusTimer = setTimeout(() => inputRef.current?.focus(), 50);
    return () => {
      alive = false;
      clearTimeout(focusTimer);
    };
  }, [open]);

  // The rows for what is typed.
  useEffect(() => {
    if (!open || !home) return;
    const my = ++seq.current;
    const typedWithTilde = query.trim().replace(/^["']/, '').startsWith('~');
    const show = (abs: string) => (typedWithTilde ? PQ.tilde(abs, home) : abs);
    const dirText = (abs: string) => (abs === '/' ? '/' : show(abs) + '/');
    const where = (abs: string) => PQ.tilde(abs, home);

    const acceptRow = (abs: string): ItemRow => ({
      icon: 'accept',
      name: (
        <>
          {verb} <b className="text-blue-500">{PQ.basename(abs) || '/'}</b>
        </>
      ),
      desc: where(abs),
      accept: true,
      hint: '↵',
      run: () => pick(abs),
    });
    const entryRow = (dir: string, e: PQ.DirEntry): ItemRow => {
      const abs = PQ.join(dir, e.name);
      return {
        icon: 'dir',
        name: e.name + '/',
        mono: true,
        hint: '↵ go in',
        complete: dirText(abs),
        run: () => setQuery(dirText(abs)),
        cmdRun: () => pick(abs),
      };
    };
    const listRows = async (dir: string, seg: string, sep: string | null): Promise<Row[]> => {
      const ranked = PQ.rankEntries(await window.electron.listDir(dir), seg, {
        dirsOnly: true,
      }).slice(0, 60);
      return [...(sep && ranked.length ? [{ sep }] : []), ...ranked.map((e) => entryRow(dir, e))];
    };

    const build = async (): Promise<{ rows: Row[]; isPath: boolean }> => {
      const q = PQ.parse(query, home);
      if (q.kind !== 'abs') {
        // Not a path: the recent folders that match, and ~/ to start typing from.
        const text = q.text;
        const out: Row[] = [];
        if (!text && clip && clip !== current)
          out.push({ ...acceptRow(clip), icon: 'clip', hint: '↵ from the clipboard' });
        const found = recent
          .filter((d) => d && d !== current)
          .map((d) => ({ d, s: PQ.fuzzyScore(text, PQ.tilde(d, home)) }))
          .filter((x): x is { d: string; s: number } => x.s !== null);
        if (text) found.sort((a, b) => b.s - a.s);
        if (found.length) {
          out.push(
            { sep: 'Recent folders' },
            ...found.slice(0, 12).map(({ d }) => ({
              icon: 'dir' as const,
              name: PQ.basename(d) || '/',
              desc: PQ.tilde(PQ.dirname(d), home),
              hint: '↵ ' + verb.toLowerCase(),
              complete: PQ.tilde(d, home) + '/',
              run: () => pick(d),
            }))
          );
        }
        if (!text) {
          out.push({
            icon: 'home',
            name: '~/',
            mono: true,
            desc: 'the home folder — type a path from here',
            hint: '↵ go in',
            complete: '~/',
            run: () => setQuery('~/'),
          });
        } else if (!found.length) {
          out.push({
            icon: 'warn',
            err: true,
            name: (
              <>
                Type a path: <b>/…</b> or <b>~/…</b>
              </>
            ),
            desc: 'or Browse… for the Finder dialog',
          });
        }
        return { rows: out, isPath: false };
      }

      const info = await window.electron.pathInfo(q.path);
      if (info.kind === 'dir')
        return {
          rows: [acceptRow(info.abs), ...(await listRows(info.abs, '', 'Inside'))],
          isPath: true,
        };
      if (info.kind === 'file') {
        const dir = PQ.dirname(info.abs);
        return {
          rows: [
            {
              icon: 'warn',
              err: true,
              name: (
                <>
                  <b>{PQ.basename(info.abs)}</b> is a file, not a folder
                </>
              ),
              desc: 'in ' + where(dir),
            },
            {
              icon: 'dir',
              name: 'Use its folder',
              desc: where(dir),
              hint: 'Tab',
              complete: dirText(dir),
              run: () => setQuery(dirText(dir)),
            },
          ],
          isPath: true,
        };
      }
      // Missing: complete the last segment in its folder; failing that, say which segment is wrong and offer the
      // closest names in the last folder that exists. Tab puts one in place of the wrong one.
      const parent = PQ.dirname(q.path);
      const seg = PQ.basename(q.path);
      const deepest = info.deepest || '/';
      const missing = info.missing || '';
      if (deepest === parent) {
        const completions = await listRows(parent, seg, null);
        if (completions.length) return { rows: completions, isPath: true };
      }
      const bad = PQ.join(deepest, missing);
      const rest = q.path.slice(bad.length);
      const near = PQ.closest(
        (await window.electron.listDir(deepest)).filter((e) => e.dir),
        missing
      );
      return {
        rows: [
          {
            icon: 'warn',
            err: true,
            name: (
              <>
                No folder <b>{missing}</b>
              </>
            ),
            desc: 'in ' + where(deepest),
          },
          ...(near.length ? [{ sep: `In ${PQ.basename(deepest) || '/'}/ — closest first` }] : []),
          ...near.map((e, i) => {
            const fixed = show(PQ.join(deepest, e.name)) + (rest || '/');
            return {
              ...entryRow(deepest, e),
              desc: i === 0 ? 'did you mean' : null,
              hint: 'Tab fix',
              complete: fixed,
              run: () => setQuery(fixed),
            };
          }),
        ],
        isPath: true,
      };
    };

    void build().then((r) => {
      if (my !== seq.current) return;
      const first = r.rows.findIndex((x) => isItem(x) && !!x.run);
      setRows(r.rows);
      setIsPath(r.isPath);
      setSel(first);
      setRowsFor(query);
    });
  }, [open, home, query, clip, recent, current, verb, pick, setQuery]);

  // A ↵ that came before the rows for the typed text: run it once those rows are rendered (the keydown may have
  // seen the old rows even after the new ones arrived, so this waits for the render, not for the build).
  useEffect(() => {
    const pending = pendingEnter.current;
    if (!pending || rowsFor !== query) return;
    pendingEnter.current = null;
    activate(rows[sel], pending.meta);
  }, [rows, rowsFor, query, sel]);

  useLayoutEffect(() => {
    listRef.current?.querySelector('[data-sel="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [sel, rows]);

  const browse = useCallback(async () => {
    if (browsing.current) return;
    const typed = PQ.parse(query, home);
    browsing.current = true;
    let picked: string | null;
    try {
      picked = await window.electron.browseDirectory(
        typed.kind === 'abs' ? typed.path : current || null
      );
    } finally {
      browsing.current = false;
    }
    if (!picked) {
      inputRef.current?.focus();
      return;
    }
    setQuery(PQ.tilde(picked, home) + (picked !== '/' ? '/' : ''));
  }, [query, home, current, setQuery]);

  const move = (step: number) => {
    for (let i = sel + step; i >= 0 && i < rows.length; i += step) {
      const r = rows[i];
      if (isItem(r) && r.run) {
        setSel(i);
        return;
      }
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    const inp = e.currentTarget;
    const atEnd = inp.selectionStart === inp.value.length && inp.selectionEnd === inp.value.length;
    const fresh = rowsFor === query;
    const cur = rows[sel];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      move(e.key === 'ArrowDown' ? 1 : -1);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      // The rows on screen are for what was typed before (a paste, fast typing): wait for the current ones.
      if (!fresh) pendingEnter.current = { meta: e.metaKey };
      else activate(cur, e.metaKey);
    } else if (e.key === 'Tab' || (e.key === 'ArrowRight' && atEnd)) {
      if (e.key === 'Tab' || (fresh && isItem(cur) && cur.complete)) e.preventDefault();
      if (fresh && isItem(cur) && cur.complete) setQuery(cur.complete);
    } else if (
      e.key === 'Backspace' &&
      atEnd &&
      /[^/]\/$/.test(inp.value) &&
      inp.value.slice(0, -1).includes('/') &&
      PQ.parse(inp.value, home).kind === 'abs'
    ) {
      // Right after a "/", ⌫ goes up one folder.
      e.preventDefault();
      setQuery(inp.value.slice(0, inp.value.slice(0, -1).lastIndexOf('/') + 1));
    } else if (e.key === 'o' && e.metaKey) {
      e.preventDefault();
      void browse();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      close();
    }
  };

  if (!open) return null;

  const cur = rows[sel];
  const typed = query;
  const keys = [
    rows.some((r) => isItem(r) && r.complete) && (
      <>
        <b>Tab</b> complete
      </>
    ),
    isItem(cur) && cur.accept ? (
      <>
        <b>↵</b> {verb.toLowerCase()}
      </>
    ) : (
      isItem(cur) &&
      cur.run && (
        <>
          <b>↵</b> go in
        </>
      )
    ),
    isItem(cur) && cur.cmdRun && (
      <>
        <b>⌘↵</b> {verb.toLowerCase()} it
      </>
    ),
    /[^/]\/$/.test(typed) && typed.slice(0, -1).includes('/') && (
      <>
        <b>⌫</b> up one folder
      </>
    ),
    <>
      <b>⌘O</b> Browse…
    </>,
    <>
      <b>Esc</b> close
    </>,
  ].filter(Boolean);

  return createPortal(
    <div
      className="fixed inset-0 z-[1000] bg-black/20"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="absolute left-1/2 top-12 w-[680px] max-w-[90vw] -translate-x-1/2 rounded-lg border border-border-primary bg-background-primary p-2 text-text-primary shadow-2xl">
        <div className="flex items-baseline gap-3 px-1 pb-2">
          <span className="text-sm font-semibold">{title}</span>
          <span className="text-xs text-text-secondary">
            type or paste a path · <kbd className="font-sans">Tab</kbd> completes
          </span>
        </div>
        <div className="flex items-center gap-2 rounded border border-blue-500 bg-background-secondary pl-2">
          {isPath && (
            <span className="flex-none rounded bg-blue-100 px-1.5 text-[10px] font-semibold leading-[17px] tracking-wide text-blue-800 dark:bg-blue-900 dark:text-blue-100">
              PATH
            </span>
          )}
          <input
            ref={inputRef}
            autoFocus
            value={query}
            spellCheck={false}
            placeholder="Path to a folder: /…  ~/…  — or pick a recent one"
            onChange={(e) => setQueryState(e.target.value)}
            onKeyDown={onKeyDown}
            className={`min-w-0 flex-1 bg-transparent py-1.5 pr-2 text-sm text-text-primary outline-none placeholder:text-text-secondary ${isPath ? 'font-mono text-xs' : ''}`}
          />
          <button
            type="button"
            title="Pick it in the Finder dialog instead; the path goes into the field"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void browse()}
            className="m-0.5 flex-none rounded border border-border-primary bg-background-primary px-2.5 py-0.5 text-xs hover:bg-background-secondary"
          >
            Browse…
          </button>
        </div>
        <div ref={listRef} className="mt-1 max-h-[50vh] overflow-auto">
          {rows.map((r, i) => {
            if (!isItem(r)) {
              return (
                <div
                  key={`sep-${i}`}
                  className={`px-2 pb-0.5 pt-1.5 text-[10.5px] uppercase tracking-wider text-text-secondary ${i ? 'mt-1 border-t border-border-primary' : ''}`}
                >
                  {r.sep}
                </div>
              );
            }
            const selected = i === sel;
            return (
              <div
                key={i}
                data-sel={selected}
                onMouseDown={(e) => {
                  e.preventDefault();
                  r.run?.();
                }}
                onMouseMove={() => r.run && sel !== i && setSel(i)}
                className={`flex min-w-0 items-center gap-2 rounded px-2 py-1 text-sm ${
                  r.err
                    ? 'cursor-default text-red-500'
                    : r.run
                      ? 'cursor-pointer'
                      : 'cursor-default'
                } ${selected ? 'bg-blue-600 text-white [&_b]:text-white' : ''}`}
              >
                <span className="flex w-4 flex-none justify-center">{ICONS[r.icon]}</span>
                <span
                  className={`min-w-0 flex-[0_1_auto] truncate ${r.mono ? 'font-mono text-xs' : ''}`}
                >
                  {r.name}
                </span>
                {r.desc && (
                  <span
                    className={`truncate text-xs ${selected ? 'text-white/80' : 'text-text-secondary'}`}
                  >
                    {r.desc}
                  </span>
                )}
                {r.hint && (
                  <span
                    className={`ml-auto flex-none whitespace-nowrap pl-3 text-[11px] ${selected ? 'text-white/80' : 'text-text-secondary'}`}
                  >
                    {r.hint}
                  </span>
                )}
              </div>
            );
          })}
        </div>
        {keys.length > 0 && (
          <div className="mt-1 flex flex-wrap gap-x-3.5 gap-y-1 border-t border-border-primary px-2 pb-0.5 pt-1.5 text-[11px] text-text-secondary [&_b]:font-semibold [&_b]:text-text-primary">
            {keys.map((k, i) => (
              <span key={i}>{k}</span>
            ))}
          </div>
        )}
      </div>
    </div>,
    document.body
  );
};

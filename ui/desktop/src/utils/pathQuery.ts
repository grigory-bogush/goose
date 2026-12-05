// What a path picker makes of its input. Pure functions: no DOM, no fs.
// Ported from MD Viewer (src/path-query.js, tickets 14 and 31).
//
// Pasted paths are cleaned first: surrounding quotes, file:// URLs, shell escapes (`My\ Notes`) and a trailing
// `:12` or `:12:5` (path:line from agents and compilers).

export type ParsedPath =
  { kind: 'abs'; path: string; dirIntent: boolean } | { kind: 'other'; text: string };

export interface DirEntry {
  name: string;
  dir: boolean;
}

export function clean(q: string): string {
  let s = String(q || '').trim();
  if (s.length > 1 && /^(["']).*\1$/.test(s)) s = s.slice(1, -1).trim();
  if (/^file:\/\//i.test(s)) {
    s = s.replace(/^file:\/\/(localhost)?/i, '');
    try {
      s = decodeURIComponent(s);
    } catch {
      // keep as typed
    }
  }
  s = s.replace(/\\(.)/g, '$1');
  s = s.replace(/:\d+(:\d+)?$/, '');
  return s;
}

// `home` expands ~. An absolute path comes back normalized; dirIntent is a trailing slash ("list what is in it").
export function parse(q: string, home: string): ParsedPath {
  const text = clean(q);
  const dirIntent = /\/$/.test(text);
  if (text === '~' || text.startsWith('~/'))
    return { kind: 'abs', path: normalize(home + text.slice(1)), dirIntent };
  if (text.startsWith('/')) return { kind: 'abs', path: normalize(text), dirIntent };
  return { kind: 'other', text };
}

// Collapses //, ./ and ../ of an absolute path; no trailing slash except for "/".
export function normalize(p: string): string {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (!s || s === '.') continue;
    if (s === '..') out.pop();
    else out.push(s);
  }
  return '/' + out.join('/');
}

export const join = (dir: string, rel: string): string => normalize(dir + '/' + rel);
export const dirname = (p: string): string => {
  const n = normalize(p);
  return n === '/' ? '/' : n.slice(0, n.lastIndexOf('/')) || '/';
};
export const basename = (p: string): string => normalize(p).split('/').pop() || '';

// ~ for the home folder, as paths are shown in the box.
export const tilde = (p: string, home: string): string =>
  home && (p === home || p.startsWith(home + '/')) ? '~' + p.slice(home.length) : p;

// Folder entries for completion: prefix matches first, then the ones that contain the letters, then the ones
// that hold them in order. Dot entries only when the segment starts with a dot.
export function rankEntries(
  entries: DirEntry[],
  seg: string,
  { dirsOnly = false }: { dirsOnly?: boolean } = {}
): DirEntry[] {
  const s = seg.toLowerCase();
  const scored: { e: DirEntry; score: number }[] = [];
  for (const e of entries) {
    if (e.name.startsWith('.') && !seg.startsWith('.')) continue;
    if (dirsOnly && !e.dir) continue;
    const n = e.name.toLowerCase();
    let score: number;
    if (!s) score = 0;
    else if (n.startsWith(s)) score = 3;
    else if (n.includes(s)) score = 2;
    else if (subsequence(s, n)) score = 1;
    else continue;
    scored.push({ e, score });
  }
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (a.e.dir === b.e.dir ? 0 : a.e.dir ? -1 : 1) ||
      a.e.name.localeCompare(b.e.name)
  );
  return scored.map((x) => x.e);
}

function subsequence(q: string, s: string): boolean {
  let i = 0;
  for (const ch of s) if (ch === q[i]) i++;
  return i === q.length;
}

// The entries closest to a misspelt name, by edit distance ("did you mean").
export function closest(entries: DirEntry[], name: string, n = 5): DirEntry[] {
  const t = name.toLowerCase();
  return entries
    .filter((e) => !e.name.startsWith('.') || name.startsWith('.'))
    .map((e) => ({ e, d: distance(e.name.toLowerCase(), t) }))
    .sort((a, b) => a.d - b.d || a.e.name.localeCompare(b.e.name))
    .slice(0, n)
    .map((x) => x.e);
}

export function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

// A fuzzy match of a query in a path, for filtering recent folders: the name first, then the letters in order.
export function fuzzyScore(q: string, s: string): number | null {
  if (!q) return 0;
  const name = (s.split('/').pop() || '').toLowerCase();
  const full = s.toLowerCase();
  const ql = q.toLowerCase();
  const ni = name.indexOf(ql);
  if (ni >= 0) return 1000 - ni - name.length / 100;
  let i = 0;
  let score = 0;
  let last = -2;
  for (const ch of ql) {
    const j = full.indexOf(ch, i);
    if (j < 0) return null;
    score += j === last + 1 ? 5 : 1;
    last = j;
    i = j + 1;
  }
  return score;
}

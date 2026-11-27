// A fast drop-in for makefun-diff 1.0.0 (make.fun's own line diff).
//
// Returns, for input { old, new }, exactly the patch makefun-diff 1.0.0 returns:
// a header line `makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I`, then one
// hunk per group of change runs, each run's deletions before its insertions, up to 3
// kept lines of context on each side, hunks merged when at most 6 kept lines apart,
// lines without a trailing newline written with one plus a `%` line. Identical texts
// give the header alone.
//
// The edit script is Myers's greedy search with make.fun's own tie-break: on each
// diagonal the path reaching furthest into the old text wins, and a deletion wins
// when deletion and insertion reach the same point. Lines are split on `\n` only.
//
// Speed comes from three places, none of which changes the result:
//  1. Lines are interned once per case (one shared map for both texts), so every
//     line comparison in the search is a single integer compare on typed arrays,
//     and no line string is ever built twice.
//  2. The search keeps only the furthest x per diagonal in a typed array per
//     depth (no path objects, no linked lists), and the script is rebuilt by a
//     backtrack that replays the same tie-break, so the script is the greedy
//     path's script, not merely a shortest one.
//  3. The patch is built from the interned line strings with a single join.

/** The patch's first word. */
export const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
export const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/**
 * A text's lines as integer ids, each line's string interned once per case.
 * A line is cut after every '\n' (the only separator); the last line, when the
 * text does not end in one, is a line too, and the empty text has no lines.
 * `lineText[id]` is the line's string, its '\n' included when it has one.
 */
function indexLines(text, idsByLine, lineText) {
  let count = 0;
  let p = -1;
  while ((p = text.indexOf('\n', p + 1)) !== -1) count++;
  if (text.length > 0 && text.charCodeAt(text.length - 1) !== 10) count++;
  const ids = new Int32Array(count);
  let start = 0;
  let at = 0;
  while (true) {
    const nl = text.indexOf('\n', start);
    if (nl === -1) break;
    const line = text.slice(start, nl + 1);
    let id = idsByLine.get(line);
    if (id === undefined) {
      id = lineText.length;
      idsByLine.set(line, id);
      lineText.push(line);
    }
    ids[at++] = id;
    start = nl + 1;
  }
  if (start < text.length) {
    const line = text.slice(start);
    let id = idsByLine.get(line);
    if (id === undefined) {
      id = lineText.length;
      idsByLine.set(line, id);
      lineText.push(line);
    }
    ids[at++] = id;
  }
  return ids;
}

/**
 * Myers's greedy search over the middle slices A (old) and B (new), after the
 * common prefix and suffix are trimmed. Returns the depth D and every depth's
 * V array: Vs[d][k + d] is the furthest old-lines-consumed count reached on
 * diagonal k with d edits, or -1 when no path of d edits reaches that diagonal.
 * The furthest point is the deletion's when deletion and insertion tie. The
 * add candidate read at one diagonal is the remove candidate at the next, so
 * it is carried across instead of read twice.
 */
function myers(A, B) {
  const n = A.length;
  const m = B.length;
  const Vs = [];
  // d = 0: the snake from the first lines.
  let x = 0;
  let y = 0;
  while (x < n && y < m && A[x] === B[y]) {
    x++;
    y++;
  }
  const V0 = new Int32Array(1);
  V0[0] = x;
  Vs.push(V0);
  if (x === n && y === m) return { D: 0, Vs };
  for (let d = 1; d <= n + m; d++) {
    const Vd = new Int32Array(2 * d + 1);
    const Vp = Vs[d - 1];
    let carry = -1;
    let done = false;
    for (let k = -d; k <= d; k += 2) {
      const idx = k + d;
      // The deletion's path: V[d-1][k-1], one old line further, when it has an
      // old line left to delete. The insertion's: V[d-1][k+1], one new line
      // further, when it has a new line left to insert.
      let xr = -1;
      let xa = -1;
      if (k > -d) {
        const v = carry;
        if (v >= 0 && v < n) xr = v;
      }
      if (k < d) {
        const v = Vp[k + d];
        carry = v;
        if (v >= 0 && v - (k + 1) < m) xa = v;
      }
      if (xr < 0 && xa < 0) {
        Vd[idx] = -1;
        continue;
      }
      // Furthest into the old text wins; the deletion wins a tie.
      let nx = xr >= 0 && (xa < 0 || xr + 1 >= xa) ? xr + 1 : xa;
      let ny = nx - k;
      // The snake: every run of lines equal in both, as far as it goes.
      while (nx < n && ny < m && A[nx] === B[ny]) {
        nx++;
        ny++;
      }
      Vd[idx] = nx;
      if (nx === n && ny === m) {
        done = true;
        break;
      }
    }
    Vs.push(Vd);
    if (done) return { D: d, Vs };
  }
  throw new Error('diff: the search ended without reaching both ends');
}

/**
 * The edit script of A into B as [{ kind, count }] in order, rebuilt from the
 * search's V arrays. Each depth's edit is decided first, from the same
 * furthest-point rule the search used, and the snake is then walked back only
 * as far as that edit's point, so the script is the search's own path.
 */
function backtrack(A, B, D, Vs) {
  const n = A.length;
  const m = B.length;
  const ops = [];
  const push = (kind, count) => {
    const last = ops[ops.length - 1];
    if (last !== undefined && last.kind === kind) last.count += count;
    else ops.push({ kind, count });
  };
  let x = n;
  let y = m;
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const Vp = Vs[d - 1];
    let xr = -1;
    let xa = -1;
    if (k > -d) {
      const v = Vp[k + d - 2];
      if (v >= 0 && v < n) xr = v;
    }
    if (k < d) {
      const v = Vp[k + d];
      if (v >= 0 && v - (k + 1) < m) xa = v;
    }
    const isDel = xr >= 0 && xa >= 0 ? xr + 1 >= xa : xr >= 0;
    // The point the (d-1)-path ended at, and the point the edit reached.
    const px = isDel ? xr : xa;
    const py = isDel ? xr - (k - 1) : xa - (k + 1);
    const ex = isDel ? px + 1 : px;
    const ey = isDel ? py : py + 1;
    const keeps = x - ex;
    if (keeps > 0) push(KEEP, keeps);
    push(isDel ? DELETE : INSERT, 1);
    x = px;
    y = py;
  }
  if (x > 0) push(KEEP, x);
  ops.reverse();
  return ops;
}

/** A line as the patch writes it: its op, the line, a newline, and `%` on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;
  // Identical texts: the header alone. The line count still has to be counted.
  if (oldText === newText) {
    let n = 0;
    let p = -1;
    while ((p = oldText.indexOf('\n', p + 1)) !== -1) n++;
    if (oldText.length > 0 && oldText.charCodeAt(oldText.length - 1) !== 10) n++;
    return `${FORMAT} old=${n} new=${n} hunks=0 deleted=0 inserted=0\n`;
  }
  const idsByLine = new Map();
  const lineText = [];
  const a = indexLines(oldText, idsByLine, lineText);
  const b = indexLines(newText, idsByLine, lineText);
  const n = a.length;
  const m = b.length;
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const midA = a.subarray(prefix, n - suffix);
  const midB = b.subarray(prefix, m - suffix);
  const found = myers(midA, midB);
  const middle = backtrack(midA, midB, found.D, found.Vs);
  const runs = [];
  if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
  for (const r of middle) runs.push(r);
  if (suffix > 0) runs.push({ kind: KEEP, count: suffix });

  // The change runs: each a stretch of deletions and insertions between two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) {
      o += r.count;
      p += r.count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) {
      c.dels += r.count;
      o += r.count;
      deleted += r.count;
    } else {
      c.ins += r.count;
      p += r.count;
      inserted += r.count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written('=', lineText[a[at]]));
      for (let i = 0; i < c.dels; i++) out.push(written('-', lineText[a[c.o + i]]));
      for (let i = 0; i < c.ins; i++) out.push(written('+', lineText[b[c.p + i]]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written('=', lineText[a[at]]));
  }
  return out.join('');
}

// diff-speed entry 3: a faster drop-in for makefun-diff 1.0.0.
//
// The idea: makefun-diff's cost is its Myers search, which walks the same
// lines over and over as JS strings while allocating a path object per step.
// This entry interns every line to a small integer id and runs the exact same
// greedy search (same diagonals, same deletion-wins tie-break, no edge
// pruning, snake after every step, first reach wins) in a tiny hand-written
// WebAssembly module over those ids, keeping the full V-trace so the path is
// recovered by backtracking. The common prefix/suffix are trimmed first, as
// the reference does: the suffix must be a forced keep, not a search
// decision. The patch is then built straight from the bytes: the WASM module
// keeps each distinct line's byte range, so the patch is assembled as bytes
// and decoded once at the end, with no per-line string allocation. A
// plain-JS implementation of the same algorithm stands by as a fallback for
// inputs the WASM layout cannot hold (huge texts, very many lines or
// distinct lines, an edit distance whose trace would not fit).
//
// Everything the entry runs is in this file and its embedded WASM module:
// no network, no files outside the repository, no per-case caching (the WASM
// memory is scratch space, rewritten for every case; the intern table is
// reset for each case).

const WASM_B64 = 'AGFzbQEAAAABHARgAn9/AX5gA39/fwF/YAR/f39/AX9gAn9/AX8DBQQAAQIDBQQBAIAIBhADfwFBAAt/AUEAC38BQQALByYFA21lbQIABGRPdXQDAQRrT3V0AwIGaW50ZXJuAAIFbXllcnMAAwrJCAREAgF+AX9CpcaIocicp/lLIQJBACEDAkADQCADIAFPDQEgAiAAIANqLQAArYVCs4OAgIAgfiECIANBAWohAwwACwsgAgtnAQF/QQAhAwJAA0AgA0EIaiACSw0BIAAgA2opAwAgASADaikDAFIEQEEADwsgA0EIaiEDDAALCwJAA0AgAyACTw0BIAAgA2otAAAgASADai0AAEcEQEEADwsgA0EBaiEDDAALC0EBC/ACAwV/AX4EfyADBEBBgIDABEEAQYCAwAD8CwBBACQAC0EAIQRBACEFAkADQCAEIAFPDQEgBUGAgAhPBEBBfw8LIAQhBgJAA0AgBCABTw0BIAAgBGotAABBCkYNASAEQQFqIQQMAAsLIAQhByAEIAFJBEAgBEEBaiEHCyAHIAZrIQggACAGaiAIEAAhCSAJp0H//w9xIQoCQANAQYCAwAQgCkEEbGooAgAhCyALRQRAIwBBgIAQTwRAQX8PCyMAIQ0jAEEBaiQAQYCAwAQgCkEEbGogDUEBajYCAEGAgIAFIA1BBGxqIAAgBmo2AgBBgIDABSANQQRsaiAINgIAIAIgBUEEbGogDTYCAAwCCyALQQFrIQxBgIDABSAMQQRsaigCACAIRkGAgIAFIAxBBGxqKAIAIAAgBmogCBABcQRAIAIgBUEEbGogDDYCAAwCCyAKQQFqQf//D3EhCgwACwsgBUEBaiEFIAchBAwACwsgBQunBAESf0F/IQ5BfyEPAkADQCAOQQFqIABODQEgD0EBaiABTg0BIA5BAWpBBGwoAoCAwAQgD0EBakEEbCgCgIDgBEcNASAOQQFqIQ4gD0EBaiEPDAALC0EAIA5BAWo7AYCAgAYgDkEBaiAATiAPQQFqIAFOcQRAQQAkAUEAJAJBAA8LQQAhBUF/IRBBASECAkADQCACIAAgAWpKDQFBgICABiAFIAJqIAJBAWpqQQJsaiESIBJB//8DakEQdiETIBNBgBBLBEBBfyQBQQAkAkF/DwsgEz8ASwRAIBM/AGtAABoLIAUhBiAFIAJqIQVBACEDQQAgAmshBEH//wMhCyAGQQJsIQcgBUECbCEIAkADQCADIAJKDQFB//8DIQogAyACSARAIAcvAYCAgAYhCgsgCyEJIAohCyAJQX4gCSAASBshDCAKQQFrQX4gCiAEayABTBshDSAMIA0gDCANThshDiAOQX5GBEAgCEH//wM7AYCAgAYFIA4gBGshDwJAA0AgDkEBaiAATg0BIA9BAWogAU4NASAOQQFqQQRsKAKAgMAEIA9BAWpBBGwoAoCA4ARHDQEgDkEBaiEOIA9BAWohDwwACwsgCCAOQQFqOwGAgIAGIA5BAWogAE4EQCAPQQFqIAFOBEAgAiEQIAQhEQwGCwsLIANBAWohAyAEQQJqIQQgB0ECaiEHIAhBAmohCAwACwsgAkEBaiECDAALCyAQJAEgESQCIBAL';

// WASM memory layout (bytes): text bytes 0 / 4194304 (4 MiB each), line ids
// 8388608 / 8912896, intern table 9437184 (1 MiB), id tables 10485760 /
// 11534336, V-trace 12582912. The middle id slices are copied into the
// intern table's region (9437184 / 9961472, two 512 KiB halves) before the
// search: the table is dead once interning is done, and the text bytes stay
// intact so the patch can be built from them.
const OLD_TXT = 0;
const NEW_TXT = 4194304;
const A_IDS = 8388608;
const B_IDS = 8912896;
const A_MID = 9437184;
const B_MID = 9961472;
const LSTART = 10485760;
const LLEN = 11534336;
const TRACE_OFF = 12582912;
const UNDEF = 65535; // 16-bit trace sentinel; the middle must be <= 65533 lines
const MAX_TEXT_BYTES = 4194304;
const MAX_LINES = 131072;

const wasmModule = new WebAssembly.Module(Buffer.from(WASM_B64, 'base64'));
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const mem = wasmInstance.exports.mem;
const internWasm = wasmInstance.exports.intern;
const myersWasm = wasmInstance.exports.myers;
const enc = new TextEncoder();
const dec = new TextDecoder();

const KEEP = '=';
const DELETE = '-';
const INSERT = '+';
const CONTEXT = 3;

/** A text's lines, each with its "\n" (the last one without, when the text does not end in one). */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/** Intern the lines of both texts into shared ids (JS fallback path). */
function internJS(a, b) {
  const map = new Map();
  let next = 0;
  const aIds = new Int32Array(a.length);
  const bIds = new Int32Array(b.length);
  for (let i = 0; i < a.length; i++) {
    let id = map.get(a[i]);
    if (id === undefined) { id = next++; map.set(a[i], id); }
    aIds[i] = id;
  }
  for (let i = 0; i < b.length; i++) {
    let id = map.get(b[i]);
    if (id === undefined) { id = next++; map.set(b[i], id); }
    bIds[i] = id;
  }
  return { aIds, bIds };
}

const JS_UNDEF = -2147483648;

/** Myers on id arrays, plain JS (fallback): the same search as the WASM module. */
function myersRunsJS(a, b) {
  const n = a.length, m = b.length;
  if (n === 0 && m === 0) return [];
  const rows = [];
  const row0 = new Int32Array(1);
  let x = -1, y = -1;
  while (x + 1 < n && y + 1 < m && a[x + 1] === b[y + 1]) { x++; y++; }
  row0[0] = x;
  rows.push(row0);
  if (x + 1 >= n && y + 1 >= m) return x + 1 > 0 ? [{ kind: KEEP, count: x + 1 }] : [];
  let D = -1, kFinal = 0;
  for (let d = 1; d <= n + m; d++) {
    const prev = rows[d - 1];
    const row = new Int32Array(d + 1);
    row.fill(JS_UNDEF);
    let done = false;
    for (let j = 0; j <= d; j++) {
      const k = -d + 2 * j;
      const vDown = j - 1 >= 0 ? prev[j - 1] : JS_UNDEF;
      const vUp = j <= d - 1 ? prev[j] : JS_UNDEF;
      const canRemove = vDown !== JS_UNDEF && vDown + 1 < n;
      const canAdd = vUp !== JS_UNDEF && vUp - k < m;
      if (!canRemove && !canAdd) continue;
      const byDel = canRemove ? vDown + 1 : -2;
      const byIns = canAdd ? vUp : -2;
      let xx;
      if (byDel >= byIns) xx = vDown + 1; else xx = vUp;
      let yy = xx - k;
      while (xx + 1 < n && yy + 1 < m && a[xx + 1] === b[yy + 1]) { xx++; yy++; }
      row[j] = xx;
      if (xx + 1 >= n && yy + 1 >= m) { D = d; kFinal = k; done = true; break; }
    }
    rows.push(row);
    if (done) break;
  }
  if (D < 0) throw new Error('myers: the search ended without reaching both ends');
  const rev = [];
  let d = D, k = kFinal;
  let xx = rows[D][(kFinal + D) / 2];
  while (true) {
    if (d === 0) { if (xx + 1 > 0) rev.push({ kind: KEEP, count: xx + 1 }); break; }
    const prev = rows[d - 1];
    const j = (k + d) / 2;
    const vDown = j - 1 >= 0 ? prev[j - 1] : JS_UNDEF;
    const vUp = j <= d - 1 ? prev[j] : JS_UNDEF;
    const canRemove = vDown !== JS_UNDEF && vDown + 1 < n;
    const canAdd = vUp !== JS_UNDEF && vUp - k < m;
    const byDel = canRemove ? vDown + 1 : -2;
    const byIns = canAdd ? vUp : -2;
    let xs, stepKind, pk;
    if (byDel >= byIns) { xs = vDown + 1; stepKind = DELETE; pk = k - 1; }
    else { xs = vUp; stepKind = INSERT; pk = k + 1; }
    const snake = xx - xs;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: stepKind, count: 1 });
    xx = prev[(pk + (d - 1)) / 2];
    k = pk; d = d - 1;
  }
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** Backtrack the WASM trace (rows of s = x+1, UNDEF) into runs. */
function backtrackWasm(n, m, D, kFinal) {
  const off = (d) => (d * (d + 1)) / 2;
  const trace = new Uint16Array(mem.buffer, TRACE_OFF, off(D) + D + 1);
  const rev = [];
  let d = D, k = kFinal;
  let xx = trace[off(D) + (kFinal + D) / 2] - 1;
  while (true) {
    if (d === 0) { if (xx + 1 > 0) rev.push({ kind: KEEP, count: xx + 1 }); break; }
    const base = off(d - 1);
    const j = (k + d) / 2;
    const vDown = j - 1 >= 0 ? trace[base + j - 1] : UNDEF;
    const vUp = j <= d - 1 ? trace[base + j] : UNDEF;
    const canRemove = vDown !== UNDEF && vDown < n;
    const canAdd = vUp !== UNDEF && vUp - k <= m;
    const byDel = canRemove ? vDown : -2;
    const byIns = canAdd ? vUp - 1 : -2;
    let xs, stepKind, pk;
    if (byDel >= byIns) { xs = vDown; stepKind = DELETE; pk = k - 1; }
    else { xs = vUp - 1; stepKind = INSERT; pk = k + 1; }
    const snake = xx - xs;
    if (snake > 0) rev.push({ kind: KEEP, count: snake });
    rev.push({ kind: stepKind, count: 1 });
    xx = trace[base + (pk + (d - 1)) / 2] - 1;
    k = pk; d = d - 1;
  }
  const runs = [];
  for (let i = rev.length - 1; i >= 0; i--) {
    const r = rev[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last.kind === r.kind) last.count += r.count;
    else runs.push({ kind: r.kind, count: r.count });
  }
  return runs;
}

/** The change runs and hunks for a run list: pure index arithmetic, shared by both patch builders. */
function analyzeRuns(runs, n, m) {
  const changes = [];
  let o = 0, p = 0, deleted = 0, inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DELETE) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h?.[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  return { changes, hunks, deleted, inserted };
}

/** A line as the patch writes it: its op, the line, a newline, and "%" on a line of its own when it had none. */
function written(op, line) {
  return line.endsWith('\n') ? op + line : op + line + '\n%\n';
}

/** The patch as strings (fallback path, from tokenized lines). */
function buildPatchString(a, b, n, m, runs) {
  const { hunks, deleted, inserted } = analyzeRuns(runs, n, m);
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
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
      for (; at < c.o; at++) out.push(written(KEEP, a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(DELETE, a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(INSERT, b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(KEEP, a[at]));
  }
  return out.join('');
}

/** A growable byte writer for the patch. */
function makeWriter(capacity) {
  let buf = new Uint8Array(capacity);
  let pos = 0;
  function ensure(n) {
    if (pos + n > buf.length) {
      const nb = new Uint8Array(Math.max(buf.length * 2, pos + n));
      nb.set(buf.subarray(0, pos));
      buf = nb;
    }
  }
  return {
    get buf() { return buf; },
    get pos() { return pos; },
    writeByte(v) { ensure(1); buf[pos++] = v; },
    writeAscii(s) { ensure(s.length); for (let i = 0; i < s.length; i++) buf[pos++] = s.charCodeAt(i); },
    writeBytes(src, start, len) { ensure(len); buf.set(src.subarray(start, start + len), pos); pos += len; },
  };
}

/** One patch line, straight from the WASM memory: the op byte, the line's
 * bytes, and a "%" line when the line had no trailing newline. */
function writePatchLine(w, ctx, ids, idx, op) {
  const id = ids[idx];
  const addr = ctx.lstart[id];
  const len = ctx.llen[id];
  w.writeByte(op);
  w.writeBytes(ctx.memBytes, addr, len);
  if (ctx.memBytes[addr + len - 1] !== 10) { w.writeByte(10); w.writeByte(37); w.writeByte(10); }
}

/** The patch as bytes (WASM path): assembled from the line bytes in the WASM
 * memory and decoded once at the end, so no line is ever a JS string. */
function buildPatchBytes(ctx, n, m, runs) {
  const { hunks, deleted, inserted } = analyzeRuns(runs, n, m);
  const w = makeWriter(ctx.encOldWritten + ctx.encNewWritten + n + m + 1024);
  w.writeAscii(`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`);
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    w.writeAscii(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) writePatchLine(w, ctx, ctx.aIds, at, 61);
      for (let i = 0; i < c.dels; i++) writePatchLine(w, ctx, ctx.aIds, c.o + i, 45);
      for (let i = 0; i < c.ins; i++) writePatchLine(w, ctx, ctx.bIds, c.p + i, 43);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) writePatchLine(w, ctx, ctx.aIds, at, 61);
  }
  return dec.decode(w.buf.subarray(0, w.pos));
}

/** make.fun's own patch of input.old into input.new, as makefun-diff 1.0.0 returns it. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  let runs;
  let byteCtx = null;
  // Encode straight into the WASM memory (no intermediate copy). The
  // generator's texts are ASCII, so UTF-8 bytes and JS code units agree line
  // for line; a lone surrogate would encode as U+FFFD and could alias a
  // different line, which this distribution never produces.
  const encOld = enc.encodeInto(input.old, new Uint8Array(mem.buffer, OLD_TXT, MAX_TEXT_BYTES));
  const encNew = enc.encodeInto(input.new, new Uint8Array(mem.buffer, NEW_TXT, MAX_TEXT_BYTES));
  if (encOld.read === input.old.length && encNew.read === input.new.length) {
    const n = internWasm(OLD_TXT, encOld.written, A_IDS, 1);
    const m = internWasm(NEW_TXT, encNew.written, B_IDS, 0);
    if (n >= 0 && m >= 0) {
      const aIds = new Int32Array(mem.buffer, A_IDS, n);
      const bIds = new Int32Array(mem.buffer, B_IDS, m);
      let prefix = 0;
      while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
      let suffix = 0;
      while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
      const nn = n - prefix - suffix, mm = m - prefix - suffix;
      let wasmOk = false;
      const mid = [];
      if (nn > 65533 || mm > 65533) {
        // The 16-bit trace cannot hold this middle; the JS fallback below handles it.
      } else if (nn === 0 && mm === 0) {
        wasmOk = true;
      } else {
        // The middle slices go into the intern table's region (dead now),
        // so the text bytes stay intact for the byte-level patch.
        new Int32Array(mem.buffer, A_MID, nn).set(aIds.subarray(prefix, n - suffix));
        new Int32Array(mem.buffer, B_MID, mm).set(bIds.subarray(prefix, m - suffix));
        const D = myersWasm(nn, mm);
        if (D >= 0) {
          mid.push(...backtrackWasm(nn, mm, D, wasmInstance.exports.kOut.value));
          wasmOk = true;
        }
      }
      if (wasmOk) {
        // The search may have grown the memory, so take fresh views.
        byteCtx = {
          aIds: new Int32Array(mem.buffer, A_IDS, n),
          bIds: new Int32Array(mem.buffer, B_IDS, m),
          memBytes: new Uint8Array(mem.buffer),
          lstart: new Int32Array(mem.buffer, LSTART, MAX_LINES * 2),
          llen: new Int32Array(mem.buffer, LLEN, MAX_LINES * 2),
          encOldWritten: encOld.written,
          encNewWritten: encNew.written,
        };
        runs = [];
        if (prefix > 0) runs.push({ kind: KEEP, count: prefix });
        runs.push(...mid);
        if (suffix > 0) runs.push({ kind: KEEP, count: suffix });
      }
    }
  }
  if (runs === undefined) {
    // Fallback: the same search in plain JS (inputs the WASM layout cannot hold).
    const a = tokenize(input.old);
    const b = tokenize(input.new);
    const { aIds, bIds } = internJS(a, b);
    runs = myersRunsJS(aIds, bIds);
    return buildPatchString(a, b, a.length, b.length, runs);
  }
  const n = byteCtx.aIds.length, m = byteCtx.bIds.length;
  return buildPatchBytes(byteCtx, n, m, runs);
}

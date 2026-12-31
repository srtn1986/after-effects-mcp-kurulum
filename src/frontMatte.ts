// A ready-made matte video (e.g. DaVinci Magic Mask) of something standing in front of a tracked area,
// turned into a clean foreground layer. AI mattes flicker and are hazy, so every frame is averaged with its
// neighbours after lining them up on the object's own texture (affine Lucas-Kanade). Lining them up with a
// template track instead makes the edge wobble with the tracker's own noise.
import { spawn, execFileSync, ChildProcess } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { Worker } from "worker_threads";
import { findFfmpeg } from "./straightAlpha";

export type XY = [number, number];
export interface Box { x: number; y: number; w: number; h: number }
interface MatteSource { file: string; frames: number; alpha: boolean; width: number; height: number }

export interface FrontJob {
  video: string; width: number; height: number;       // file pixels
  box: Box;
  body: MatteSource; detail?: MatteSource; extra?: MatteSource;
  last: number;                                       // last frame number that exists in all files
  frames: number[];                                   // ascending file frame numbers of this part
  outline: XY[][];                                    // per frame: closed outline of the tracked area, file pixels
  zoom: number[];                                     // per frame: size relative to the largest one
  out: string;                                        // raw rgba64le
}
export interface FrontStats { jitter: number[]; weak: number[]; covered: number }

const REACH = 12;   // neighbours on each side
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

// ---------- one part (runs in a worker) ----------

const children = new Set<ChildProcess>();
export function stopDecoders() { for (const c of children) c.kill(); }

function decode(file: string, first: number, last: number, filter: string, bytes: number): Promise<Buffer[]> {
  const ff = findFfmpeg();
  if (!ff) return Promise.reject(new Error("ffmpeg was not found."));
  return new Promise((resolve, reject) => {
    const p = spawn(ff.ffmpeg, ["-v", "error", "-i", file, "-vf", `select='between(n\\,${first}\\,${last})',${filter}`,
      "-frames:v", String(last - first + 1), "-fps_mode", "passthrough", "-f", "rawvideo", "-"]);
    children.add(p);
    const chunks: Buffer[] = []; let err = "";
    p.stdout.on("data", c => chunks.push(c)); p.stderr.on("data", c => { err += c; }); p.on("error", reject);
    p.on("close", () => {
      children.delete(p);
      const b = Buffer.concat(chunks), n = Math.floor(b.length / bytes);
      if (n < last - first + 1) { reject(new Error(`Only ${n} of ${last - first + 1} frames of ${path.basename(file)} could be read. ${err.trim().slice(0, 200)}`)); return; }
      resolve(Array.from({ length: n }, (_, i) => b.subarray(i * bytes, (i + 1) * bytes)));
    });
  });
}

type Aff = [number, number, number, number, number, number]; // x' = a x + b y + c, y' = d x + e y + f
const mul = (A: Aff, B: Aff): Aff => [A[0] * B[0] + A[1] * B[3], A[0] * B[1] + A[1] * B[4], A[0] * B[2] + A[1] * B[5] + A[2],
  A[3] * B[0] + A[4] * B[3], A[3] * B[1] + A[4] * B[4], A[3] * B[2] + A[4] * B[5] + A[5]];
type Img = { w: number; h: number; d: Uint8Array };

function at(m: Img, x: number, y: number): number {
  x = x < 0 ? 0 : x > m.w - 1.001 ? m.w - 1.001 : x; y = y < 0 ? 0 : y > m.h - 1.001 ? m.h - 1.001 : y;
  const i = x | 0, j = y | 0, p = x - i, q = y - j, z = j * m.w + i, d = m.d;
  return (d[z] * (1 - p) + d[z + 1] * p) * (1 - q) + (d[z + m.w] * (1 - p) + d[z + m.w + 1] * p) * q;
}
function half(m: Img): Img {
  const w = m.w >> 1, h = m.h >> 1, d = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const z = 2 * y * m.w + 2 * x; d[y * w + x] = (m.d[z] + m.d[z + 1] + m.d[z + m.w] + m.d[z + m.w + 1] + 2) >> 2; }
  return { w, h, d };
}

// Affine motion of the points from image A to image B, starting at M. null: too little to hold on to.
function align(A: Img, B: Img, pts: XY[], M: Aff, iterations: number): { M: Aff; err: number } | null {
  if (pts.length < 60) return null;
  let cx = 0, cy = 0; for (const p of pts) { cx += p[0]; cy += p[1]; } cx /= pts.length; cy /= pts.length;
  M = [...M] as Aff; let err = 0;
  const H = new Float64Array(56), J = new Float64Array(7);
  for (let k = 0; k < iterations; k++) {
    H.fill(0); err = 0; let c = 0;
    for (const [x, y] of pts) {
      const u = M[0] * x + M[1] * y + M[2], v = M[3] * x + M[4] * y + M[5];
      if (u < 2 || v < 2 || u > B.w - 3 || v > B.h - 3) continue;
      const gx = (at(B, u + 1, v) - at(B, u - 1, v)) / 2, gy = (at(B, u, v + 1) - at(B, u, v - 1)) / 2;
      const e = A.d[y * A.w + x] - at(B, u, v), w = 1 / (1 + (e / 12) ** 2), X = (x - cx) / 50, Y = (y - cy) / 50;
      J[0] = gx * X; J[1] = gx * Y; J[2] = gx; J[3] = gy * X; J[4] = gy * Y; J[5] = gy; J[6] = 1;
      for (let i = 0; i < 7; i++) { const q = w * J[i]; for (let j = i; j < 7; j++) H[i * 8 + j] += q * J[j]; H[i * 8 + 7] += q * e; }
      err += Math.abs(e); c++;
    }
    if (c < 60) return null;
    for (let i = 0; i < 7; i++) { for (let j = 0; j < i; j++) H[i * 8 + j] = H[j * 8 + i]; H[i * 9] += i === 6 ? 1e-3 : 0.1; }
    for (let i = 0; i < 7; i++) for (let j = 0; j < 7; j++) if (j !== i) { const q = H[j * 8 + i] / H[i * 9]; if (q) for (let l = i; l < 8; l++) H[j * 8 + l] -= q * H[i * 8 + l]; }
    const s = (i: number) => H[i * 8 + 7] / H[i * 9], a = s(0) / 50, b = s(1) / 50, d = s(3) / 50, e = s(4) / 50, tx = s(2), ty = s(5);
    M[0] += a; M[1] += b; M[2] += tx - a * cx - b * cy; M[3] += d; M[4] += e; M[5] += ty - d * cx - e * cy;
    err /= c;
    if (Math.abs(tx) + Math.abs(ty) + 35 * (Math.abs(a) + Math.abs(b) + Math.abs(d) + Math.abs(e)) < 0.01) break;
  }
  return M.every(Number.isFinite) && Math.abs(M[0] * M[4] - M[1] * M[3] - 1) < 0.5 ? { M, err } : null;
}

// Motion between two neighbouring frames without any earlier guess: shift found on a small copy, then refined
function step(A: Img[], B: Img[], pts: XY[]): Aff | null {
  const l = A.length - 1, f = 2 ** l, seen = new Set<number>(), small: XY[] = [];
  for (const [x, y] of pts) { const X = Math.min(A[l].w - 1, (x / f) | 0), Y = Math.min(A[l].h - 1, (y / f) | 0), k = Y * A[l].w + X; if (!seen.has(k)) { seen.add(k); small.push([X, Y]); } }
  let best = Infinity, bx = 0, by = 0;
  for (let dy = -10; dy <= 10; dy++) for (let dx = -10; dx <= 10; dx++) {
    let e = 0, c = 0;
    for (const [x, y] of small) { const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= A[l].w || Y >= A[l].h) continue; e += Math.abs(A[l].d[y * A[l].w + x] - B[l].d[Y * A[l].w + X]); c++; }
    if (c < small.length * 0.5) continue;
    e = e / c + 0.02 * Math.hypot(dx, dy); if (e < best) { best = e; bx = dx; by = dy; }
  }
  let M: Aff = [1, 0, bx * f, 0, 1, by * f];
  if (l > 0) { const mid = align(A[1], B[1], pts.filter((_, i) => i % 3 === 0).map(p => [p[0] >> 1, p[1] >> 1] as XY), [1, 0, M[2] / 2, 0, 1, M[5] / 2], 10); if (mid) M = [mid.M[0], mid.M[1], mid.M[2] * 2, mid.M[3], mid.M[4], mid.M[5] * 2]; }
  return align(A[0], B[0], pts, M, 15)?.M ?? null;
}

function boxBlur(A: Float32Array, W: number, H: number, r: number): Float32Array {
  if (r < 1) return A;
  const t = new Float32Array(A.length), o = new Float32Array(A.length), k = 2 * r + 1;
  for (let y = 0; y < H; y++) { let s = 0; for (let x = -r; x <= r; x++) s += A[y * W + Math.max(0, Math.min(W - 1, x))]; for (let x = 0; x < W; x++) { t[y * W + x] = s / k; s += A[y * W + Math.min(W - 1, x + r + 1)] - A[y * W + Math.max(0, x - r)]; } }
  for (let x = 0; x < W; x++) { let s = 0; for (let y = -r; y <= r; y++) s += t[Math.max(0, Math.min(H - 1, y)) * W + x]; for (let y = 0; y < H; y++) { o[y * W + x] = s / k; s += t[Math.min(H - 1, y + r + 1) * W + x] - t[Math.max(0, y - r) * W + x]; } }
  return o;
}
// blur whose radius changes without steps while the picture zooms
function softBlur(A: Float32Array, W: number, H: number, r: number): Float32Array {
  const r0 = Math.floor(r), a = boxBlur(A, W, H, r0), b = boxBlur(A, W, H, r0 + 1), t = r - r0;
  return a.map((v, i) => v + (b[i] - v) * t);
}

// what a (2r+1) square does not fit into: strands and hair, not the solid parts
function thinParts(A: Float32Array, W: number, H: number, r: number, shortest: number): Float32Array {
  const pass = (I: Float32Array, pick: (a: number, b: number) => number) => {
    const t = new Float32Array(I.length), o = new Float32Array(I.length);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let m = I[y * W + x]; for (let k = Math.max(0, x - r); k <= Math.min(W - 1, x + r); k++) m = pick(m, I[y * W + k]); t[y * W + x] = m; }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { let m = t[y * W + x]; for (let k = Math.max(0, y - r); k <= Math.min(H - 1, y + r); k++) m = pick(m, t[k * W + x]); o[y * W + x] = m; }
    return o;
  };
  const solid = pass(pass(A, Math.min), Math.max), T = A.map((v, i) => clamp01((v - solid[i] - 0.1) / 0.8));
  // short crumbs come from a rough rim, a strand is longer
  const seen = new Uint8Array(T.length), todo: number[] = [];
  for (let i0 = 0; i0 < T.length; i0++) {
    if (!T[i0] || seen[i0]) continue;
    const part: number[] = []; let x0 = W, x1 = 0, y0 = H, y1 = 0;
    todo.push(i0); seen[i0] = 1;
    while (todo.length) {
      const i = todo.pop()!, x = i % W, y = (i / W) | 0; part.push(i);
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X = x + dx, Y = y + dy, j = Y * W + X; if (X >= 0 && Y >= 0 && X < W && Y < H && T[j] && !seen[j]) { seen[j] = 1; todo.push(j); } }
    }
    const keep = clamp01((Math.hypot(x1 - x0, y1 - y0) - shortest) / (shortest * 0.6));
    if (keep < 1) for (const i of part) T[i] *= keep;
  }
  return T;
}

// 1 inside the outline and up to `far - soft` pixels around it, fading to 0 at `far`
function nearOutline(P: XY[], box: Box, far: number, soft: number): Float32Array {
  const o = new Float32Array(box.w * box.h), xs = P.map(p => p[0]), ys = P.map(p => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs) - far)), x1 = Math.min(box.w - 1, Math.ceil(Math.max(...xs) + far));
  const y0 = Math.max(0, Math.floor(Math.min(...ys) - far)), y1 = Math.min(box.h - 1, Math.ceil(Math.max(...ys) + far));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    let inside = false, m = Infinity;
    for (let k = 0, j = P.length - 1; k < P.length; j = k++) {
      const [ax, ay] = P[j], [bx, by] = P[k], vx = bx - ax, vy = by - ay;
      if ((ay > y) !== (by > y) && x < (vx * (y - ay)) / vy + ax) inside = !inside;
      const t = clamp01(((x - ax) * vx + (y - ay) * vy) / (vx * vx + vy * vy || 1));
      m = Math.min(m, (x - ax - t * vx) ** 2 + (y - ay - t * vy) ** 2);
    }
    o[y * box.w + x] = inside ? 1 : clamp01((far - Math.sqrt(m)) / soft);
  }
  return o;
}

export async function runPart(job: FrontJob): Promise<FrontStats> {
  const { box, frames, last } = job, W = box.w, H = box.h, n = W * H, unit = job.height / 1080;
  const lo = Math.max(0, frames[0] - REACH - 1), hi = Math.min(last, frames[frames.length - 1] + REACH);
  const crop = `crop=${W}:${H}:${box.x}:${box.y}:exact=1`;
  const matte = async (m?: MatteSource) => m ? (await decode(m.file, lo, hi,
    `${m.alpha ? "alphaextract,format=gray," : ""}${m.width !== job.width || m.height !== job.height ? `scale=${job.width}:${job.height}:flags=bicubic,` : ""}format=gray,${crop}`, n)).map(d => ({ w: W, h: H, d } as Img)) : null;
  const [src, body, detail, extra] = await Promise.all([decode(job.video, lo, hi, `${crop},format=gray`, n), matte(job.body), matte(job.detail), matte(job.extra)]);
  const color = await decode(job.video, frames[0], frames[frames.length - 1], `${crop},format=rgb48le`, n * 6);
  const pyr = src.map(d => { const a: Img = { w: W, h: H, d }; const b = half(a); return [a, b, half(b)]; });
  const main = body!, fine = detail ?? main;

  const local = job.outline.map(P => P.map(([x, y]) => [x - box.x, y - box.y] as XY));
  // solid inner part of the object, close to the tracked area
  const pointsAt = (f: number, P: XY[]): XY[] => {
    const xs = P.map(p => p[0]), ys = P.map(p => p[1]), g = 80 * unit, m = main[f - lo].d, e = Math.max(2, Math.round(5 * unit)), c = Math.max(1, Math.round(4 * unit));
    const x0 = Math.max(4, Math.floor(Math.min(...xs) - g)), x1 = Math.min(W - 5, Math.max(...xs) + g), y0 = Math.max(4, Math.floor(Math.min(...ys) - g)), y1 = Math.min(H - 5, Math.max(...ys) + g);
    const L: XY[] = [], test = [[0, 0], [e, 0], [-e, 0], [0, e], [0, -e], [c, c], [c, -c]];
    const s = Math.max(2, Math.ceil(Math.sqrt(((x1 - x0) * (y1 - y0)) / 40000)));
    for (let y = y0; y <= y1; y += s) for (let x = x0; x <= x1; x += s) {
      if (test.every(([a, b]) => { const X = x + a, Y = y + b; return X >= 0 && Y >= 0 && X < W && Y < H && m[Y * W + X] >= 245; })) L.push([x, y]);
    }
    return L;
  };
  const outlineOf = (f: number) => { let i = 0; while (i < frames.length - 1 && frames[i] < f) i++; return local[i]; };
  const ptsMemo = new Map<number, XY[]>(), pts = (f: number) => { let p = ptsMemo.get(f); if (!p) ptsMemo.set(f, p = pointsAt(f, outlineOf(f))); return p; };
  const steps = new Map<string, Aff | null>();
  const stepOf = (f: number, g: number) => { const k = `${f}_${g}`; if (!steps.has(k)) steps.set(k, step(pyr[f - lo], pyr[g - lo], pts(f))); return steps.get(k)!; };

  const stats: FrontStats = { jitter: [], weak: [], covered: 0 };
  const fd = fs.openSync(job.out, "w");
  let before: { f: number; A: Img } | null = null;
  try {
    for (let fi = 0; fi < frames.length; fi++) {
      const f = frames[fi], here = pts(f), M: { i: number; m: Aff; w: number }[] = [{ i: f - lo, m: [1, 0, 0, 0, 1, 0], w: 1 }];
      for (const d of [-1, 1]) {
        let G: Aff = [1, 0, 0, 0, 1, 0];
        for (let k = 1; k <= REACH; k++) {
          const g = f + d * k; if (g < 0 || g > last) break;
          const s = stepOf(g - d, g); if (!s) break;
          const r = align(pyr[f - lo][0], pyr[g - lo][0], here, mul(s, G), 6);
          if (!r || r.err > 8) break;
          G = r.M; M.push({ i: g - lo, m: G, w: 1 - k / (REACH + 1) });
        }
      }
      if (M.length < 5) stats.weak.push(f);
      const area = nearOutline(local[fi], box, 60 * unit, 20 * unit);
      const c = M.length, sm = new Float32Array(n), core = new Float32Array(n), ex = extra ? new Float32Array(n) : null, v = new Float32Array(c);
      // averaging looks a little further than the area so that the blur below has real values at its rim
      const reach = Math.ceil(10 * unit), P = local[fi], xs = P.map(p => p[0]), ys = P.map(p => p[1]), far = 60 * unit + reach;
      const x0 = Math.max(0, Math.floor(Math.min(...xs) - far)), x1 = Math.min(W - 1, Math.ceil(Math.max(...xs) + far)), y0 = Math.max(0, Math.floor(Math.min(...ys) - far)), y1 = Math.min(H - 1, Math.ceil(Math.max(...ys) + far));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        const i = y * W + x; let s = 0, q = 0, e = 0, t = 0;
        for (let k = 0; k < c; k++) {
          const { i: g, m, w } = M[k], X = m[0] * x + m[1] * y + m[2], Y = m[3] * x + m[4] * y + m[5];
          if (k && (X < 0 || Y < 0 || X > W - 1 || Y > H - 1)) { v[k] = -1; continue; }
          v[k] = at(fine[g], X, Y); s += w * v[k]; t += w;
          if (detail) q += w * at(main[g], X, Y);
          if (ex) e += w * at(extra![g], X, Y);
        }
        s /= t; core[i] = q / t / 255; if (ex) ex[i] = e / t / 255;
        if (s > 2 && s < 253) { // frames that disagree with the others count less
          let a = 0, b = 0; for (let k = 0; k < c; k++) { if (v[k] < 0) continue; const w = M[k].w / (1 + ((v[k] - s) / 40) ** 2); a += w * v[k]; b += w; } s = a / b;
        }
        sm[i] = s / 255;
      }
      const A = new Float32Array(n), near = detail ? softBlur(core, W, H, Math.max(1.5, 7 * unit * job.zoom[fi])) : null;
      const thin = ex ? thinParts(ex.map(e => clamp01((e - 0.12) / 0.6)), W, H, Math.max(2, Math.round(4 * unit)), 16 * unit * job.zoom[fi]) : null;
      for (let i = 0; i < n; i++) {
        if (!area[i]) continue;
        let a = clamp01((sm[i] - 0.3) / 0.55);                                                  // haze out
        if (near) a = Math.max(clamp01((near[i] - 0.86) / 0.1), a * clamp01((near[i] - 0.02) / 0.16)); // solid inside the body matte, fringe only around it
        if (thin) a = Math.max(a, thin[i]);
        A[i] = a * area[i];
      }

      // colors: half transparent edge pixels still show the old background; take them from solid neighbours
      const src16 = color[f - frames[0]], out = Buffer.alloc(n * 8), O = new Uint16Array(out.buffer, out.byteOffset, n * 4), R = Math.max(2, Math.round(4 * unit));
      const C = src16.byteOffset % 2 ? new Uint16Array(new Uint8Array(src16).buffer) : new Uint16Array(src16.buffer, src16.byteOffset, n * 3);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const i = y * W + x, a = A[i], j = i * 3, k = i * 4;
        let r = C[j], g = C[j + 1], b = C[j + 2];
        if (a > 0 && a / area[i] < 0.97) {
          let s = 0, sr = 0, sg = 0, sb = 0;
          for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
            const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
            const z = Y * W + X, w = A[z] ** 6 / (1 + (dx * dx + dy * dy) / (unit * unit)); if (!w) continue;
            s += w; sr += w * C[z * 3]; sg += w * C[z * 3 + 1]; sb += w * C[z * 3 + 2];
          }
          if (s > 0.02) { const p = a / area[i], m = 1 - p; r = r * p + (m * sr) / s; g = g * p + (m * sg) / s; b = b * p + (m * sb) / s; }
        }
        O[k] = r; O[k + 1] = g; O[k + 2] = b; O[k + 3] = Math.round(a * 65535);
        if (a > 0.5) stats.covered++;
      }
      fs.writeSync(fd, out);

      // how far the edge moves against the object's texture, in pixels
      const now: Img = { w: W, h: H, d: Uint8Array.from(A, a => Math.round(a * 255)) };
      if (before && before.f === f - 1) {
        const s = stepOf(f, f - 1);
        if (s) {
          let e = 0, g = 0;
          for (let y = y0; y <= Math.min(y1, H - 2); y++) for (let x = x0; x <= Math.min(x1, W - 2); x++) {
            const i = y * W + x; if (area[i] < 1) continue;
            const X = s[0] * x + s[1] * y + s[2], Y = s[3] * x + s[4] * y + s[5]; if (X < 0 || Y < 0 || X > W - 1 || Y > H - 1) continue;
            const w = now.d[i]; e += Math.abs(w - at(before.A, X, Y)); g += Math.hypot(now.d[i + 1] - w, now.d[i + W] - w);
          }
          if (g > 2000) stats.jitter.push(e / g);
        }
      }
      before = { f, A: now };
    }
  } finally { fs.closeSync(fd); }
  return stats;
}

// ---------- server side ----------

function openMatte(file: string, video: { width: number; height: number; frames: number }): MatteSource {
  const ff = findFfmpeg(); if (!ff) throw new Error("ffmpeg was not found.");
  let st: any;
  try {
    st = JSON.parse(execFileSync(ff.ffprobe, ["-v", "error", "-select_streams", "v:0", "-count_packets",
      "-show_entries", "stream=width,height,pix_fmt,nb_read_packets", "-of", "json", file], { stdio: ["ignore", "pipe", "ignore"] }).toString()).streams?.[0];
  } catch { /* not a video */ }
  if (!st) throw new Error(`${path.basename(file)} has no video.`);
  const name = path.basename(file), count = Number(st.nb_read_packets);
  if (Math.abs(st.width / st.height / (video.width / video.height) - 1) > 0.01) throw new Error(`${name} is ${st.width}x${st.height}, but the video is ${video.width}x${video.height}: render the matte with the whole picture.`);
  if (Math.abs(count - video.frames) > 1) throw new Error(`${name} has ${count} frames, but the video has ${video.frames}: render the matte for the whole video file, one frame per video frame.`);
  let alpha = /^(yuva|rgba|argb|bgra|abgr|gbrap|ya)/.test(st.pix_fmt);
  if (alpha) { // a black and white picture with an empty (all opaque) alpha channel is a luma matte
    const b = execFileSync(ff.ffmpeg, ["-v", "error", "-i", file, "-vf", "alphaextract,scale=64:36:flags=area,format=gray", "-frames:v", "25", "-f", "rawvideo", "-"], { maxBuffer: 1 << 26 });
    alpha = b.some(v => v < 250);
  }
  return { file, frames: count, alpha, width: st.width, height: st.height };
}

export interface FrontRequest {
  video: string; width: number; height: number; frameCount: number; frameNums: number[];
  outline: XY[][];             // per entry of frameNums, file pixels
  body: string; detail?: string; extra?: string;
  fps: number; out: string; tempDir: string;
}
export interface FrontResult { box: Box; jitter: { mean: number; max: number } | null; weakFrames: number[]; empty: boolean }

export async function buildFront(q: FrontRequest): Promise<FrontResult> {
  const ff = findFfmpeg(); if (!ff) throw new Error("ffmpeg was not found.");
  const video = { width: q.width, height: q.height, frames: q.frameCount };
  const src = [q.body, q.detail, q.extra].map(f => (f ? openMatte(f, video) : undefined));
  const last = Math.min(q.frameCount, ...src.map(s => s?.frames ?? Infinity)) - 1;
  const nums = q.frameNums.map(n => Math.max(0, Math.min(n, last)));
  const uniq = [...new Set(nums)].sort((a, b) => a - b), first = new Map<number, number>();
  nums.forEach((n, i) => { if (!first.has(n)) first.set(n, i); });
  const outline = uniq.map(n => q.outline[first.get(n)!]);
  const pad = 72 * (q.height / 1080), all = outline.flat();
  const even = (v: number) => Math.floor(v / 2) * 2;
  const x = Math.max(0, even(Math.min(...all.map(p => p[0])) - pad)), y = Math.max(0, even(Math.min(...all.map(p => p[1])) - pad));
  const box: Box = { x, y, w: even(Math.min(q.width, Math.max(...all.map(p => p[0])) + pad) - x), h: even(Math.min(q.height, Math.max(...all.map(p => p[1])) + pad) - y) };
  if (box.w < 32 || box.h < 32) throw new Error("The tracked area is outside the picture.");
  const size = outline.map(P => { const s = P.reduce((a, p, i) => { const r = P[(i + 1) % P.length]; return a + p[0] * r[1] - r[0] * p[1]; }, 0); return Math.sqrt(Math.abs(s) / 2); }), big = Math.max(...size);

  // parts run side by side; each holds its frames plus REACH on both sides in memory
  const perFrame = box.w * box.h * (1.4 + 6 + src.filter(Boolean).length), room = Math.min(4e9, os.totalmem() * 0.2);
  const lanes = Math.max(1, Math.min(6, os.cpus().length - 2, Math.floor(uniq.length / 12) || 1));
  const len = Math.max(8, Math.min(Math.ceil(uniq.length / lanes), Math.floor(room / lanes / perFrame) - 2 * REACH));
  const jobs: FrontJob[] = [];
  const dir = fs.mkdtempSync(path.join(q.tempDir, "front-"));
  for (let a = 0; a < uniq.length;) {
    // a jump in the footage (time remapping) starts a new part
    let b = a + 1; while (b < uniq.length && b - a < len && uniq[b] - uniq[b - 1] === 1) b++;
    jobs.push({ video: q.video, width: q.width, height: q.height, box, body: src[0]!, detail: src[1], extra: src[2], last,
      frames: uniq.slice(a, b), outline: outline.slice(a, b), zoom: size.slice(a, b).map(s => s / big), out: path.join(dir, `${a}.raw`) });
    a = b;
  }
  const live = new Set<Worker>();
  try {
    const stats: FrontStats[] = new Array(jobs.length); let next = 0;
    const lane = async () => {
      while (next < jobs.length) {
        const i = next++;
        stats[i] = await new Promise<FrontStats>((res, rej) => {
          const w = new Worker(new URL("./frontMatteWorker.js", import.meta.url), { workerData: jobs[i] }); live.add(w);
          w.on("message", m => (m.error ? rej(new Error(m.error)) : res(m.stats)));
          w.on("error", rej); w.on("exit", c => { live.delete(w); rej(new Error(`The matte worker stopped (${c}).`)); });
        });
      }
    };
    await Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, lane));

    const where = new Map<number, [string, number]>(), bytes = box.w * box.h * 8;
    for (const j of jobs) j.frames.forEach((f, i) => where.set(f, [j.out, i * bytes]));
    const p = spawn(ff.ffmpeg, ["-v", "error", "-n", "-f", "rawvideo", "-pix_fmt", "rgba64le", "-s", `${box.w}x${box.h}`, "-r", String(q.fps), "-i", "-",
      "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16",
      "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", q.out]);
    let err = ""; p.stderr.on("data", c => { err += c; }); p.stdin.on("error", () => { /* reported by close */ });
    const done = new Promise<void>((res, rej) => { p.on("error", rej); p.on("close", c => (c === 0 ? res() : rej(new Error(`Writing the foreground file failed: ${err.trim().slice(0, 300)}`)))); });
    done.catch(() => undefined);
    const fds = new Map<string, number>(), buf = () => Buffer.allocUnsafe(bytes);
    try {
      for (const n of nums) {
        const [file, pos] = where.get(n)!;
        if (!fds.has(file)) fds.set(file, fs.openSync(file, "r"));
        const b = buf(); fs.readSync(fds.get(file)!, b, 0, bytes, pos);
        if (!p.stdin.write(b)) await Promise.race([new Promise(r => p.stdin.once("drain", r)), done]);
      }
      p.stdin.end();
      await done;
    } finally { for (const fd of fds.values()) fs.closeSync(fd); if (p.exitCode === null) p.kill(); }
    const J = stats.flatMap(s => s.jitter);
    return { box, jitter: J.length ? { mean: J.reduce((a, b) => a + b, 0) / J.length, max: J.reduce((a, b) => Math.max(a, b), 0) } : null,
      weakFrames: stats.flatMap(s => s.weak), empty: stats.every(s => s.covered === 0) };
  } catch (e) {
    for (const w of live) void w.terminate();
    throw e;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Track a region of a video (position, uniform scale, rotation) with normalized cross-correlation.
// Frames come from ffmpeg as 8-bit gray; no native image libraries are needed.
import { spawn, execFileSync } from "child_process";
import { findFfmpeg } from "./straightAlpha";

// u, v: the two color difference planes at half size (128 = no color), when the frames were decoded with color
export interface Gray { w: number; h: number; data: Uint8Array; u?: Uint8Array; v?: Uint8Array }

export interface TrackParams { cx: number; cy: number; s: number; r: number } // r in radians

// lost: the match was below minScore; the values are interpolated between the nearest good frames
// (or held at the ends of the range)
export interface TrackSample extends TrackParams { score: number; lost?: boolean }

export interface TrackOptions {
  searchRadius?: number;   // pixels at analysis size, around the predicted position
  minScore?: number;       // below this the frame is "lost" and the last good values are held
  maxScaleStep?: number;   // largest scale change searched per frame (fraction)
  maxRotationStep?: number;// largest rotation change searched per frame (degrees)
  trackScale?: boolean;
  trackRotation?: boolean;
  margin?: number;         // perspective: context sampled around the region (fraction of its size, default 0:
                           // a background that moves on its own pulls the corners away)
  relativeDrop?: number;   // a frame also counts as lost when its score falls below this share of the recent good scores
}

// Running level of good scores; a sharp drop below it means the area is covered or gone
export class ScoreLevel {
  private level = 1;
  constructor(private drop: number) {}
  ok(score: number, minScore: number): boolean { return score >= Math.max(minScore, this.level * this.drop); }
  add(score: number) { this.level = this.level * 0.8 + score * 0.2; }
}

export function probeVideo(file: string): { width: number; height: number; fps: number; frames: number | null } {
  const ff = findFfmpeg();
  if (!ff) throw new Error("ffmpeg was not found (install it with Homebrew: brew install ffmpeg, or set FFMPEG_PATH).");
  const out = execFileSync(ff.ffprobe, [
    "-v", "error", "-select_streams", "v:0",
    "-show_entries", "stream=width,height,r_frame_rate,nb_frames", "-of", "json", file
  ]).toString();
  const st = JSON.parse(out).streams?.[0];
  if (!st) throw new Error(`No video stream in ${file}`);
  const [a, b] = String(st.r_frame_rate).split("/").map(Number);
  return { width: st.width, height: st.height, fps: b ? a / b : a, frames: st.nb_frames ? Number(st.nb_frames) : null };
}

// Raw pictures of `size` bytes that ffmpeg makes from frames first..last (0-based frame numbers of the file)
function decodeRaw(file: string, first: number, last: number, filter: string, size: number): Promise<Uint8Array[]> {
  const ff = findFfmpeg();
  if (!ff) return Promise.reject(new Error("ffmpeg was not found."));
  return new Promise((resolve, reject) => {
    const p = spawn(ff.ffmpeg, ["-v", "error", "-i", file, "-filter_complex", `[0:v:0]select='between(n\\,${first}\\,${last})',${filter}`,
      "-fps_mode", "passthrough", "-f", "rawvideo", "-"]);
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (c: Buffer) => chunks.push(c));
    p.stderr.on("data", (c: Buffer) => { err += c.toString(); });
    p.on("error", reject);
    p.on("close", (code) => {
      const buf = Buffer.concat(chunks), n = Math.floor(buf.length / size);
      if (code !== 0 && n === 0) { reject(new Error(`ffmpeg failed: ${err.trim().slice(0, 400)}`)); return; }
      resolve(Array.from({ length: n }, (_, i) => new Uint8Array(buf.buffer, buf.byteOffset + i * size, size)));
    });
  });
}

// Decode frames first..last of the file as gray images of outW x outH, with the color planes when asked for
export async function decodeGrayFrames(file: string, first: number, last: number, outW: number, outH: number, color = false): Promise<Map<number, Gray>> {
  const scale = `scale=${outW}:${outH}:flags=area`, half = (outW >> 1) * (outH >> 1);
  const [gray, tint] = await Promise.all([
    decodeRaw(file, first, last, `${scale},format=gray`, outW * outH),
    color ? decodeRaw(file, first, last, `${scale}:out_range=pc,format=yuv420p,extractplanes=u+v[u][v];[u][v]vstack`, half * 2).catch(() => []) : []
  ]);
  return new Map(gray.map((data, i) => [first + i, { w: outW, h: outH, data, ...(tint[i] ? { u: tint[i].subarray(0, half), v: tint[i].subarray(half) } : {}) }]));
}

// x, y are edge coordinates as in After Effects: the centre of the first pixel is (0.5, 0.5)
export function sample(img: Gray, x: number, y: number): number {
  x -= 0.5; y -= 0.5;
  if (x < 0 || y < 0 || x > img.w - 1.001 || y > img.h - 1.001) return NaN;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0;
  const i = y0 * img.w + x0, d = img.data;
  const a = d[i] + (d[i + 1] - d[i]) * fx;
  const b = d[i + img.w] + (d[i + img.w + 1] - d[i + img.w]) * fx;
  return a + (b - a) * fy;
}

// Brightness (plane 0) or one of the color planes (1, 2) at the same place of the picture. Color samples sit on the
// left one of the two pixels they stand for (the usual place in 4:2:0 and 4:2:2 video).
export function samplePlane(img: Gray, plane: number, x: number, y: number): number {
  const d = plane === 1 ? img.u : plane === 2 ? img.v : null;
  return d ? sample({ w: img.w >> 1, h: img.h >> 1, data: d }, x / 2 + 0.25, y / 2) : plane ? NaN : sample(img, x, y);
}

// Template: points relative to the region centre with their zero-mean, unit-norm values
interface Template { u: Float32Array; v: Float32Array; t: Float32Array; n: number; halfW: number; halfH: number }

// margin: also sample this fraction of the size around the region, so its edges are pinned by what is
// next to them (the region's own coordinates, halfW/halfH, stay those of the region)
export function makeTemplate(img: Gray, cx: number, cy: number, w: number, h: number, maxPoints = 3000, margin = 0): Template {
  const mw = w * (1 + 2 * margin), mh = h * (1 + 2 * margin);
  const step = Math.max(1, Math.sqrt((mw * mh) / maxPoints));
  const us: number[] = [], vs: number[] = [], ts: number[] = [];
  for (let v = -mh / 2 + step / 2; v < mh / 2; v += step) {
    for (let u = -mw / 2 + step / 2; u < mw / 2; u += step) {
      const val = sample(img, cx + u, cy + v);
      if (!Number.isNaN(val)) { us.push(u); vs.push(v); ts.push(val); }
    }
  }
  const n = ts.length;
  if (n < 16) throw new Error("The tracked region is too small or outside the frame.");
  let mean = 0; for (const x of ts) mean += x; mean /= n;
  let ss = 0; for (let i = 0; i < n; i++) { ts[i] -= mean; ss += ts[i] * ts[i]; }
  const norm = Math.sqrt(ss);
  if (norm < 1e-3 * n) throw new Error("The tracked region has no detail (flat color); pick an area with texture or edges.");
  for (let i = 0; i < n; i++) ts[i] /= norm;
  return { u: Float32Array.from(us), v: Float32Array.from(vs), t: Float32Array.from(ts), n, halfW: w / 2, halfH: h / 2 };
}

// Zero-mean normalized cross-correlation of the template warped by p into img (-1..1)
export function nccScore(img: Gray, tpl: Template, p: TrackParams): number {
  const c = Math.cos(p.r) * p.s, s = Math.sin(p.r) * p.s;
  let sum = 0, sum2 = 0, dot = 0, st = 0, stt = 0, cnt = 0;
  const n = tpl.n;
  for (let i = 0; i < n; i++) {
    const u = tpl.u[i], v = tpl.v[i];
    const val = sample(img, p.cx + c * u - s * v, p.cy + s * u + c * v);
    if (Number.isNaN(val)) continue;
    const tv = tpl.t[i];
    sum += val; sum2 += val * val; dot += val * tv; st += tv; stt += tv * tv; cnt++;
  }
  return nccFinish(n, cnt, sum, sum2, dot, st, stt);
}

// NCC over the points that landed inside the frame (the template is zero-mean only over all of them)
function nccFinish(n: number, cnt: number, sum: number, sum2: number, dot: number, st: number, stt: number): number {
  if (cnt < n * 0.6) return -1; // mostly outside the frame
  const varI = sum2 - (sum * sum) / cnt, varT = stt - (st * st) / cnt;
  if (varI <= 1e-6 || varT <= 1e-9) return -1;
  return (dot - (sum * st) / cnt) / Math.sqrt(varI * varT);
}

function refine(img: Gray, tpl: Template, start: TrackParams, best0: number, o: Required<TrackOptions>): { p: TrackParams; score: number } {
  let p = { ...start }, best = best0;
  let stepXY = 1, stepS = o.trackScale ? 0.02 : 0, stepR = o.trackRotation ? (1 * Math.PI) / 180 : 0;
  for (let round = 0; round < 6; round++) {
    let improved = true, guard = 0;
    while (improved && guard++ < 20) {
      improved = false;
      const cands: TrackParams[] = [
        { ...p, cx: p.cx + stepXY }, { ...p, cx: p.cx - stepXY },
        { ...p, cy: p.cy + stepXY }, { ...p, cy: p.cy - stepXY }
      ];
      if (stepS) cands.push({ ...p, s: p.s * (1 + stepS) }, { ...p, s: p.s / (1 + stepS) });
      if (stepR) cands.push({ ...p, r: p.r + stepR }, { ...p, r: p.r - stepR });
      for (const q of cands) {
        const sc = nccScore(img, tpl, q);
        if (sc > best + 1e-6) { best = sc; p = q; improved = true; }
      }
    }
    stepXY /= 2; stepS /= 2; stepR /= 2;
  }
  return { p, score: best };
}

// Find the template in img near the prediction
export function trackFrame(img: Gray, tpl: Template, pred: TrackParams, o: Required<TrackOptions>, radius: number, before = 1): { p: TrackParams; score: number } {
  const step = Math.max(1, Math.round(radius / 12));
  const grid = (sm: number, dr: number) => {
    let best = -2, bestP = pred;
    for (let dy = -radius; dy <= radius; dy += step) {
      for (let dx = -radius; dx <= radius; dx += step) {
        const q = { cx: pred.cx + dx, cy: pred.cy + dy, s: pred.s * sm, r: pred.r + dr };
        const sc = nccScore(img, tpl, q);
        if (sc > best) { best = sc; bestP = q; }
      }
    }
    return refine(img, tpl, bestP, best, o);
  };
  // before: how well the frame before matched. A steady move ends up in the right place from the prediction alone; the search over the whole radius is for the rest
  const predScore = nccScore(img, tpl, pred), near = predScore > -1 ? refine(img, tpl, pred, predScore, o) : null;
  if (near && near.score >= Math.min(0.93, Math.max(0.55, before - 0.02))) return near;
  // Usually the predicted scale and rotation are close enough: one translation grid, then refine all four.
  let res = grid(1, 0);
  if (near && near.score > res.score) res = near;
  if (res.score >= 0.8) return res;
  // Weak match: also search with larger scale and rotation changes
  const sVals = o.trackScale ? [1 / (1 + o.maxScaleStep), 1, 1 + o.maxScaleStep] : [1];
  const rStep = (o.maxRotationStep * Math.PI) / 180;
  const rVals = o.trackRotation ? [-rStep, 0, rStep] : [0];
  for (const sm of sVals) {
    for (const dr of rVals) {
      if (sm === 1 && dr === 0) continue;
      const c = grid(sm, dr);
      if (c.score > res.score) res = c;
    }
  }
  return res;
}

// Track over frames[], starting at index refIdx with the region (cx, cy, w, h) in that frame.
// Tracks forward and backward from the reference; the template always comes from the reference frame.
export function trackSequence(
  frames: Gray[], refIdx: number, region: { cx: number; cy: number; w: number; h: number }, opts: TrackOptions = {}
): TrackSample[] {
  const o: Required<TrackOptions> = {
    searchRadius: opts.searchRadius ?? Math.max(12, Math.round(0.35 * Math.max(region.w, region.h))),
    minScore: opts.minScore ?? 0.5,
    maxScaleStep: opts.maxScaleStep ?? 0.04,
    maxRotationStep: opts.maxRotationStep ?? 3,
    trackScale: opts.trackScale ?? true,
    trackRotation: opts.trackRotation ?? true,
    margin: opts.margin ?? 0,
    relativeDrop: opts.relativeDrop ?? 0.8
  };
  const tpl = makeTemplate(frames[refIdx], region.cx, region.cy, region.w, region.h);
  const out: TrackSample[] = new Array(frames.length);
  out[refIdx] = { cx: region.cx, cy: region.cy, s: 1, r: 0, score: 1 };
  for (const dir of [1, -1]) {
    let prev: TrackParams = { cx: region.cx, cy: region.cy, s: 1, r: 0 };
    let vel: TrackParams = { cx: 0, cy: 0, s: 1, r: 0 };
    let lost = 0, before = 1;
    const level = new ScoreLevel(o.relativeDrop);
    for (let i = refIdx + dir; i >= 0 && i < frames.length; i += dir) {
      const pred = { cx: prev.cx + vel.cx, cy: prev.cy + vel.cy, s: prev.s * vel.s, r: prev.r + vel.r };
      let res = trackFrame(frames[i], tpl, pred, o, o.searchRadius * (lost ? 2 : 1), lost || (before < 0.8 && (i - refIdx) % 10 === 0) ? 1 : before); // a weak match is looked at again from time to time
      if (!level.ok(res.score, o.minScore) && !lost) {
        const wide = trackFrame(frames[i], tpl, pred, o, o.searchRadius * 2);
        if (wide.score > res.score) res = wide;
      }
      if (level.ok(res.score, o.minScore)) {
        level.add(res.score);
        vel = { cx: res.p.cx - prev.cx, cy: res.p.cy - prev.cy, s: res.p.s / prev.s, r: res.p.r - prev.r };
        // damp the velocity so one bad frame does not throw the next prediction off
        vel = { cx: vel.cx * 0.7, cy: vel.cy * 0.7, s: 1 + (vel.s - 1) * 0.7, r: vel.r * 0.7 };
        prev = res.p; lost = 0; before = res.score;
        out[i] = { ...res.p, score: res.score };
      } else {
        lost++;
        vel = { cx: 0, cy: 0, s: 1, r: 0 };
        out[i] = { ...prev, score: res.score, lost: true };
      }
    }
  }
  // Fill lost frames between good ones by interpolation (scale in log space)
  for (let i = 0; i < out.length; i++) {
    if (!out[i].lost) continue;
    let a = i - 1; while (a >= 0 && out[a].lost) a--;
    let b = i + 1; while (b < out.length && out[b].lost) b++;
    if (a < 0 || b >= out.length) continue; // at the ends: keep the held values
    const A = out[a], B = out[b];
    for (let j = a + 1; j < b; j++) {
      const f = (j - a) / (b - a);
      out[j] = {
        cx: A.cx + (B.cx - A.cx) * f, cy: A.cy + (B.cy - A.cy) * f,
        s: Math.exp(Math.log(A.s) + (Math.log(B.s) - Math.log(A.s)) * f), r: A.r + (B.r - A.r) * f,
        score: out[j].score, lost: true
      };
    }
    i = b;
  }
  return out;
}

// Centred moving average over `radius` frames on each side
export function smoothTrack(samples: TrackSample[], radius: number): TrackSample[] {
  if (radius <= 0) return samples;
  return samples.map((s, i) => {
    let n = 0, cx = 0, cy = 0, ls = 0, r = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(samples.length - 1, i + radius); j++) {
      const q = samples[j]; cx += q.cx; cy += q.cy; ls += Math.log(q.s); r += q.r; n++;
    }
    return { ...s, cx: cx / n, cy: cy / n, s: Math.exp(ls / n), r: r / n };
  });
}

// ===================== Perspective (four corners) =====================

export type Pt = [number, number];
export type Quad = [Pt, Pt, Pt, Pt]; // upper left, upper right, lower right, lower left

export interface QuadSample { q: Quad; score: number; lost?: boolean }

// Projective map of the unit square (0,0)(1,0)(1,1)(0,1) onto quad q (Heckbert): returns [a..h] with
// x = (a*s + b*t + c) / (g*s + h*t + 1), y = (d*s + e*t + f) / (g*s + h*t + 1)
export function squareToQuad(q: Quad): number[] {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  if (Math.abs(sx) < 1e-9 && Math.abs(sy) < 1e-9) {
    return [x1 - x0, x2 - x1, x0, y1 - y0, y2 - y1, y0, 0, 0];
  }
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const den = dx1 * dy2 - dx2 * dy1;
  const g = (sx * dy2 - dx2 * sy) / den, h = (dx1 * sy - sx * dy1) / den;
  return [x1 - x0 + g * x1, x3 - x0 + h * x3, x0, y1 - y0 + g * y1, y3 - y0 + h * y3, y0, g, h];
}

export function mapUnit(H: number[], s: number, t: number): Pt {
  const w = H[6] * s + H[7] * t + 1;
  return [(H[0] * s + H[1] * t + H[2]) / w, (H[3] * s + H[4] * t + H[5]) / w];
}

function nccQuad(img: Gray, tpl: Template, q: Quad): number {
  const H = squareToQuad(q);
  const iw = 1 / (2 * tpl.halfW), ih = 1 / (2 * tpl.halfH);
  let sum = 0, sum2 = 0, dot = 0, st = 0, stt = 0, cnt = 0;
  const n = tpl.n;
  for (let i = 0; i < n; i++) {
    const s = (tpl.u[i] + tpl.halfW) * iw, t = (tpl.v[i] + tpl.halfH) * ih;
    const w = H[6] * s + H[7] * t + 1;
    if (w <= 1e-6) return -1; // folded quad
    const val = sample(img, (H[0] * s + H[1] * t + H[2]) / w, (H[3] * s + H[4] * t + H[5]) / w);
    if (Number.isNaN(val)) continue;
    const tv = tpl.t[i];
    sum += val; sum2 += val * val; dot += val * tv; st += tv; stt += tv * tv; cnt++;
  }
  return nccFinish(n, cnt, sum, sum2, dot, st, stt);
}

function convex(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
    const z = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (Math.abs(z) < 1e-9) return false;
    if (!sign) sign = Math.sign(z); else if (Math.sign(z) !== sign) return false;
  }
  return true;
}

const shiftQuad = (q: Quad, dx: number, dy: number): Quad => q.map(p => [p[0] + dx, p[1] + dy]) as Quad;

// How far the corners moved apart from the quad's overall motion, relative to its size
function deformation(a: Quad, b: Quad): number {
  let mx = 0, my = 0;
  for (let k = 0; k < 4; k++) { mx += (b[k][0] - a[k][0]) / 4; my += (b[k][1] - a[k][1]) / 4; }
  const size = Math.max(1, Math.hypot(a[2][0] - a[0][0], a[2][1] - a[0][1]));
  let worst = 0;
  for (let k = 0; k < 4; k++) worst = Math.max(worst, Math.hypot(b[k][0] - a[k][0] - mx, b[k][1] - a[k][1] - my) / size);
  return worst;
}

function refineQuad(img: Gray, tpl: Template, start: Quad, best0: number, step0: number, anchor?: Quad, maxDeform = 1): { q: Quad; score: number } {
  let q = start.map(p => [p[0], p[1]]) as Quad, best = best0;
  let step = step0;
  for (let round = 0; round < 6; round++) {
    let improved = true, guard = 0;
    while (improved && guard++ < 12) {
      improved = false;
      // whole-quad moves first (cheap way to follow translation), then each corner on its own
      for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
        const c = shiftQuad(q, dx, dy), sc = nccQuad(img, tpl, c);
        if (sc > best + 1e-6) { best = sc; q = c; improved = true; }
      }
      for (let k = 0; k < 4; k++) {
        for (const [dx, dy] of [[step, 0], [-step, 0], [0, step], [0, -step]]) {
          const c = q.map(p => [p[0], p[1]]) as Quad;
          c[k] = [c[k][0] + dx, c[k][1] + dy];
          if (!convex(c)) continue;
          if (anchor && deformation(anchor, c) > maxDeform) continue;
          const sc = nccQuad(img, tpl, c);
          if (sc > best + 1e-6) { best = sc; q = c; improved = true; }
        }
      }
    }
    step /= 2;
  }
  return { q, score: best };
}

// Values of img under the template for quad q, zero-mean and unit-norm (null when partly outside the frame)
function quadValues(img: Gray, tpl: Template, q: Quad): Float64Array | null {
  const H = squareToQuad(q), n = tpl.n, out = new Float64Array(n);
  const iw = 1 / (2 * tpl.halfW), ih = 1 / (2 * tpl.halfH);
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const s = (tpl.u[i] + tpl.halfW) * iw, t = (tpl.v[i] + tpl.halfH) * ih;
    const w = H[6] * s + H[7] * t + 1;
    if (w <= 1e-6) return null;
    const val = sample(img, (H[0] * s + H[1] * t + H[2]) / w, (H[3] * s + H[4] * t + H[5]) / w);
    if (Number.isNaN(val)) return null;
    out[i] = val; sum += val;
  }
  const mean = sum / n; let ss = 0;
  for (let i = 0; i < n; i++) { out[i] -= mean; ss += out[i] * out[i]; }
  if (ss < 1e-6) return null;
  const k = 1 / Math.sqrt(ss);
  for (let i = 0; i < n; i++) out[i] *= k;
  return out;
}

function solve8(A: number[][], b: number[]): number[] | null {
  const n = 8, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-14) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}

// Levenberg-Marquardt on all eight corner coordinates together: moving one corner at a time stalls when
// the corners have to move jointly (tilt), which left errors of several pixels.
function polishQuad(img: Gray, tpl: Template, start: { q: Quad; score: number }, anchor: Quad, maxDeform: number): { q: Quad; score: number } {
  let { q, score } = start, lambda = 1e-3;
  for (let it = 0; it < 15; it++) {
    const base = quadValues(img, tpl, q);
    if (!base) break;
    const J: Float64Array[] = [], h = 0.25;
    for (let k = 0; k < 8; k++) {
      const a = q.map(p => [p[0], p[1]]) as Quad, b = q.map(p => [p[0], p[1]]) as Quad;
      a[k >> 1][k & 1] += h; b[k >> 1][k & 1] -= h;
      const va = quadValues(img, tpl, a), vb = quadValues(img, tpl, b);
      if (!va || !vb) return { q, score };
      for (let i = 0; i < tpl.n; i++) va[i] = (va[i] - vb[i]) / (2 * h);
      J.push(va);
    }
    const A: number[][] = [], g: number[] = [];
    for (let r = 0; r < 8; r++) {
      A.push([]);
      for (let c = 0; c < 8; c++) { let x = 0; for (let i = 0; i < tpl.n; i++) x += J[r][i] * J[c][i]; A[r].push(x); }
      let x = 0; for (let i = 0; i < tpl.n; i++) x += J[r][i] * (tpl.t[i] - base[i]); g.push(x);
    }
    let moved = 0;
    for (let tries = 0; tries < 6; tries++) {
      const d = solve8(A.map((r, i) => r.map((v, j) => (i === j ? v * (1 + lambda) : v))), g);
      if (d) {
        const c = q.map((p, k) => [p[0] + d[2 * k], p[1] + d[2 * k + 1]]) as Quad;
        if (convex(c) && deformation(anchor, c) <= maxDeform) {
          const sc = nccQuad(img, tpl, c);
          if (sc > score) { q = c; score = sc; moved = Math.max(...d.map(Math.abs)); lambda = Math.max(1e-7, lambda / 5); break; }
        }
      }
      lambda *= 8;
    }
    if (moved < 0.005) break;
  }
  return { q, score };
}

function trackQuadFrame(img: Gray, tpl: Template, pred: Quad, radius: number, prev: Quad, maxDeform: number): { q: Quad; score: number } {
  const step = Math.max(1, Math.round(radius / 12));
  let best = -2, bestQ = pred;
  for (let dy = -radius; dy <= radius; dy += step) {
    for (let dx = -radius; dx <= radius; dx += step) {
      const c = shiftQuad(pred, dx, dy), sc = nccQuad(img, tpl, c);
      if (sc > best) { best = sc; bestQ = c; }
    }
  }
  const side = Math.hypot(pred[1][0] - pred[0][0], pred[1][1] - pred[0][1]);
  const firstStep = Math.max(1, Math.min(4, side / 40));
  const a = polishQuad(img, tpl, refineQuad(img, tpl, bestQ, best, firstStep, prev, maxDeform), prev, maxDeform);
  const ps = nccQuad(img, tpl, pred);
  if (ps > -1) { const b = polishQuad(img, tpl, refineQuad(img, tpl, pred, ps, firstStep, prev, maxDeform), prev, maxDeform); if (b.score > a.score) return b; }
  return a;
}

// Track the four corners of the region (an axis-aligned rectangle in the reference frame).
export function trackSequenceQuad(
  frames: Gray[], refIdx: number, region: { cx: number; cy: number; w: number; h: number }, opts: TrackOptions = {}
): QuadSample[] {
  const radius = opts.searchRadius ?? Math.max(12, Math.round(0.35 * Math.max(region.w, region.h)));
  const minScore = opts.minScore ?? 0.5;
  const tpl = makeTemplate(frames[refIdx], region.cx, region.cy, region.w, region.h, 3000, opts.margin ?? 0);
  const x0 = region.cx - region.w / 2, y0 = region.cy - region.h / 2, x1 = x0 + region.w, y1 = y0 + region.h;
  const refQ: Quad = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
  const out: QuadSample[] = new Array(frames.length);
  out[refIdx] = { q: refQ, score: 1 };
  for (const dir of [1, -1]) {
    let prev = refQ;
    let vel: Quad = [[0, 0], [0, 0], [0, 0], [0, 0]];
    let lost = 0;
    const level = new ScoreLevel(opts.relativeDrop ?? 0.8);
    for (let i = refIdx + dir; i >= 0 && i < frames.length; i += dir) {
      let pred = prev.map((p, k) => [p[0] + vel[k][0], p[1] + vel[k][1]]) as Quad;
      if (!convex(pred)) pred = prev;
      // corners may change shape a little per frame (more after lost frames)
      const maxDeform = 0.08 * (1 + lost);
      let res = trackQuadFrame(frames[i], tpl, pred, radius * (lost ? 2 : 1), prev, maxDeform);
      if (!level.ok(res.score, minScore) && !lost) {
        const wide = trackQuadFrame(frames[i], tpl, pred, radius * 2, prev, maxDeform);
        if (wide.score > res.score) res = wide;
      }
      if (level.ok(res.score, minScore)) {
        level.add(res.score);
        vel = res.q.map((p, k) => [(p[0] - prev[k][0]) * 0.7, (p[1] - prev[k][1]) * 0.7]) as Quad;
        prev = res.q; lost = 0;
        out[i] = { q: res.q, score: res.score };
      } else {
        lost++;
        vel = [[0, 0], [0, 0], [0, 0], [0, 0]];
        out[i] = { q: prev, score: res.score, lost: true };
      }
    }
  }
  for (let i = 0; i < out.length; i++) {
    if (!out[i].lost) continue;
    let a = i - 1; while (a >= 0 && out[a].lost) a--;
    let b = i + 1; while (b < out.length && out[b].lost) b++;
    if (a < 0 || b >= out.length) continue;
    const A = out[a].q, B = out[b].q;
    for (let j = a + 1; j < b; j++) {
      const f = (j - a) / (b - a);
      out[j] = { q: A.map((p, k) => [p[0] + (B[k][0] - p[0]) * f, p[1] + (B[k][1] - p[1]) * f]) as Quad, score: out[j].score, lost: true };
    }
    i = b;
  }
  return out;
}

export function smoothQuads(samples: QuadSample[], radius: number): QuadSample[] {
  if (radius <= 0) return samples;
  return samples.map((s, i) => {
    const acc: Quad = [[0, 0], [0, 0], [0, 0], [0, 0]];
    let n = 0;
    for (let j = Math.max(0, i - radius); j <= Math.min(samples.length - 1, i + radius); j++) {
      samples[j].q.forEach((p, k) => { acc[k][0] += p[0]; acc[k][1] += p[1]; });
      n++;
    }
    return { ...s, q: acc.map(p => [p[0] / n, p[1] / n]) as Quad };
  });
}

// Centre, size and angle of a tracked quad relative to the reference rectangle (for the track null)
export function quadToParams(q: Quad, refW: number, refH: number): TrackParams {
  const H = squareToQuad(q);
  const c = mapUnit(H, 0.5, 0.5);
  const l = mapUnit(H, 0, 0.5), r = mapUnit(H, 1, 0.5), t = mapUnit(H, 0.5, 0), b = mapUnit(H, 0.5, 1);
  const sw = Math.hypot(r[0] - l[0], r[1] - l[1]) / refW, sh = Math.hypot(b[0] - t[0], b[1] - t[1]) / refH;
  return { cx: c[0], cy: c[1], s: Math.sqrt(sw * sh), r: Math.atan2(r[1] - l[1], r[0] - l[0]) };
}

// ===================== Calm the flat track =====================

// Similarity motion of the points from image A to image B (Gauss-Newton on brightness, free gain and offset).
// Returns the motion about (cx, cy) and the mean brightness error; null when there is too little to hold on to.
interface Move { dx: number; dy: number; s: number; r: number }
function moveBetween(A: Gray, B: Gray, pts: Float32Array, cx: number, cy: number, start: Move, o: { scale: boolean; rotation: boolean }): { m: Move; err: number } | null {
  let { dx, dy } = start, a = start.s * Math.cos(start.r) - 1, b = start.s * Math.sin(start.r), err = 0;
  const n = pts.length / 3, J = new Float64Array(6), unit = 30;
  for (let it = 0; it < 15; it++) {
    const H = new Float64Array(42); let c = 0; err = 0;
    for (let i = 0; i < n; i++) {
      const u = pts[i * 3] - cx, v = pts[i * 3 + 1] - cy, x = cx + dx + u + a * u - b * v, y = cy + dy + v + b * u + a * v;
      const val = sample(B, x, y), gx = (sample(B, x + 1, y) - sample(B, x - 1, y)) / 2, gy = (sample(B, x, y + 1) - sample(B, x, y - 1)) / 2;
      if (Number.isNaN(val + gx + gy)) continue;
      const t = pts[i * 3 + 2], e = t - val, w = 1 / (1 + (e / 12) ** 2);
      J[0] = gx; J[1] = gy; J[2] = (gx * u + gy * v) / unit; J[3] = (gy * u - gx * v) / unit; J[4] = 1; J[5] = (t - 128) / 64;
      for (let p = 0; p < 6; p++) { const q = w * J[p]; for (let k = p; k < 6; k++) H[p * 7 + k] += q * J[k]; H[p * 7 + 6] += q * e; }
      err += Math.min(40, Math.abs(e)); c++;
    }
    if (c < 60 || c < n * 0.5) return null;
    err /= c;
    for (let p = 0; p < 6; p++) for (let k = 0; k < p; k++) H[p * 7 + k] = H[k * 7 + p];
    // gain and offset only take out flicker of the light: hold them near 1 and 0
    for (let p = 0; p < 6; p++) H[p * 8] += p < 4 ? 0.1 : 0.05 * c;
    if (!o.scale) H[2 * 8] += 1e12;
    if (!o.rotation) H[3 * 8] += 1e12;
    for (let p = 0; p < 6; p++) { if (!(Math.abs(H[p * 8]) > 1e-9)) return null; for (let k = 0; k < 6; k++) if (k !== p) { const q = H[k * 7 + p] / H[p * 8]; for (let l = p; l < 7; l++) H[k * 7 + l] -= q * H[p * 7 + l]; } }
    const d = (p: number) => H[p * 7 + 6] / H[p * 8];
    dx += d(0); dy += d(1); a += d(2) / unit; b += d(3) / unit;
    if (Math.abs(d(0)) + Math.abs(d(1)) + Math.abs(d(2)) + Math.abs(d(3)) < 0.004) break;
  }
  const s = Math.hypot(1 + a, b), r = Math.atan2(b, 1 + a);
  return Number.isFinite(dx + dy + s) && Math.abs(s - 1) < 0.2 ? { m: { dx, dy, s, r }, err } : null;
}

// Matching every frame with the reference keeps the track from drifting, but on something that slowly looks
// different (a turning, furry or shiny object) the place trembles from frame to frame. The motion between
// neighbouring frames, measured on the picture itself, does not. Each frame is placed so that both agree: the
// neighbours decide the fine motion, the reference match where it all sits.
export function calmTrack(frames: Gray[], samples: TrackSample[], region: { w: number; h: number }, opts: TrackOptions = {}): TrackSample[] {
  const N = samples.length;
  if (N < 5) return samples;
  const o = { scale: opts.trackScale ?? true, rotation: opts.trackRotation ?? true };
  const S = samples, val = (q: TrackParams) => [q.cx, q.cy, Math.log(q.s), q.r];
  // step[i]: motion from frame i to i + 1, in the same four values
  const steps: { d: number[]; w: number }[] = [];
  let last: Move = { dx: 0, dy: 0, s: 1, r: 0 };
  for (let i = 0; i < N - 1; i++) {
    const A = S[i], B = S[i + 1], lost = A.lost || B.lost, by = val(B).map((v, k) => v - val(A)[k]);
    let found: { m: Move; err: number } | null = null;
    if (!lost && frames[i] !== frames[i + 1]) {
      const c = Math.cos(A.r) * A.s, s = Math.sin(A.r) * A.s, inc = Math.max(1 / A.s, Math.sqrt((region.w * region.h) / 4000)), P: number[] = [];
      for (let v = -region.h / 2 + inc / 2; v < region.h / 2; v += inc) for (let u = -region.w / 2 + inc / 2; u < region.w / 2; u += inc) {
        const x = A.cx + c * u - s * v, y = A.cy + s * u + c * v, t = sample(frames[i], x, y);
        if (!Number.isNaN(t)) P.push(x, y, t);
      }
      const pts = Float32Array.from(P);
      for (const m of [last, { dx: by[0], dy: by[1], s: Math.exp(by[2]), r: by[3] }]) {
        const q = moveBetween(frames[i], frames[i + 1], pts, A.cx, A.cy, m, o);
        if (q && (!found || q.err < found.err - 0.05)) found = q;
      }
    }
    // a step far from what the reference match says is an accident of either; the fit below sorts it out
    if (found && found.err < 12) { last = found.m; steps.push({ d: [found.m.dx, found.m.dy, Math.log(found.m.s), found.m.r], w: 1 }); }
    else { if (!lost && frames[i] !== frames[i + 1]) last = { dx: by[0], dy: by[1], s: Math.exp(by[2]), r: by[3] }; steps.push({ d: frames[i] === frames[i + 1] && !lost ? [0, 0, 0, 0] : by, w: lost ? 0.01 : 0.05 }); }
  }
  const size = Math.max(region.w, region.h) / 2, mid = (a: number[]) => [...a].sort((x, y) => x - y)[a.length >> 1];
  const out = S.map(s => ({ ...s })), res: number[][] = [];
  for (let k = 0; k < 4; k++) {
    const x = S.map(s => val(s)[k]), unit = k < 2 ? 1 : 1 / size; // size and angle: in pixels at the region's edge
    const diff = steps.map((s, i) => (s.w === 1 ? Math.abs(x[i + 1] - x[i] - s.d[k]) / unit : -1)).filter(v => v >= 0);
    if (diff.length < 4) { res.push(x); continue; }
    // how much the reference match trembles; 0.03 px is what the neighbour steps are good for
    const sa = Math.max(0.02, mid(diff) * 1.05), ss = 0.03;
    let y = x.slice();
    for (let it = 0; it < 8; it++) {
      const D = new Float64Array(N), E = new Float64Array(N), b = new Float64Array(N);
      for (let i = 0; i < N; i++) { const e = (x[i] - y[i]) / unit / (3 * sa), w = (S[i].lost ? 1e-6 : 1 / (1 + (it ? e * e : 0))) / sa ** 2; D[i] += w; b[i] += w * x[i]; }
      for (let i = 0; i < N - 1; i++) {
        const e = (y[i + 1] - y[i] - steps[i].d[k]) / unit / 0.3, w = (steps[i].w / (1 + (it > 1 ? e * e : 0))) / ss ** 2;
        D[i] += w; D[i + 1] += w; E[i] -= w; b[i] -= w * steps[i].d[k]; b[i + 1] += w * steps[i].d[k];
      }
      for (let i = 1; i < N; i++) { const q = E[i - 1] / D[i - 1]; D[i] -= q * E[i - 1]; b[i] -= q * b[i - 1]; }
      y = new Array(N); y[N - 1] = b[N - 1] / D[N - 1];
      for (let i = N - 2; i >= 0; i--) y[i] = (b[i] - E[i] * y[i + 1]) / D[i];
    }
    res.push(y);
  }
  out.forEach((s, i) => { s.cx = res[0][i]; s.cy = res[1][i]; if (o.scale) s.s = Math.exp(res[2][i]); if (o.rotation) s.r = res[3][i]; });
  return out;
}

// The same for the four corners (perspective). The corners are not equally well held: along a plain side a corner may
// slide without the picture changing. So every measurement carries its 8x8 information matrix, from the picture's
// own gradients, and the fit gives way only where the picture leaves room.
type Mat = Float64Array; // 8x8, row by row
function invert8(m: Mat): Mat | null {
  const n = 8, a = Float64Array.from(m), r = new Float64Array(64);
  for (let i = 0; i < n; i++) r[i * 9] = 1;
  for (let c = 0; c < n; c++) { // symmetric positive definite: no pivoting needed
    const p = a[c * 9]; if (!(p > 1e-300)) return null;
    for (let k = 0; k < n; k++) { a[c * n + k] /= p; r[c * n + k] /= p; }
    for (let i = 0; i < n; i++) if (i !== c) { const f = a[i * n + c]; if (f) for (let k = 0; k < n; k++) { a[i * n + k] -= f * a[c * n + k]; r[i * n + k] -= f * r[c * n + k]; } }
  }
  return r;
}
const mulVec = (m: Mat, v: ArrayLike<number>) => { const o = new Float64Array(8); for (let i = 0; i < 8; i++) for (let k = 0; k < 8; k++) o[i] += m[i * 8 + k] * v[k]; return o; };
const form = (m: Mat, v: ArrayLike<number>) => { const a = mulVec(m, v); let s = 0; for (let i = 0; i < 8; i++) s += a[i] * v[i]; return s; };

// How far each corner of q moves from picture A to B, with the information about it (for brightness noise 1)
function quadStep(A: Gray, B: Gray, q: Quad, start: ArrayLike<number>): { d: Float64Array; info: Mat; err: number } | null {
  const side = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const w = (side(q[0], q[1]) + side(q[3], q[2])) / 2, h = (side(q[0], q[3]) + side(q[1], q[2])) / 2;
  const inc = Math.max(1, Math.sqrt((w * h) / 4000)), nx = Math.max(4, Math.round(w / inc)), ny = Math.max(4, Math.round(h / inc)), n = nx * ny;
  // where a point goes when one corner moves
  const P = new Float64Array(n * 11), H0 = squareToQuad(q), e = 0.25; let m = 0;
  const near = Array.from({ length: 16 }, (_, k) => squareToQuad(q.map((p, i) => [p[0] + (k >> 2 === i && (k >> 1 & 1) === 0 ? (k & 1 ? -e : e) : 0), p[1] + (k >> 2 === i && (k >> 1 & 1) === 1 ? (k & 1 ? -e : e) : 0)]) as Quad));
  const D = new Float64Array(n * 16);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const s = (i + 0.5) / nx, t = (j + 0.5) / ny, [x, y] = mapUnit(H0, s, t), v = sample(A, x, y);
    if (Number.isNaN(v)) continue;
    P[m * 3] = s; P[m * 3 + 1] = t; P[m * 3 + 2] = v;
    for (let k = 0; k < 8; k++) { const a = mapUnit(near[2 * k], s, t), b = mapUnit(near[2 * k + 1], s, t); D[m * 16 + 2 * k] = (a[0] - b[0]) / (2 * e); D[m * 16 + 2 * k + 1] = (a[1] - b[1]) / (2 * e); }
    m++;
  }
  const d = Float64Array.from(start), J = new Float64Array(10), W = 11; let err = 0; const info = new Float64Array(64);
  for (let it = 0; it < 15; it++) {
    const now = q.map((p, k) => [p[0] + d[2 * k], p[1] + d[2 * k + 1]]) as Quad; if (!convex(now)) return null;
    const T = squareToQuad(now), M = new Float64Array(10 * W); let c = 0, ss = 0, sw = 0; err = 0;
    for (let i = 0; i < m; i++) {
      const [x, y] = mapUnit(T, P[i * 3], P[i * 3 + 1]), val = sample(B, x, y);
      const gx = (sample(B, x + 1, y) - sample(B, x - 1, y)) / 2, gy = (sample(B, x, y + 1) - sample(B, x, y - 1)) / 2;
      if (Number.isNaN(val + gx + gy)) continue;
      const t = P[i * 3 + 2], r = t - val, z = 1 / (1 + (r / 12) ** 2);
      for (let k = 0; k < 8; k++) J[k] = gx * D[i * 16 + 2 * k] + gy * D[i * 16 + 2 * k + 1];
      J[8] = 1; J[9] = (t - 128) / 64;
      for (let p = 0; p < 10; p++) { const f = z * J[p]; for (let k = p; k < 10; k++) M[p * W + k] += f * J[k]; M[p * W + 10] += f * r; }
      err += Math.min(40, Math.abs(r)); ss += z * r * r; sw += z; c++;
    }
    if (c < 60 || c < m * 0.5) return null;
    err /= c;
    for (let p = 0; p < 10; p++) for (let k = 0; k < p; k++) M[p * W + k] = M[k * W + p];
    for (const p of [8, 9]) { // gain and offset: held near 1 and 0, then taken out
      M[p * W + p] += 0.05 * c;
      for (let k = 0; k < 10; k++) if (k !== p) { const f = M[k * W + p] / M[p * W + p]; for (let l = 0; l < W; l++) M[k * W + l] -= f * M[p * W + l]; }
    }
    const S = new Float64Array(64), g = new Float64Array(8), noise = Math.max(0.5, ss / sw);
    let trace = 0; for (let p = 0; p < 8; p++) trace += M[p * W + p] / 8;
    for (let p = 0; p < 8; p++) { for (let k = 0; k < 8; k++) { S[p * 8 + k] = M[p * W + k]; info[p * 8 + k] = M[p * W + k] / noise; } g[p] = M[p * W + 10]; S[p * 9] += 1e-4 * trace + 0.1; }
    const inv = invert8(S); if (!inv) return null;
    const u = mulVec(inv, g); let most = 0;
    for (let k = 0; k < 8; k++) { d[k] += u[k]; most = Math.max(most, Math.abs(u[k])); }
    if (!(most < 50)) return null;
    if (most < 0.003) break;
  }
  return { d, info, err };
}

// refIdx: the frame the area was marked on. Its corners are given, not measured, so they stay where they are and the
// neighbour steps carry that to the other frames.
export function calmQuads(frames: Gray[], samples: QuadSample[], refIdx = -1): QuadSample[] {
  const N = samples.length;
  if (N < 5) return samples;
  const flat = (q: Quad) => Float64Array.from(q.flat()), X = samples.map(s => flat(s.q));
  const eye = (v: number) => { const m = new Float64Array(64); for (let i = 0; i < 8; i++) m[i * 9] = v; return m; };
  const steps: { d: Float64Array; info: Mat; held: boolean }[] = [];
  let last: Float64Array = new Float64Array(8);
  for (let i = 0; i < N - 1; i++) {
    const by = X[i + 1].map((v, k) => v - X[i][k]), lost = samples[i].lost || samples[i + 1].lost;
    if (frames[i] === frames[i + 1] && !lost) { steps.push({ d: new Float64Array(8), info: eye(1e4), held: false }); continue; }
    let found: { d: Float64Array; info: Mat; err: number } | null = null;
    if (!lost) for (const m of [last, by]) { const r = quadStep(frames[i], frames[i + 1], samples[i].q, m); if (r && (!found || r.err < found.err - 0.05)) found = r; }
    if (found && found.err < 12) {
      last = found.d;
      // Noise alone would allow more trust than a step deserves: its errors lean the same way on every frame and add up
      // where the picture holds a corner weakly (x10). And no corner is measured better than a few hundredths of a pixel
      const cov = invert8(found.info.map((v, k) => (k % 9 ? v : v * (1 + 1e-6) + 1e-3)));
      const info = cov && invert8(cov.map((v, k) => v * 10 + (k % 9 ? 0 : 0.03 ** 2)));
      if (info) { steps.push({ d: found.d, info, held: true }); continue; }
    }
    if (!lost) last = by;
    steps.push({ d: by, info: eye(lost ? 1 : 25), held: false });
  }
  // How much more the reference match trembles than the neighbour steps, in the same measure (8 values: median of chi square 7.34)
  const off = steps.map((s, i) => (s.held ? form(s.info, X[i + 1].map((v, k) => v - X[i][k] - s.d[k])) : -1)).filter(v => v >= 0).sort((a, b) => a - b);
  if (off.length < 4) return samples;
  const ratio = Math.max(0.5, off[off.length >> 1] / 7.34 / 2), none = eye(1e-8);
  const infoAt = X.map((_, i) => { if (i === refIdx) return eye(1e6); const a = steps[i - 1], b = steps[i], s = b?.held ? b : a?.held ? a : null; return samples[i].lost || !s ? (samples[i].lost ? none : eye(1)) : s.info.map((v, k) => v / ratio + (k % 9 ? 0 : 1e-8)); });
  let Y = X.map(x => x.slice());
  for (let it = 0; it < 8; it++) {
    const D = infoAt.map((m, i) => { const w = it && !samples[i].lost && i !== refIdx ? 1 / (1 + form(m, X[i].map((v, k) => v - Y[i][k])) / 24) : 1; return m.map(v => v * w); });
    const b = D.map((m, i) => mulVec(m, X[i])), E: Mat[] = [];
    steps.forEach((s, i) => {
      // a measured step hardly ever gives way: when the reference match changes its mind, the change spreads out
      const w = it > 1 ? 1 / (1 + form(s.info, s.d.map((v, k) => Y[i + 1][k] - Y[i][k] - v)) / (s.held ? 2000 : 72)) : 1, m = s.info.map(v => v * w), f = mulVec(m, s.d);
      for (let k = 0; k < 64; k++) { D[i][k] += m[k]; D[i + 1][k] += m[k]; }
      for (let k = 0; k < 8; k++) { b[i][k] -= f[k]; b[i + 1][k] += f[k]; }
      E.push(m); // minus this block couples i and i + 1
    });
    const inv: Mat[] = [];
    for (let i = 0; i < N; i++) {
      if (i) { // D[i] -= E * inv(D[i-1]) * E,  b[i] += E * inv(D[i-1]) * b[i-1]
        const G = new Float64Array(64), e = E[i - 1], v = inv[i - 1];
        for (let r = 0; r < 8; r++) for (let k = 0; k < 8; k++) { const f = e[r * 8 + k]; for (let c = 0; c < 8; c++) G[r * 8 + c] += f * v[k * 8 + c]; }
        for (let r = 0; r < 8; r++) { for (let c = 0; c < 8; c++) { let s = 0; for (let k = 0; k < 8; k++) s += G[r * 8 + k] * e[k * 8 + c]; D[i][r * 8 + c] -= s; } for (let k = 0; k < 8; k++) b[i][r] += G[r * 8 + k] * b[i - 1][k]; }
      }
      const v = invert8(D[i]); if (!v) return samples;
      inv.push(v);
    }
    const Z: Float64Array[] = new Array(N);
    Z[N - 1] = mulVec(inv[N - 1], b[N - 1]);
    for (let i = N - 2; i >= 0; i--) { const f = mulVec(E[i], Z[i + 1]); Z[i] = mulVec(inv[i], b[i].map((v, k) => v + f[k])); }
    Y = Z;
  }
  return samples.map((s, i) => {
    const q = [0, 1, 2, 3].map(k => [Y[i][2 * k], Y[i][2 * k + 1]]) as Quad;
    return Y[i].every(Number.isFinite) && convex(q) ? { ...s, q } : s;
  });
}

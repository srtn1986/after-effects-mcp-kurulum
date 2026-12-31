// Track a label wrapped around an upright cylinder (jar, bottle, can). The region runs from silhouette to
// silhouette; its top and bottom edges are elliptical arcs. Per frame: four corners, the bulge of the top and
// bottom arc, and how far the cylinder has turned since the reference frame.
import { Gray, TrackOptions, ScoreLevel, sample, samplePlane, trackSequence } from "./tracker";

// TLx TLy TRx TRy BRx BRy BLx BLy, bulge of the top arc (up) and bottom arc (down), turn (radians)
export type CylParams = number[];
export interface CylSample { p: CylParams; score: number; lost?: boolean; visible?: number; mask?: Float64Array } // visible: share of the label not covered, mask: where
export interface CylResult { samples: CylSample[]; edges: { top: boolean; bottom: boolean; left: boolean; right: boolean } }
type P2 = [number, number];
const NP = 11, PHI = 10;
// Visibility for the side edges is read this far round (radians), not at the edge itself: when the outline is a
// little off, the samples at the edge mix with the background and would look covered
const SIDE = 0.8;
const EDGE_W = 0.02, PRIOR_W = 0.01;

// Point at angle th (radians, 0 = facing the camera, +-90 deg = silhouettes) and height v (0 top, 1 bottom)
export function cylPoint(p: CylParams, th: number, v: number): P2 {
  const a = (Math.sin(th) + 1) / 2, c = Math.cos(th);
  const tx = p[0] + (p[2] - p[0]) * a, ty = p[1] + (p[3] - p[1]) * a - p[8] * c;
  const bx = p[6] + (p[4] - p[6]) * a, by = p[7] + (p[5] - p[7]) * a + p[9] * c;
  return [tx + (bx - tx) * v, ty + (by - ty) * v];
}

export function solve(A: number[][], b: number[]): number[] | null {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let q = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[q][c])) q = r;
    if (Math.abs(M[q][c]) < 1e-14) return null;
    [M[c], M[q]] = [M[q], M[c]];
    for (let r = 0; r < n; r++) if (r !== c) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / r[i]);
}
export const median = (a: number[]): number => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : NaN;
const dot = (a: Float64Array, b: Float64Array) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };

// ---- outline edges ----
// Brightness step across the line at (x, y) in direction (nx, ny)
const step = (g: Gray, x: number, y: number, nx: number, ny: number, plane = 0) => plane
  ? samplePlane(g, plane, x + nx, y + ny) - samplePlane(g, plane, x - nx, y - ny)
  : sample(g, x + nx, y + ny) - sample(g, x - nx, y - ny);

// Sub-pixel offset of the edge within +-R of (x, y); sign 1/-1 = dark to light / light to dark, 0 = either
// (out-of-focus edges are too gentle for a one-pixel step, so a wider one is tried next)
function findEdge(g: Gray, x: number, y: number, nx: number, ny: number, R: number, sign: number, plane = 0): number | null {
  const at_ = (o: number) => samplePlane(g, plane, x + nx * o, y + ny * o);
  for (const half of plane ? [2, 4] : [1, 4]) {
    let best = 0, at = 0;
    for (let o = -R; o <= R; o += 0.25 * half) {
      const d = step(g, x + nx * o, y + ny * o, nx * half, ny * half, plane), a = sign ? d * sign : Math.abs(d);
      if (a > best) { best = a; at = o; }
    }
    if (best < (half < 4 ? 12 : 20)) continue;
    const reach = half === 1 ? 2.5 : half === 2 ? 4 : 7;
    const mid = (at_(at - reach) + at_(at + reach)) / 2;
    let prev = at_(at - reach) - mid;
    for (let o = at - reach + 0.1; o <= at + reach; o += 0.1) {
      const cur = at_(o) - mid;
      if (prev * cur <= 0 && prev !== cur) return o - 0.1 + (0.1 * prev) / (prev - cur);
      prev = cur;
    }
    return at;
  }
  return null;
}

// top/bottom: edge sign, 0 = no usable edge; plane: where each edge shows, 0 brightness, 1 and 2 color
interface Outline { top: number; bottom: number; left: boolean; right: boolean; plane: { top: number; bottom: number; left: number; right: number } }
interface EdgeObs { r: number[]; o: number; m?: number } // derivative of the edge position by parameter, measured offset

function edgeObs(g: Gray, p: CylParams, ol: Outline, R: number, sees: (th: number, v: number) => boolean = () => true): EdgeObs[] {
  const groups: EdgeObs[][] = [[], [], [], []];
  for (let s = -0.96; s <= 0.961; s += 0.04) {
    const th = Math.asin(s), a = (s + 1) / 2, c = Math.cos(th);
    if (ol.top && sees(th - p[PHI], 0.1)) {
      const [x, y] = cylPoint(p, th, 0), o = findEdge(g, x, y, 0, 1, R, ol.top, ol.plane.top), r = Array(NP).fill(0);
      if (o !== null) { r[1] = 1 - a; r[3] = a; r[8] = -c; groups[0].push({ r, o }); }
    }
    if (ol.bottom && sees(th - p[PHI], 0.9)) {
      const [x, y] = cylPoint(p, th, 1), o = findEdge(g, x, y, 0, 1, R, ol.bottom, ol.plane.bottom), r = Array(NP).fill(0);
      if (o !== null) { r[7] = 1 - a; r[5] = a; r[9] = c; groups[1].push({ r, o }); }
    }
  }
  for (let v = 0.05; v < 0.96; v += 0.05) {
    if (ol.left && sees(-SIDE, v)) {
      const o = findEdge(g, p[0] + (p[6] - p[0]) * v, p[1] + (p[7] - p[1]) * v, 1, 0, R, 0, ol.plane.left), r = Array(NP).fill(0);
      if (o !== null) { r[0] = 1 - v; r[6] = v; groups[2].push({ r, o }); }
    }
    if (ol.right && sees(SIDE, v)) {
      const o = findEdge(g, p[2] + (p[4] - p[2]) * v, p[3] + (p[5] - p[3]) * v, 1, 0, R, 0, ol.plane.right), r = Array(NP).fill(0);
      if (o !== null) { r[2] = 1 - v; r[4] = v; groups[3].push({ r, o }); }
    }
  }
  // artwork crossing the outline gives stray hits: keep only those close to the side's median, and
  // ignore a side where most of the line has no edge
  const out: EdgeObs[] = [];
  groups.forEach((q, k) => {
    if (q.length < (k < 2 ? 12 : 6)) return;
    const m = median(q.map(e => e.o));
    for (const e of q) if (Math.abs(e.o - m) < Math.max(2, R / 2)) out.push({ ...e, m });
  });
  return out;
}

// What any upright cylinder obeys, as weak extra observations; they decide only where the outline is covered:
// top and bottom lean alike, and (perspective) the two bulges add up to a small share of the height
function shapePriors(p: CylParams, ref?: CylParams): { r: number[]; o: number; w: number }[] {
  const wd = p[2] - p[0], h = (p[5] + p[7] - p[1] - p[3]) / 2;
  const lean = Array(NP).fill(0), sum = Array(NP).fill(0);
  lean[5] = 1; lean[7] = -1; lean[3] = -1; lean[1] = 1;
  sum[8] = 1; sum[9] = 1;
  const more: { r: number[]; o: number; w: number }[] = [];
  if (ref) { // the sides keep the taper they had, and the axis stays square to the arcs
    const taper = Array(NP).fill(0), axis = Array(NP).fill(0), t = p[4] - p[6] - wd, want = ((ref[4] - ref[6]) / (ref[2] - ref[0]) - 1) * wd;
    taper[4] = 1; taper[6] = -1; taper[2] = -1; taper[0] = 1;
    axis[4] = axis[6] = 0.5; axis[0] = axis[2] = -0.5;
    const skew = (q: CylParams) => ((q[4] + q[6] - q[0] - q[2]) / 2 / ((q[5] + q[7] - q[1] - q[3]) / 2)) + (q[3] - q[1]) / (q[2] - q[0]);
    const w = 6 / Math.max(1, 0.01 * wd) ** 2;
    more.push({ r: taper, o: want - t, w }, { r: axis, o: (skew(ref) - skew(p)) * h, w });
  }
  return [
    ...more,
    { r: lean, o: p[3] - p[1] - (p[5] - p[7]), w: 6 / Math.max(1, 0.01 * wd) ** 2 },
    { r: sum, o: h / 10 - p[8] - p[9], w: 6 / Math.max(1, h / 15) ** 2 }
  ];
}

// Move the marked box onto the label's real outline in the reference frame and find the two arcs
function snapReference(g: Gray, box: { x0: number; y0: number; x1: number; y1: number }): { p: CylParams; ol: Outline } {
  const w = box.x1 - box.x0, h = box.y1 - box.y0;
  // brightness decides; an edge it does not show is looked for in the color
  const inPlanes = <T extends { v: number }>(find: (plane: number) => T): T & { plane: number } => {
    const y = find(0);
    if (y.v > 0 || !g.u) return { ...y, plane: 0 };
    const a = find(1), b = find(2);
    return a.v >= b.v ? { ...a, plane: a.v ? 1 : 0 } : { ...b, plane: 2 };
  };
  const arc = (y: number, B: number, dir: number, plane: number) => { // dir -1: top arc (bulges up), 1: bottom arc
    let up = 0, down = 0, n = 0;
    for (let s = -0.92; s <= 0.93; s += 0.04) {
      const v = step(g, box.x0 + (w * (s + 1)) / 2, y + dir * B * Math.sqrt(1 - s * s), 0, plane ? 2 : 1, plane);
      if (Number.isNaN(v)) continue;
      n++; up += Math.min(30, Math.max(0, v)); down += Math.min(30, Math.max(0, -v));
    }
    return n ? (up > down ? up : -down) / n : 0;
  };
  const horizontal = (yEdge: number, dir: number, plane: number) => {
    let best = { v: 0, y: yEdge, B: 0, sign: 0 };
    for (let B = -0.2 * w; B <= 0.2 * w; B += Math.max(0.5, 0.004 * w)) {
      const c0 = yEdge - dir * Math.max(0, B);
      for (let o = -0.08 * h; o <= 0.08 * h; o += 0.5) {
        const m = arc(c0 + o, B, dir, plane), v = Math.abs(m) * (1 - (0.4 * Math.abs(o)) / (0.08 * h + 1));
        if (v > best.v) best = { v, y: c0 + o, B, sign: Math.sign(m) };
      }
    }
    return best.v >= 7 ? best : { v: 0, y: yEdge, B: 0, sign: 0 };
  };
  const top = inPlanes(c => horizontal(box.y0, -1, c)), bottom = inPlanes(c => horizontal(box.y1, 1, c));
  // sides may lean (perspective): search the upper and lower end separately, between the arcs' own ends
  const vertical = (x: number, plane: number) => {
    let best = { v: 0, a: x, b: x };
    const R = 0.05 * w, inc = Math.max(1, R / 12), y0 = top.y, y1 = bottom.y;
    for (let oa = -R; oa <= R; oa += inc) for (let ob = -R; ob <= R; ob += inc) {
      const d: number[] = [];
      for (let v = 0.06; v < 0.95; v += 0.05) {
        // strongest step close to the line, so a coarse grid still meets a sharp edge
        let m = 0;
        for (let k = -inc / 2; k <= inc / 2 + 0.01; k += inc / 2) {
          const q = Math.abs(step(g, x + oa + (ob - oa) * v + k, y0 + (y1 - y0) * v, plane ? 2 : 1, 0, plane));
          if (q > m) m = q;
        }
        d.push(m);
      }
      const m = median(d) * (1 - (0.2 * (Math.abs(oa) + Math.abs(ob))) / (R + 1));
      if (m > best.v) best = { v: m, a: x + oa, b: x + ob };
    }
    return best.v >= 8 ? best : { v: 0, a: x, b: x };
  };
  const left = inPlanes(c => vertical(box.x0, c)), right = inPlanes(c => vertical(box.x1, c));
  const ol: Outline = { top: top.sign, bottom: bottom.sign, left: left.v > 0, right: right.v > 0,
    plane: { top: top.plane, bottom: bottom.plane, left: left.plane, right: right.plane } };
  let p: CylParams = [left.a, top.y, right.a, top.y, right.b, bottom.y, left.b, bottom.y, top.B, bottom.B, 0];
  for (let it = 0; it < 10; it++) {
    const obs = edgeObs(g, p, ol, it < 4 ? Math.max(4, 0.02 * w) : 3);
    if (!obs.length) break;
    const A = Array.from({ length: PHI }, (_, i) => Array.from({ length: PHI }, (_, j) => (i === j ? 1e-3 : 0)));
    const b = Array(PHI).fill(0);
    for (const e of obs) {
      const wt = 1 / (1 + e.o * e.o);
      for (let i = 0; i < PHI; i++) { b[i] += wt * e.r[i] * e.o; for (let j = 0; j < PHI; j++) A[i][j] += wt * e.r[i] * e.r[j]; }
    }
    for (const e of shapePriors(p)) for (let i = 0; i < PHI; i++) { b[i] += e.w * e.r[i] * e.o; for (let j = 0; j < PHI; j++) A[i][j] += e.w * e.r[i] * e.r[j]; }
    const d = solve(A, b);
    if (!d) break;
    p = p.map((x, i) => (i < PHI ? x + d[i] : x));
    if (Math.max(...d.map(Math.abs)) < 0.01) break;
  }
  return { p, ol };
}

// ---- texture ----
const GU = 84, GV = 46; // sample grid: angle x height
const gridAt = (th: number, v: number) => Math.max(0, Math.min(GU - 1, Math.floor(((th + 1.2) / 2.4) * GU))) * GV
  + Math.max(0, Math.min(GV - 1, Math.floor(((v - 0.03) / 0.94) * GV)));
// Visibility averaged over +-radius frames, and read between the grid's cells
export function calmMasks(s: CylSample[], radius: number): (Float64Array | null)[] {
  return s.map((_, f) => {
    const m = new Float64Array(GU * GV); let n = 0, any = false;
    for (let g = Math.max(0, f - radius); g <= Math.min(s.length - 1, f + radius); g++) {
      if (s[g].lost) continue;
      const q = s[g].mask; n++; if (q) any = true;
      for (let i = 0; i < m.length; i++) m[i] += q ? q[i] : 1;
    }
    return any ? m.map(x => x / n) : null;
  });
}
export function maskAt(m: Float64Array | null, th: number, v: number): number {
  if (!m) return 1;
  const x = Math.max(0, Math.min(GU - 1.001, ((th + 1.2) / 2.4) * GU - 0.5)), y = Math.max(0, Math.min(GV - 1.001, ((v - 0.03) / 0.94) * GV - 0.5));
  const i = x | 0, j = y | 0, a = x - i, b = y - j, k = i * GV + j;
  return (m[k] * (1 - b) + m[k + 1] * b) * (1 - a) + (m[k + GV] * (1 - b) + m[k + GV + 1] * b) * a;
}
// Is the label uncovered at angle th (from the reference), height v, in this frame?
export const cylSees = (s: CylSample, th: number, v: number): boolean => !s.mask || s.mask[gridAt(th, v)] > 0.5;
class Texture {
  private pts: P2[] = [];
  private high = Float64Array.from({ length: GV }, (_, j) => 0.03 + (0.94 * (j + 0.5)) / GV); // heights of one column
  private raw: Float64Array;           // reference brightness
  private t: Float64Array;             // weighted, zero mean, unit norm
  private w = new Float64Array(GU * GV).fill(1); // 0 = something stands in front of the label there
  visible = 1;
  constructor(ref: Gray, p: CylParams) {
    for (let i = 0; i < GU; i++) for (let j = 0; j < GV; j++) this.pts.push([-1.2 + (2.4 * (i + 0.5)) / GU, 0.03 + (0.94 * (j + 0.5)) / GV]);
    const raw = this.read(ref, p);
    const t = raw && this.normalize(raw);
    if (!raw || !t) throw new Error("The area is partly outside the frame, or has no detail to track, at the reference time.");
    this.raw = raw; this.t = t;
  }
  private read(g: Gray, p: CylParams): Float64Array | null {
    // cylPoint and sample written out: this is where nearly all the tracking time goes. One column shares its angle.
    const o = new Float64Array(this.pts.length), d = g.data, W = g.w, mx = g.w - 1.001, my = g.h - 1.001;
    for (let i = 0, k = 0; i < GU; i++) {
      const th = this.pts[k][0] + p[PHI], a = (Math.sin(th) + 1) / 2, c = Math.cos(th);
      const tx = p[0] + (p[2] - p[0]) * a, ty = p[1] + (p[3] - p[1]) * a - p[8] * c;
      const bx = p[6] + (p[4] - p[6]) * a - tx, by = p[7] + (p[5] - p[7]) * a + p[9] * c - ty;
      for (let q = 0; q < GV; q++, k++) {
        const v = this.high[q], x = tx + bx * v - 0.5, y = ty + by * v - 0.5;
        if (!(x >= 0 && y >= 0 && x <= mx && y <= my)) return null;
        const x0 = x | 0, y0 = y | 0, fx = x - x0, z = y0 * W + x0, e = d[z] + (d[z + 1] - d[z]) * fx, f = d[z + W] + (d[z + W + 1] - d[z + W]) * fx;
        o[k] = e + (f - e) * (y - y0);
      }
    }
    return o;
  }
  private normalize(o: Float64Array): Float64Array | null {
    const w = this.w, out = new Float64Array(o.length);
    let m = 0, n = 0, s = 0;
    for (let i = 0; i < o.length; i++) { m += w[i] * o[i]; n += w[i]; }
    m /= n;
    for (let i = 0; i < o.length; i++) { out[i] = (o[i] - m) * Math.sqrt(w[i]); s += out[i] * out[i]; }
    if (!(s > 1e-6)) return null;
    s = 1 / Math.sqrt(s);
    for (let i = 0; i < o.length; i++) out[i] *= s;
    return out;
  }
  values(g: Gray, p: CylParams): Float64Array | null { const o = this.read(g, p); return o && this.normalize(o); }
  getWeights(): Float64Array { return this.w; }
  setWeights(w: Float64Array) {
    this.w = w;
    let n = 0; for (const x of w) n += x;
    this.visible = n / w.length;
    const t = this.normalize(this.raw); if (t) this.t = t;
  }
  // Find what covers the label at pose p: patches whose brightness does not follow the reference
  updateWeights(g: Gray, p: CylParams) {
    const o = this.read(g, p);
    if (!o) return;
    const N = o.length, r = new Float64Array(N);
    let w = this.w, a = 1, b = 0, sigma = 5;
    for (let it = 0; it < 6; it++) {
      let sw = 0, sx = 0, sy = 0, sxx = 0, sxy = 0;
      for (let i = 0; i < N; i++) { const x = this.raw[i], y = o[i], q = w[i]; sw += q; sx += q * x; sy += q * y; sxx += q * x * x; sxy += q * x * y; }
      const d = sw * sxx - sx * sx;
      if (!(d > 1e-6)) return;
      a = Math.min(2, Math.max(0.4, (sw * sxy - sx * sy) / d)); b = (sy - a * sx) / sw;
      const dev: number[] = [];
      for (let i = 0; i < N; i++) { r[i] = Math.abs(o[i] - a * this.raw[i] - b); if (w[i] > 0.5) dev.push(r[i]); }
      sigma = Math.max(6, 1.5 * median(dev));
      const q = new Float64Array(N);
      for (let i = 0; i < N; i++) q[i] = 1 / (1 + (r[i] / (3 * sigma)) ** 4);
      w = q;
    }
    // things in front are patches, not single points (those are blur and noise at letter edges)
    const out = new Float64Array(N), R = 3;
    for (let i = 0; i < GU; i++) for (let j = 0; j < GV; j++) {
      let sum = 0, n = 0;
      for (let k = Math.max(0, i - R); k <= Math.min(GU - 1, i + R); k++) for (let l = Math.max(0, j - R); l <= Math.min(GV - 1, j + R); l++) { sum += w[k * GV + l]; n++; }
      const x = Math.max(0, Math.min(1, (sum / n - 0.6) / 0.25));
      out[i * GV + j] = x;
    }
    let vis = 0; for (const x of out) vis += x;
    if (vis / N > 0.2) this.setWeights(out);
  }
  // Is the label visible at angle th (from the reference), height v?
  sees(th: number, v: number): boolean { return this.w[gridAt(th, v)] > 0.5; }
  // Coarse search around p (every 23rd point): shift, then a small turn and size change; best few starts
  search(g: Gray, p: CylParams, radius: number): CylParams[] {
    const idx: number[] = []; for (let i = 0; i < this.pts.length; i += 23) idx.push(i);
    const quick = (q: CylParams) => {
      let col = -1, X = 0, Y = 0, DX = 0, DY = 0;
      let a = 0, b = 0, aa = 0, bb = 0, ab = 0, n = 0;
      for (const i of idx) {
        if (this.w[i] < 0.5) continue;
        const at = (i / GV) | 0;
        if (at !== col) {
          col = at;
          const th = this.pts[i][0] + q[PHI], s = (Math.sin(th) + 1) / 2, c = Math.cos(th);
          X = q[0] + (q[2] - q[0]) * s; Y = q[1] + (q[3] - q[1]) * s - q[8] * c;
          DX = q[6] + (q[4] - q[6]) * s - X; DY = q[7] + (q[5] - q[7]) * s + q[9] * c - Y;
        }
        const v = sample(g, X + DX * this.pts[i][1], Y + DY * this.pts[i][1]);
        if (Number.isNaN(v)) return -1;
        const t = this.raw[i]; n++; a += t; b += v; aa += t * t; bb += v * v; ab += t * v;
      }
      const d = (aa - (a * a) / n) * (bb - (b * b) / n);
      return d > 0 ? (ab - (a * b) / n) / Math.sqrt(d) : -1;
    };
    const move = (q: CylParams, dx: number, dy: number, f: number, turn: number) => {
      const cx = (q[0] + q[2] + q[4] + q[6]) / 4, cy = (q[1] + q[3] + q[5] + q[7]) / 4;
      return q.map((x, k) => k === PHI ? x + turn : k >= 8 ? x * f : k % 2 ? cy + (x - cy) * f + dy : cx + (x - cx) * f + dx);
    };
    const inc = Math.max(2, (p[2] - p[0]) / 130);
    const found: { q: CylParams; s: number }[] = [];
    for (let dy = -radius; dy <= radius; dy += inc) for (let dx = -radius; dx <= radius; dx += inc) {
      const q = move(p, dx, dy, 1, 0); found.push({ q, s: quick(q) });
    }
    const top = found.sort((a, b) => b.s - a.s).slice(0, 8), fine: typeof found = [];
    for (const c of top) for (const f of [0.95, 1, 1.05]) for (const t of [-0.1, 0, 0.1]) { const q = move(c.q, 0, 0, f, t); fine.push({ q, s: quick(q) }); }
    return fine.sort((a, b) => b.s - a.s).slice(0, 4).map(c => c.q);
  }
  score(g: Gray, p: CylParams): number { const v = this.values(g, p); return v ? dot(this.t, v) : -1; }
  // Gauss-Newton system: J J^T and J (template - image)
  system(g: Gray, p: CylParams): { A: number[][]; b: number[] } | null {
    // Slope of the picture at every point (whole pose moved a little), then the chain rule for each parameter
    const o = this.read(g, p), h = 0.3, by = (dx: number, dy: number) => this.read(g, p.map((v, k) => (k < 8 ? v + (k % 2 ? dy : dx) : v)));
    const xa = by(h, 0), xb = by(-h, 0), ya = by(0, h), yb = by(0, -h), base = o && this.normalize(o);
    if (!o || !base || !xa || !xb || !ya || !yb) return null;
    const N = o.length, w = this.w, J = Array.from({ length: NP }, () => new Float64Array(N));
    for (let i = 0, n = 0; i < GU; i++) {
      const th = this.pts[n][0] + p[PHI], sn = Math.sin(th), c = Math.cos(th), a = (sn + 1) / 2, da = c / 2;
      const txd = (p[2] - p[0]) * da, bxd = (p[4] - p[6]) * da, tyd = (p[3] - p[1]) * da + p[8] * sn, byd = (p[5] - p[7]) * da - p[9] * sn;
      for (let q = 0; q < GV; q++, n++) {
        const v = this.high[q], u = 1 - v, gx = (xa[n] - xb[n]) / (2 * h), gy = (ya[n] - yb[n]) / (2 * h);
        J[0][n] = gx * (1 - a) * u; J[2][n] = gx * a * u; J[4][n] = gx * a * v; J[6][n] = gx * (1 - a) * v;
        J[1][n] = gy * (1 - a) * u; J[3][n] = gy * a * u; J[5][n] = gy * a * v; J[7][n] = gy * (1 - a) * v;
        J[8][n] = -gy * c * u; J[9][n] = gy * c * v;
        J[PHI][n] = gx * (txd * u + bxd * v) + gy * (tyd * u + byd * v);
      }
    }
    // the values are compared at zero mean and unit length: take that into the slopes
    let sw = 0, m = 0, l = 0;
    for (let i = 0; i < N; i++) { sw += w[i]; m += w[i] * o[i]; }
    m /= sw;
    for (let i = 0; i < N; i++) l += w[i] * (o[i] - m) ** 2;
    l = 1 / Math.sqrt(l);
    for (const x of J) {
      let mj = 0, along = 0;
      for (let i = 0; i < N; i++) mj += w[i] * x[i];
      mj /= sw;
      for (let i = 0; i < N; i++) { x[i] = (x[i] - mj) * Math.sqrt(w[i]) * l; along += x[i] * base[i]; }
      for (let i = 0; i < N; i++) x[i] -= along * base[i];
    }
    const e = base.map((v, i) => this.t[i] - v), A = J.map(() => Array(NP).fill(0));
    for (let i = 0; i < NP; i++) for (let j = i; j < NP; j++) A[i][j] = A[j][i] = dot(J[i], J[j]);
    return { A, b: J.map(r => dot(r, e)) };
  }
  fit(g: Gray, start: CylParams): { p: CylParams; score: number } {
    let p = start, score = this.score(g, p), lam = 1e-3;
    for (let it = 0; it < 15; it++) {
      const s = this.system(g, p);
      if (!s) break;
      let moved = 0;
      for (let t = 0; t < 6; t++) {
        const d = solve(s.A.map((r, i) => r.map((v, j) => (i === j ? v * (1 + lam) : v))), s.b);
        const q = d && p.map((x, i) => x + d[i]), ns = q ? this.score(g, q) : -1;
        if (d && q && ns > score) { p = q; score = ns; lam = Math.max(1e-7, lam / 5); moved = Math.max(...d.slice(0, PHI).map(Math.abs)); break; }
        lam *= 8;
      }
      if (moved < 0.01) break;
    }
    return { p, score };
  }
}

// Fill lost frames between good neighbours (or hold the nearest one)
function fillLost(s: CylSample[]) {
  for (let i = 0; i < s.length; i++) {
    if (!s[i].lost) continue;
    let a = i - 1; while (a >= 0 && s[a].lost) a--;
    let b = i; while (b < s.length && s[b].lost) b++;
    for (let j = i; j < b; j++) {
      const A = a >= 0 ? s[a].p : s[b]?.p, B = b < s.length ? s[b].p : A;
      if (A && B) { const f = a >= 0 && b < s.length ? (j - a) / (b - a) : 0; s[j] = { ...s[j], p: A.map((x, k) => x + (B[k] - x) * f) }; }
    }
    i = b;
  }
}

// Local quadratic fit over +-radius frames: calms jitter without lagging behind a camera move
function smoothCyl(s: CylSample[], radius: number): CylSample[] {
  if (radius <= 0) return s;
  return s.map((cur, f) => {
    const idx: number[] = [];
    for (let j = Math.max(0, f - radius); j <= Math.min(s.length - 1, f + radius); j++) if (!s[j].lost) idx.push(j);
    if (idx.length < 4) return cur;
    const p = cur.p.map((old, k) => {
      const A = [[1e-9, 0, 0], [0, 1e-9, 0], [0, 0, 1e-9]], g = [0, 0, 0];
      for (const j of idx) {
        const t = (j - f) / radius, w = (1 - Math.abs((j - f) / (radius + 1)) ** 3) ** 3, b = [1, t, t * t];
        for (let a = 0; a < 3; a++) { g[a] += w * b[a] * s[j].p[k]; for (let c = 0; c < 3; c++) A[a][c] += w * b[a] * b[c]; }
      }
      return solve(A, g)?.[0] ?? old;
    });
    return { ...cur, p };
  });
}

export function trackCylinder(
  frames: Gray[], refIdx: number, region: { cx: number; cy: number; w: number; h: number }, opts: TrackOptions = {}, smoothing = 6
): CylResult {
  const { p: ref, ol } = snapReference(frames[refIdx], {
    x0: region.cx - region.w / 2, y0: region.cy - region.h / 2, x1: region.cx + region.w / 2, y1: region.cy + region.h / 2
  });
  const tex = new Texture(frames[refIdx], ref);
  // rough position first (wide search), so the fine fit starts within reach of the texture
  const rough = trackSequence(frames, refIdx, region, opts);
  const place = (i: number): CylParams => {
    const r = rough[i], c = Math.cos(r.r) * r.s, s = Math.sin(r.r) * r.s, q = [...ref];
    for (let k = 0; k < 8; k += 2) { const x = ref[k] - region.cx, y = ref[k + 1] - region.cy; q[k] = r.cx + c * x - s * y; q[k + 1] = r.cy + s * x + c * y; }
    q[8] *= r.s; q[9] *= r.s;
    return q;
  };
  // Texture alone lets the silhouettes drift while the cylinder turns (jars are not perfectly round, the camera
  // is not infinitely far): refine together with the measured outline
  const withEdges = (g: Gray, cur: { p: CylParams; score: number }, wide: number, rounds: number): { p: CylParams; score: number } => {
    let p = cur.p;
    for (let it = 0; it < rounds; it++) {
      const sys = tex.system(g, p);
      if (!sys) return cur;
      for (const e of edgeObs(g, p, ol, it < 2 ? wide : 4, (th, v) => tex.sees(th, v))) {
        const wt = EDGE_W / (1 + (e.o - e.m!) ** 2 * (it < 2 ? 0.05 : 1));
        for (let a = 0; a < NP; a++) { sys.b[a] += wt * e.r[a] * e.o; for (let c = 0; c < NP; c++) sys.A[a][c] += wt * e.r[a] * e.r[c]; }
      }
      for (const e of shapePriors(p, ref)) for (let a = 0; a < NP; a++) { sys.b[a] += PRIOR_W * e.w * e.r[a] * e.o; for (let c = 0; c < NP; c++) sys.A[a][c] += PRIOR_W * e.w * e.r[a] * e.r[c]; }
      const d = solve(sys.A.map((r, a) => r.map((x, c) => (a === c ? x * 1.0001 + 1e-12 : x))), sys.b);
      if (!d) return cur;
      p = p.map((x, k) => x + d[k]);
      if (Math.max(...d.slice(0, PHI).map(Math.abs)) < 0.02) break;
    }
    const score = tex.score(g, p);
    return score < cur.score - 0.15 ? cur : { p, score };
  };
  const anyEdge = !!(ol.top || ol.bottom || ol.left || ol.right), wideR = Math.max(6, 0.02 * region.w);
  const minScore = opts.minScore ?? 0.5;
  const weights: (Float64Array | undefined)[] = new Array(frames.length);
  let out: CylSample[] = new Array(frames.length);
  out[refIdx] = { p: ref, score: 1 };
  for (const dir of [1, -1]) {
    const level = new ScoreLevel(opts.relativeDrop ?? 0.8);
    let prev = ref, vel = ref.map(() => 0), lost = 0;
    tex.setWeights(new Float64Array(GU * GV).fill(1));
    const reach = opts.searchRadius ?? 0.08 * region.w;
    for (let i = refIdx + dir; i >= 0 && i < frames.length; i += dir) {
      const ahead = prev.map((x, k) => x + vel[k] * (lost + 1)), moved = place(i);
      moved[PHI] = prev[PHI];
      const start = [ahead, prev, moved].map(p => ({ p, s: tex.score(frames[i], p) })).sort((a, b) => b.s - a.s)[0].p;
      let res = tex.fit(frames[i], start);
      if (!level.ok(res.score, minScore)) {
        for (const q of tex.search(frames[i], start, Math.min(0.25 * region.w, reach * (1 + 0.5 * lost)))) {
          const r = tex.fit(frames[i], q);
          if (r.score > res.score) res = r;
        }
      }
      if (anyEdge && level.ok(res.score, minScore)) res = withEdges(frames[i], res, wideR, 3);
      if (level.ok(res.score, minScore) && Math.abs(res.p[PHI]) < 1.2) {
        level.add(res.score);
        const gap = lost + 1;
        tex.updateWeights(frames[i], res.p);
        weights[i] = tex.getWeights();
        vel = res.p.map((x, k) => (x - prev[k]) / gap);
        prev = res.p; lost = 0;
        out[i] = { p: res.p, score: res.score };
      } else {
        // keep moving through a short cover-up, then wait in place
        if (++lost > 8) vel = ref.map(() => 0);
        out[i] = { p: prev, score: res.score, lost: true };
      }
    }
  }
  fillLost(out);
  out = smoothCyl(out, smoothing);
  if (anyEdge) {
    out = out.map((c, i) => {
      if (c.lost || i === refIdx) return c;
      if (weights[i]) tex.setWeights(weights[i]!);
      return { ...c, ...withEdges(frames[i], c, wideR, 6), visible: tex.visible, mask: weights[i] };
    });
  }
  fillLost(out);
  return { samples: smoothCyl(out, smoothing), edges: { top: !!ol.top, bottom: !!ol.bottom, left: ol.left, right: ol.right } };
}

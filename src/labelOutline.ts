// Second pass for the cylinder mode: the label's real outline instead of a perfect cylinder's.
// The cylinder model wobbles by 1-3 px on soft or still footage and overhangs on oval jars. Here the print is
// locked with a similarity fit (steady space), the label's edges are measured in that space on every frame,
// averaged over time, and the 12 points of a Bezier Warp are fitted to the measured outline.
import { Gray, sample, samplePlane } from "./tracker";
import { CylResult, CylParams, cylPoint, cylSees, calmMasks, maskAt, solve, median } from "./cylinder";

export type P2 = [number, number];
type Sim = [number, number, number, number]; // x, y, scale*cos, scale*sin
export interface OutlineResult { warp: P2[][]; locked: number; measured: Record<Side, number>; softness: number[] }
export type Side = "top" | "bottom" | "left" | "right";
const FILL = 0.05; // weight of a guessed point next to a measured one
const SIDES: Side[] = ["top", "bottom", "left", "right"];

const toImage = (s: Sim, u: number, v: number): P2 => [s[0] + s[2] * u - s[3] * v, s[1] + s[3] * u + s[2] * v];
const toSteady = (s: Sim, x: number, y: number): P2 => {
  const n = s[2] * s[2] + s[3] * s[3], a = x - s[0], b = y - s[1];
  return [(s[2] * a + s[3] * b) / n, (s[2] * b - s[3] * a) / n];
};
const boxOf = (p: CylParams): Sim => {
  const cx = (p[0] + p[2] + p[4] + p[6]) / 4, cy = (p[1] + p[3] + p[5] + p[7]) / 4;
  return [cx, cy, (p[2] - p[0] + p[4] - p[6]) / 4, (p[3] - p[1] + p[5] - p[7]) / 4];
};
// b after a's inverse: how the label moved between two poses of the cylinder model, applied to s
const carry = (s: Sim, a: Sim, b: Sim): Sim => {
  const n = a[2] * a[2] + a[3] * a[3], c = (b[2] * a[2] + b[3] * a[3]) / n, d = (b[3] * a[2] - b[2] * a[3]) / n;
  const x = s[0] - a[0], y = s[1] - a[1];
  return [b[0] + c * x - d * y, b[1] + d * x + c * y, c * s[2] - d * s[3], d * s[2] + c * s[3]];
};

// ---- 1. steady space ----
function lockLabel(frames: Gray[], refIdx: number, cyl: CylResult, turn: number[]): { sims: Sim[]; locked: number } {
  const S = cyl.samples, box = S.map(s => boxOf(s.p)), ref = S[refIdx].p;
  const w = (ref[2] - ref[0] + ref[4] - ref[6]) / 2, h = (ref[5] + ref[7] - ref[1] - ref[3]) / 2, n = 56;
  // how visible a point is, blended over neighbouring frames and grid cells: points that switch on and off shake the lock
  const calm = calmMasks(S, 6);
  const shown = (f: number, u: number, v: number) => maskAt(calm[f], Math.asin(Math.max(-1, Math.min(1, (2 * u) / w))) - turn[f], v / h + 0.5);
  // the print slides over the jar's front as the jar turns: take that part out, so steady space follows the jar
  const slide = (u: number, v: number, by: number): P2 | null => {
    const a = Math.asin(Math.max(-1, Math.min(1, (2 * u) / w))), b = a + by, q = v / h + 0.5;
    return Math.abs(b) > 1.3 ? null : [(Math.sin(b) * w) / 2, v + (q * ref[9] - (1 - q) * ref[8]) * (Math.cos(b) - Math.cos(a))];
  };
  const template = (f: number, s: Sim) => {
    const T: [number, number, number][] = [];
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const u = ((i + 0.5) / n - 0.5) * 0.76 * w, v = ((j + 0.5) / n - 0.5) * 0.84 * h;
      if (shown(f, u, v) < 0.5) continue;
      const c = sample(frames[f], ...toImage(s, u, v));
      if (!Number.isNaN(c)) T.push([u, v, c]);
    }
    return T;
  };
  const fit = (f: number, T: [number, number, number][], from: number, start: Sim): { s: Sim; score: number } => {
    const g = frames[f], P: [number, number, number, number][] = [];
    for (const t of T) { const q = slide(t[0], t[1], turn[f] - turn[from]); const k = q ? shown(f, q[0], q[1]) : 0; if (q && k > 0.02) P.push([q[0], q[1], t[2], k]); }
    let s = [...start] as Sim, score = 0;
    if (P.length < 150) return { s: start, score: 0 };
    for (let it = 0; it < 12; it++) {
      const L: number[][] = [];
      let mt = 0, mc = 0, sw = 0;
      for (const [u, v, t, q] of P) {
        const [x, y] = toImage(s, u, v), c = sample(g, x, y);
        const gx = (sample(g, x + 1, y) - sample(g, x - 1, y)) / 2, gy = (sample(g, x, y + 1) - sample(g, x, y - 1)) / 2;
        if (Number.isNaN(c + gx + gy)) continue;
        L.push([gx, gy, gx * u + gy * v, gy * u - gx * v, t, c, q]); mt += q * t; mc += q * c; sw += q;
      }
      if (sw < 150) return { s: start, score: 0 };
      mt /= sw; mc /= sw;
      let st = 0, sq = 0, cc = 0;
      for (const l of L) { st += l[6] * (l[4] - mt) * (l[5] - mc); sq += l[6] * (l[4] - mt) ** 2; cc += l[6] * (l[5] - mc) ** 2; }
      const gain = st / (sq || 1), off = mc - gain * mt;
      score = st / Math.sqrt(sq * cc || 1);
      const A = Array.from({ length: 6 }, () => Array(6).fill(0)), b = Array(6).fill(0);
      for (const l of L) {
        const e = gain * l[4] + off - l[5], k = l[6] * (Math.abs(e) < 12 ? 1 : 12 / Math.abs(e)), J = [l[0], l[1], l[2], l[3], -l[4], -1];
        for (let i = 0; i < 6; i++) { b[i] += k * J[i] * e; for (let j = 0; j < 6; j++) A[i][j] += k * J[i] * J[j]; }
      }
      for (let i = 0; i < 6; i++) A[i][i] *= 1.0001;
      const d = solve(A, b);
      if (!d) return { s: start, score: 0 };
      s = s.map((x, i) => x + d[i]) as Sim;
      if (Math.hypot(d[0], d[1]) < 0.003 && Math.hypot(d[2], d[3]) * w < 0.006) break;
    }
    return { s, score };
  };
  const sims: Sim[] = new Array(frames.length);
  sims[refIdx] = [box[refIdx][0], box[refIdx][1], 1, 0];
  let locked = 1;
  for (const dir of [1, -1]) {
    let prev = sims[refIdx], T = template(refIdx, prev), key = refIdx, vel = [0, 0, 0, 0];
    for (let f = refIdx + dir; f >= 0 && f < frames.length; f += dir) {
      const byModel = carry(prev, box[f - dir], box[f]), limit = Math.max(4, 0.03 * w * Math.hypot(prev[2], prev[3]));
      const ok = (r: { s: Sim; score: number }) => r.score > 0.75 && Math.hypot(r.s[0] - byModel[0], r.s[1] - byModel[1]) < limit;
      // the previous motion first (smoother), the cylinder model's motion when that does not lead anywhere
      let r = fit(f, T, key, prev.map((x, i) => x + vel[i]) as Sim);
      if (!ok(r)) r = fit(f, T, key, byModel);
      if (ok(r)) { vel = r.s.map((x, i) => x - prev[i]); locked++; } else { r = { s: byModel, score: 0 }; vel = [0, 0, 0, 0]; }
      sims[f] = prev = r.s;
      // the view changes: renew the template (the chain may drift slowly, which the edges make up for)
      if (r.score > 0.8 && r.score < 0.965 && f - dir !== key) { const N = template(f, r.s); if (N.length > 300) { T = N; key = f; } }
    }
  }
  return { sims, locked };
}

// ---- 2. edges ----
interface Node { side: Side; k: number } // k: angle on top/bottom, height (0-1) on the sides
const NODES: Node[] = [
  ...(["top", "bottom"] as Side[]).flatMap(side => Array.from({ length: 23 }, (_, i) => ({ side, k: (i - 11) * 0.115 }))),
  ...(["left", "right"] as Side[]).flatMap(side => Array.from({ length: 19 }, (_, i) => ({ side, k: 0.5 + (i - 9) / 21 })))
];
const nodeAt = (p: CylParams, n: Node): P2 => n.side === "top" ? cylPoint(p, n.k, 0) : n.side === "bottom" ? cylPoint(p, n.k, 1)
  : cylPoint(p, n.side === "left" ? -Math.PI / 2 : Math.PI / 2, n.k);
function nodeNormal(p: CylParams, n: Node): P2 {
  const a = nodeAt(p, { side: n.side, k: n.k - 0.01 }), b = nodeAt(p, { side: n.side, k: n.k + 0.01 }), c = boxOf(p), m = nodeAt(p, n);
  const l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, x = -(b[1] - a[1]) / l, y = (b[0] - a[0]) / l;
  return (m[0] - c[0]) * x + (m[1] - c[1]) * y < 0 ? [-x, -y] : [x, y];
}
// Brightness across the edge every half pixel, averaged over 5 px along it
function profile(g: Gray, x: number, y: number, nx: number, ny: number, half: number, plane = 0): Float64Array {
  const L = new Float64Array(half * 4 + 1);
  for (let k = 0; k < L.length; k++) {
    const d = (k - half * 2) / 2;
    for (let q = -2; q <= 2; q++) L[k] += samplePlane(g, plane, x + nx * d - ny * q, y + ny * d + nx * q) / 5;
  }
  return L;
}
// Every edge within +-R: offset of the half-way crossing between the two levels around it. s = softness of the picture
function crossings(L: Float64Array, half: number, R: number, s: number): { o: number; w: number }[] {
  const at = (d: number) => L[Math.max(0, Math.min(L.length - 1, Math.round((d + half) * 2)))], out: { o: number; w: number }[] = [];
  const g = (d: number) => at(d + s) - at(d - s);
  for (let d = -R; d <= R; d += 0.5) {
    const v = Math.abs(g(d));
    if (!(v >= 8) || v < Math.abs(g(d - 0.5)) || v <= Math.abs(g(d + 0.5))) continue;
    const reach = 1.8 * s + 1.5, a = (at(d - reach) + at(d - reach - 0.5) + at(d - reach + 0.5)) / 3, b = (at(d + reach) + at(d + reach - 0.5) + at(d + reach + 0.5)) / 3, m = (a + b) / 2;
    if (!(Math.abs(b - a) >= 12)) continue;
    let best = NaN;
    for (let q = d - reach; q < d + reach; q += 0.5) {
      const x = at(q) - m, y = at(q + 0.5) - m;
      if (x === y || x * y > 0) continue;
      const o = q + (0.5 * x) / (x - y);
      if (Number.isNaN(best) || Math.abs(o - d) < Math.abs(best - d)) best = o;
    }
    if (!Number.isNaN(best)) out.push({ o: best, w: Math.min(1, v / 25) });
  }
  return out;
}
// How soft edges are in this frame: the narrowest step that already holds most of the brightness change
function softnessOf(profiles: (Float64Array | null)[], half: number, R: number): number {
  const found: number[] = [];
  for (const L of profiles) {
    if (!L) continue;
    const at = (d: number) => L[Math.max(0, Math.min(L.length - 1, Math.round((d + half) * 2)))];
    let best = 0, bd = 0;
    for (let d = -R; d <= R; d += 0.5) { const v = Math.abs(at(d + 2) - at(d - 2)); if (v > best) { best = v; bd = d; } }
    if (!(best > 15)) continue;
    let s = 1;
    while (s < 7 && Math.abs(at(bd + s) - at(bd - s)) < 0.75 * Math.abs(at(bd + 2 * s) - at(bd - 2 * s))) s += 0.5;
    found.push(s);
  }
  return found.length > 5 ? median(found) : NaN;
}

// ---- helpers for smoothing and fitting ----
// Local line or parabola through time around frame f; outliers lose their weight
function through(P: { f: number; v: number }[], f: number, r: number, degree = 2): number | null {
  const L = P.filter(p => Math.abs(p.f - f) <= r);
  if (L.length < Math.max(4, r * 0.3)) return null;
  const m = median(L.map(p => p.v)), n = degree + 1;
  let c = [m, 0, 0], tol = 4 * (median(L.map(p => Math.abs(p.v - m))) + 0.3);
  for (let it = 0; it < 4; it++) {
    const A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? [1e-9, 0.02, 0.3][i] : 0))), b = Array(n).fill(0), left: number[] = [];
    for (const p of L) {
      const t = (p.f - f) / (r + 1), e = Math.abs(p.v - c[0] - c[1] * t - c[2] * t * t) / tol;
      left.push(e * tol);
      const w = e < 1 ? (1 - e * e) ** 2 * (1 - Math.abs(t) ** 3) ** 3 : 0, B = [1, t, t * t];
      for (let i = 0; i < n; i++) { b[i] += w * B[i] * p.v; for (let j = 0; j < n; j++) A[i][j] += w * B[i] * B[j]; }
    }
    const d = solve(A, b);
    if (!d) return null;
    c = [d[0], d[1] ?? 0, d[2] ?? 0]; tol = Math.max(0.6, 5 * median(left));
  }
  return c[0];
}
const smoothRows = (R: number[][], r: number): number[][] => r <= 0 ? R : R.map((row, f) => row.map((old, k) => {
  const A = [[1e-9, 0, 0], [0, 1e-9, 0], [0, 0, 1e-9]], b = [0, 0, 0];
  for (let g = Math.max(0, f - r); g <= Math.min(R.length - 1, f + r); g++) {
    const t = (g - f) / (r + 1), w = (1 - Math.abs(t) ** 3) ** 3, B = [1, t, t * t];
    for (let i = 0; i < 3; i++) { b[i] += w * B[i] * R[g][k]; for (let j = 0; j < 3; j++) A[i][j] += w * B[i] * B[j]; }
  }
  return solve(A, b)?.[0] ?? old;
}));
// Weighted least squares on a few base functions, stray points damped
function curve(P: { x: number; y: number; w: number }[], base: (x: number) => number[], keep: number[]): number[] {
  const n = keep.length;
  let c: number[] = Array(n).fill(0), w = P.map(p => p.w);
  for (let it = 0; it < 5; it++) {
    const A = keep.map((q, i) => keep.map((_, j) => (i === j ? q : 0))), b = Array(n).fill(0);
    P.forEach((p, q) => { const B = base(p.x); for (let i = 0; i < n; i++) { b[i] += w[q] * B[i] * p.y; for (let j = 0; j < n; j++) A[i][j] += w[q] * B[i] * B[j]; } });
    c = solve(A, b) ?? c;
    w = P.map(p => { const e = Math.abs(base(p.x).reduce((s, v, i) => s + v * c[i], 0) - p.y); return p.w * (e < 0.6 ? 1 : (0.6 / e) * (e > 2.5 ? 0.2 : 1)); });
  }
  return c;
}
const value = (c: number[], B: number[]) => c.reduce((s, v, i) => s + v * B[i], 0);

// Cubic Bezier with fixed ends through a row of points
function bezierThrough(pts: P2[], arc = false): [P2, P2] {
  const a = pts[0], z = pts[pts.length - 1];
  const len = [0]; for (let i = 1; i < pts.length; i++) len.push(len[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  let t = arc ? pts.map((_, i) => 0.5 - Math.sin(Math.asin(Math.cos((Math.PI * i) / (pts.length - 1))) / 3)) : len.map(l => l / len[len.length - 1]), b: P2 = a, c: P2 = z;
  const at = (q: number): P2 => { const m = 1 - q; return [0, 1].map(k => m * m * m * a[k] + 3 * m * m * q * b[k] + 3 * m * q * q * c[k] + q * q * q * z[k]) as P2; };
  for (let it = 0; it < 30; it++) {
    let s11 = 1e-9, s12 = 0, s22 = 1e-9; const r1 = [0, 0], r2 = [0, 0];
    pts.forEach((p, i) => {
      const q = t[i], m = 1 - q, B = 3 * m * m * q, C = 3 * m * q * q;
      s11 += B * B; s12 += B * C; s22 += C * C;
      for (let k = 0; k < 2; k++) { const e = p[k] - m * m * m * a[k] - q * q * q * z[k]; r1[k] += B * e; r2[k] += C * e; }
    });
    const d = s11 * s22 - s12 * s12;
    if (!(d > 1e-12)) break;
    b = [0, 1].map(k => (r1[k] * s22 - r2[k] * s12) / d) as P2; c = [0, 1].map(k => (r2[k] * s11 - r1[k] * s12) / d) as P2;
    // move each point's parameter to the nearest place on the curve
    t = t.map((q, i) => {
      if (!i || i === t.length - 1) return q;
      const p = at(q), n = at(q + 1e-3), dx = (n[0] - p[0]) * 1e3, dy = (n[1] - p[1]) * 1e3;
      return Math.max(0, Math.min(1, q + ((pts[i][0] - p[0]) * dx + (pts[i][1] - p[1]) * dy) / (dx * dx + dy * dy || 1)));
    });
  }
  return [b, c];
}

// warp: the 12 points of After Effects' Bezier Warp per frame, clockwise from the top left vertex
export function refineOutline(frames: Gray[], refIdx: number, cyl: CylResult, smoothing = 6): OutlineResult {
  const N = frames.length, S = cyl.samples, rad = Math.max(3, smoothing * 3);
  const turn = smoothRows(S.map(s => [s.p[10]]), Math.max(3, smoothing * 2)).map(q => q[0]);
  const { sims, locked } = lockLabel(frames, refIdx, cyl, turn);
  const refP = S[refIdx].p, refW = (refP[2] - refP[0] + refP[4] - refP[6]) / 2;
  // the cylinder model's outline in steady space, calmed: the search starts there, and it fills in what is covered
  const model = NODES.map(n => {
    const uv = S.map((s, f) => toSteady(sims[f], ...nodeAt(s.p, n)));
    return smoothRows(uv, rad) as P2[];
  });
  // for covered parts, calmer still: there the model has little to hold on to and wanders
  const guess = model.map(m => smoothRows(m, rad * 3) as P2[]);
  const R = Math.max(6, 0.025 * refW), half = Math.ceil(R + 16);
  const profiles: (Float64Array | null)[][] = [], normals: P2[][] = [], tint: (Float64Array[] | null)[][] = [];
  for (let f = 0; f < N; f++) {
    const s = S[f];
    normals.push(NODES.map(n => nodeNormal(s.p, n)));
    tint.push([]);
    profiles.push(NODES.map((n, k) => {
      if (s.lost) return null;
      const th = n.side === "left" ? -0.8 : n.side === "right" ? 0.8 : Math.max(-0.95, Math.min(0.95, n.k)), v = n.side === "top" ? 0.08 : n.side === "bottom" ? 0.92 : n.k;
      if (!cylSees(s, th - s.p[10], v)) return null;
      const [x, y] = toImage(sims[f], ...model[k][f]), L = profile(frames[f], x, y, ...normals[f][k], half);
      if (L.some(q => Number.isNaN(q))) return null;
      if (frames[f].u) { const C = [1, 2].map(c => profile(frames[f], x, y, ...normals[f][k], half, c)); if (!C.some(c => c.some(q => Number.isNaN(q)))) tint[f][k] = C; }
      return L;
    }));
  }
  const raw = profiles.map(P => softnessOf(P, half, R));
  const soft = raw.map((_, f) => { const q = raw.slice(Math.max(0, f - 12), f + 13).filter(v => !Number.isNaN(v)); return q.length ? median(q) : 1.5; });
  const cand = profiles.map((P, f) => P.map((L, k) => {
    if (!L) return [];
    const s = Math.max(1.5, soft[f]), found = crossings(L, half, R, s);
    // where brightness shows no edge, a change of color may (a red label in front of an equally dark blue)
    const more = (tint[f][k] ?? []).flatMap(C => crossings(C, half, R, Math.max(2, s))).filter(c => !found.some(q => Math.abs(q.o - c.o) < 2 * s + 1)).sort((a, b) => b.w - a.w);
    for (const c of more) if (!found.some(q => Math.abs(q.o - c.o) < 2)) found.push({ o: c.o, w: c.w * 0.8 });
    return found;
  }));

  // Which of the edges is the label's? One that stays put in steady space: things behind the jar slide past.
  // Best path through time per node, with the votes of its neighbours on the same side.
  const bins = Math.round(R / 0.5) * 2 + 1, off = (b: number) => (b - (bins - 1) / 2) * 0.5;
  const path = NODES.map((n, k) => {
    const near = NODES.map((m, j) => ({ j, d: Math.abs(j - k), same: m.side === n.side })).filter(q => q.same && q.d <= 4);
    const votes = Array.from({ length: N }, (_, f) => {
      const v = new Float64Array(bins);
      for (const q of near) for (const c of cand[f][q.j]) {
        const o = c.o / Math.hypot(sims[f][2], sims[f][3]);
        for (let b = 0; b < bins; b++) { const e = (off(b) - o) / 0.7; if (Math.abs(e) < 3) v[b] += c.w * (1 - q.d / 6) * Math.exp(-e * e / 2); }
      }
      for (let b = 0; b < bins; b++) v[b] -= 0.03 * Math.abs(off(b));
      return v;
    });
    const back: Int16Array[] = [];
    let cost = votes[0].slice();
    for (let f = 1; f < N; f++) {
      const next = new Float64Array(bins), from = new Int16Array(bins);
      for (let b = 0; b < bins; b++) {
        let best = -Infinity, at = b;
        for (let a = Math.max(0, b - 3); a <= Math.min(bins - 1, b + 3); a++) { const q = cost[a] - 1.6 * Math.abs(a - b); if (q > best) { best = q; at = a; } }
        next[b] = best + votes[f][b]; from[b] = at;
      }
      cost = next; back.push(from);
    }
    const out = new Array<number>(N);
    let b = 0; for (let i = 1; i < bins; i++) if (cost[i] > cost[b]) b = i;
    for (let f = N - 1; f >= 0; f--) { out[f] = off(b); if (f) b = back[f - 1][b]; }
    return out;
  });

  // edge positions in steady space, calmed over time; how far they are from the model
  const hits = NODES.map((_, k) => {
    const P: { f: number; u: number; v: number }[] = [];
    const nearest = (f: number, to: number, reach: number): number | null => {
      const s = Math.hypot(sims[f][2], sims[f][3]);
      let best: number | null = null;
      for (const c of cand[f][k]) if (Math.abs(c.o / s - to) < reach && (best === null || Math.abs(c.o / s - to) < Math.abs(best / s - to))) best = c.o;
      return best;
    };
    // the path follows the side as a whole; near the corners a node may sit beside it: centre on the node's own hits,
    // or an edge right at the limit would come and go
    const first = path[k].map((to, f) => { const o = nearest(f, to, 3); return o === null ? NaN : o / Math.hypot(sims[f][2], sims[f][3]) - to; });
    for (let f = 0; f < N; f++) {
      const q = first.slice(Math.max(0, f - rad * 2), f + rad * 2 + 1).filter(v => !Number.isNaN(v));
      const best = nearest(f, path[k][f] + (q.length > 4 ? median(q) : 0), 1.8);
      if (best === null) continue;
      const m = toImage(sims[f], ...model[k][f]), n = normals[f][k];
      const [u, v] = toSteady(sims[f], m[0] + n[0] * best, m[1] + n[1] * best);
      P.push({ f, u, v });
    }
    return P;
  });
  const seen: Record<Side, number> = { top: 0, bottom: 0, left: 0, right: 0 };
  const edge: ({ p: P2; w: number })[][] = [];
  for (let f = 0; f < N; f++) {
    const row = NODES.map((_, k) => {
      const u = through(hits[k].map(p => ({ f: p.f, v: p.u })), f, rad), v = u === null ? null : through(hits[k].map(p => ({ f: p.f, v: p.v })), f, rad);
      return u === null || v === null ? null : [u, v] as P2;
    });
    // trust in a measured point: hits on both sides in time, fading out where the label gets covered
    const trust = NODES.map((_, k) => {
      if (!row[k]) return 0;
      let a = 0, b = 0, na = 0, nb = 0;
      for (const p of hits[k]) { const d = p.f - f; if (Math.abs(d) > rad) continue; const w = 1 - Math.abs(d) / (rad + 1); if (d <= 0) a += w; if (d >= 0) b += w; }
      for (let d = 0; d <= rad; d++) { const w = 1 - d / (rad + 1); if (f - d >= 0) na += w; if (f + d < N) nb += w; }
      return Math.max(0, Math.min(1, 1.6 * Math.min(a / na, b / nb) - 0.15));
    });
    // covered parts: the model's line, moved by what its measured neighbours say
    edge.push(NODES.map((n, k) => {
      const own = row[k], t = trust[k];
      if (t > 0.5) seen[n.side]++;
      if (own && t >= 1) return { p: own, w: 1 };
      let sw = 0, du = 0, dv = 0;
      NODES.forEach((m, j) => { const q = row[j]; if (m.side !== n.side || !q || !trust[j]) return; const w = trust[j] / (1 + (j - k) ** 2); sw += w; du += w * (q[0] - guess[j][f][0]); dv += w * (q[1] - guess[j][f][1]); });
      const g: P2 = sw ? [guess[k][f][0] + du / sw, guess[k][f][1] + dv / sw] : guess[k][f];
      return { p: own ? [g[0] + (own[0] - g[0]) * t, g[1] + (own[1] - g[1]) * t] as P2 : g, w: FILL + (1 - FILL) * t };
    }));
  }
  const measured = Object.fromEntries(SIDES.map(s => [s, seen[s] / N / NODES.filter(n => n.side === s).length])) as Record<Side, number>;

  // smooth curves: sides as gentle parabolas x(v), top and bottom as arcs v(x) with a little freedom
  const H = (refP[5] + refP[7] - refP[1] - refP[3]) / 4, sideBase = (v: number) => { const t = v / H; return [1, t, t * t]; };
  // the model's own line plus a correction; its lean and bend need many measured points, a few cannot tilt the side
  const sideRows = (side: Side) => smoothRows(edge.map((row, f) => {
    const own = NODES.map((n, k) => k).filter(k => NODES[k].side === side);
    const base = curve(own.map(k => ({ x: guess[k][f][1], y: guess[k][f][0], w: 1 })), sideBase, [1e-9, 1e-6, 0.1]);
    const d = curve(own.map(k => ({ x: row[k].p[1], y: row[k].p[0] - value(base, sideBase(row[k].p[1])), w: row[k].w })), sideBase, [1e-9, 0.5, 3]);
    return base.map((v, i) => v + d[i]);
  }), rad >> 1);
  const left = sideRows("left"), right = sideRows("right"), arcX = (x: number) => Math.sqrt(Math.max(0, 1 - x * x));
  const xAt = (f: number, x: number, v: number) => { const l = value(left[f], sideBase(v)), r = value(right[f], sideBase(v)); return l + ((r - l) * (x + 1)) / 2; };
  const arcBase = (x: number) => { const q = arcX(x); return [1, x, q, x * q, x * x]; };
  const arcRows = (side: Side) => smoothRows(edge.map((row, f) => curve(
    row.filter((_, k) => NODES[k].side === side).map(e => {
      const l = value(left[f], sideBase(e.p[1])), r = value(right[f], sideBase(e.p[1]));
      return { x: (2 * (e.p[0] - l)) / (r - l) - 1, y: e.p[1], w: e.w };
    }).filter(p => Math.abs(p.x) < 0.98), arcBase, [1e-9, 1e-4, 1e-4, 0.05, 0.1])), rad >> 1);
  const top = arcRows("top"), bottom = arcRows("bottom");

  const warp = sims.map((s, f) => {
    const line = (c: number[]) => Array.from({ length: 41 }, (_, i) => { const x = -Math.cos((Math.PI * i) / 40), v = value(c, arcBase(x)); return [xAt(f, x, v), v] as P2; });
    const T = line(top[f]), B = line(bottom[f]);
    const down = (x: number, a: P2, b: P2) => bezierThrough(Array.from({ length: 9 }, (_, i) => { const v = a[1] + ((b[1] - a[1]) * i) / 8; return [xAt(f, x, v), v] as P2; }));
    const [t1, t2] = bezierThrough(T, true), [b1, b2] = bezierThrough(B, true), z = T.length - 1, r = down(1, T[z], B[z]), l = down(-1, T[0], B[0]);
    return [T[0], t1, t2, T[z], r[0], r[1], B[z], b2, b1, B[0], l[1], l[0]].map(p => toImage(s, ...p));
  });
  return { warp, locked: locked / N, measured, softness: soft };
}

// Push the outline out by `by` pixels, to cover the old label's edge
export function growOutline(warp: P2[][], by: number | number[]): P2[][] {
  const sx = [-1, 0, 0, 1, 1, 1, 1, 0, 0, -1, -1, -1], sy = [-1, -1, -1, -1, 0, 0, 1, 1, 1, 1, 0, 0];
  return warp.map((b, f) => {
    const g = typeof by === "number" ? by : by[f], a = Math.atan2(b[3][1] - b[0][1] + b[6][1] - b[9][1], b[3][0] - b[0][0] + b[6][0] - b[9][0]), c = Math.cos(a) * g, d = Math.sin(a) * g;
    return b.map((p, i) => [p[0] + sx[i] * c - sy[i] * d, p[1] + sx[i] * d + sy[i] * c] as P2);
  });
}

// ---- where a point of the flat image lands: Bezier Warp fills the outline like a Coons patch ----
export function warpPoint(b: P2[], u: number, v: number): P2 {
  const bz = (p: P2[], t: number, k: number) => { const m = 1 - t; return m * m * m * p[0][k] + 3 * m * m * t * p[1][k] + 3 * m * t * t * p[2][k] + t * t * t * p[3][k]; };
  const T = [b[0], b[1], b[2], b[3]], B = [b[9], b[8], b[7], b[6]], L = [b[0], b[11], b[10], b[9]], R = [b[3], b[4], b[5], b[6]];
  return [0, 1].map(k => (1 - v) * bz(T, u, k) + v * bz(B, u, k) + (1 - u) * bz(L, v, k) + u * bz(R, v, k)
    - ((1 - u) * (1 - v) * b[0][k] + u * (1 - v) * b[3][k] + (1 - u) * v * b[9][k] + u * v * b[6][k])) as P2;
}

// Horizontal place (0-1 of the flat comp) for the image on every frame. `turns` is the cylinder's turn in radians,
// front a point on the line that is the jar's front at the reference frame (none: the middle of the outline).
// half: [left, right] ends, relative to the image's place, of what has to look centred on that line.
export function placeOnFront(warp: P2[][], turns: number[], refIdx: number, front?: P2, ends: [number, number] = [0, 0]): { u: number[]; angle: number } {
  let v = 0.5, th = 0;
  if (front) {
    let u = 0.5; const b = warp[refIdx];
    for (let i = 0; i < 40; i++) {
      const h = 1e-4, c = warpPoint(b, u, v), a = warpPoint(b, u + h, v), d = warpPoint(b, u, v + h);
      const A = (a[0] - c[0]) / h, B = (d[0] - c[0]) / h, C = (a[1] - c[1]) / h, D = (d[1] - c[1]) / h, x = front[0] - c[0], y = front[1] - c[1], k = A * D - B * C;
      if (!k) break;
      u = Math.max(0, Math.min(1, u + (D * x - B * y) / k)); v = Math.max(0.05, Math.min(0.95, v + (A * y - C * x) / k));
    }
    const l = warpPoint(b, 0, v)[0], r = warpPoint(b, 1, v)[0];
    th = Math.asin(Math.max(-0.95, Math.min(0.95, (2 * (front[0] - l)) / (r - l) - 1)));
  }
  const u = warp.map((b, f) => {
    const l = warpPoint(b, 0, v)[0], r = warpPoint(b, 1, v)[0], x = l + ((r - l) * (Math.sin(Math.max(-1.4, Math.min(1.4, th + turns[f] - turns[refIdx]))) + 1)) / 2;
    let a = 0, c = 1;
    for (let i = 0; i < 40; i++) {
      const m = (a + c) / 2;
      if ((warpPoint(b, m + ends[0], v)[0] + warpPoint(b, m + ends[1], v)[0]) / 2 < x) a = m; else c = m;
    }
    return (a + c) / 2;
  });
  return { u, angle: th };
}

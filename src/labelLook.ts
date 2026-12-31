// The light and the softness of the old label, so that a new one can be put under the same light and focus.
// Light: the old label's paper (its brightest neutral areas) seen as a smooth surface over the visible half of the jar.
// Softness: the width of the print's edges, as the sigma of a Gaussian blur in video pixels.
import { spawn } from "child_process";
import { findFfmpeg } from "./straightAlpha";
import { CylSample, solve, median, calmMasks, maskAt } from "./cylinder";
import { P2, warpPoint } from "./labelOutline";

type RGB = [number, number, number];
export const LIGHT_W = 96, LIGHT_H = 24;

export interface LabelLook {
  sigma: number[];                 // per frame, video pixels
  sigmaShare: number;              // share of the frames where edges could be measured
  black: RGB;                      // 0-1, what black print looks like (0 when the label has none)
  light: (f: number) => Float32Array; // LIGHT_W x LIGHT_H x RGB, 0-1: what white paper looks like in this frame
  sheen?: (f: number) => Float32Array; // LIGHT_W x LIGHT_H x RGB, 0-1: what black print looks like where a reflection lies over the label; missing when it is even
  sheenRange: [number, number];    // least and most of it, as a share of white paper
  paper: "white" | "colored" | "none"; // none: no usable paper, light is not usable
  lightFrom: "paper" | "white print" | "paperColor" | "guess"; // what the strength and color of the light were taken from
  columns: number;                 // share of the label's width where paper was seen
}

const NU = 96, NV = 32;
const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const pct = (a: number[], q: number) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))] : NaN);

// Sigma of the blur of one step in the profile L (half pixel steps, centred on the steepest point)
function stepSigma(L: Float64Array): { s: number; rise: number; p: number } | null {
  const c = (L.length - 1) / 2, d = (i: number) => L[i + 1] - L[i - 1]; // over one pixel
  const p = d(c), sg = Math.sign(p);
  if (!p) return null;
  let a = c, b = c;
  while (a > 1 && d(a - 1) * sg > 0.08 * Math.abs(p)) a--;
  while (b < L.length - 2 && d(b + 1) * sg > 0.08 * Math.abs(p)) b++;
  if (a <= 1 || b >= L.length - 2) return null;
  const rise = Math.abs(L[b] - L[a]) / 0.97, s = rise / (Math.abs(p) * Math.sqrt(2 * Math.PI));
  const q = Math.sqrt(Math.max(0, s * s - 0.25)); // the difference over a pixel and the interpolation blur too
  return { s: q * (1 + 0.015 * q), rise, p: Math.abs(p) }; // wide steps run into the next piece of print (measured on known blurs)
}

// light on a cylinder follows the angle, so the square root (its cosine) is in here
const basis = (t: number, v: number) => { const c = Math.sqrt(Math.max(0, 1 - t * t)); return [1, t, t * t, t ** 3, t ** 4, c, c * t, v, v * t, v * t * t, v * v]; };
const drift = (t: number, v: number) => [1, t, t * t, v];

function fit(rows: number[][], y: number[], w: number[], ridge: number): number[] {
  const n = rows[0].length, A = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (_, j) => (i === j ? ridge : 0))), b = Array(n).fill(0);
  rows.forEach((r, k) => { for (let i = 0; i < n; i++) { const q = w[k] * r[i]; b[i] += q * y[k]; for (let j = 0; j < n; j++) A[i][j] += q * r[j]; } });
  return solve(A, b) ?? Array(n).fill(0);
}
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

// warp: outline per frame in file pixels. frameNums: the file's frame for each entry (ascending).
export async function measureLook(file: string, frameNums: number[], size: { width: number; height: number }, warp: P2[][], samples: CylSample[], paperColor?: number[]): Promise<LabelLook> {
  const ff = findFfmpeg();
  if (!ff) throw new Error("ffmpeg was not found.");
  const N = warp.length, all = warp.flat(), M = 16;
  const x0 = clamp(Math.floor(Math.min(...all.map(p => p[0]))) - M, 0, size.width - 32) & ~1, y0 = clamp(Math.floor(Math.min(...all.map(p => p[1]))) - M, 0, size.height - 32) & ~1;
  const W = (clamp(Math.ceil(Math.max(...all.map(p => p[0]))) + M, x0 + 32, size.width) - x0) & ~1, H = (clamp(Math.ceil(Math.max(...all.map(p => p[1]))) + M, y0 + 32, size.height) - y0) & ~1;
  const masks = calmMasks(samples, 6);
  const colors: Uint8Array[] = Array(N), sig: number[] = Array(N).fill(NaN);
  const seen = (f: number, u: number, v: number) => { const m = masks[f]; return !m || maskAt(m, Math.asin(clamp(2 * u - 1, -1, 1)), v) > 0.7; };

  const one = (f: number, px: Buffer) => {
    const Y = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) Y[i] = 0.2126 * px[i * 3] + 0.7152 * px[i * 3 + 1] + 0.0722 * px[i * 3 + 2];
    const at = (x: number, y: number) => {
      x = clamp(x - x0 - 0.5, 0, W - 1.001); y = clamp(y - y0 - 0.5, 0, H - 1.001);
      const i = x | 0, j = y | 0, a = x - i, b = y - j, o = j * W + i;
      return (Y[o] * (1 - a) + Y[o + 1] * a) * (1 - b) + (Y[o + W] * (1 - a) + Y[o + W + 1] * a) * b;
    };
    const C = new Uint8Array(NU * NV * 4), edges: { x: number; y: number; gx: number; gy: number; g: number }[] = [];
    for (let j = 0; j < NV; j++) for (let i = 0; i < NU; i++) {
      const u = (i + 0.5) / NU, v = (j + 0.5) / NV;
      if (!seen(f, u, v)) continue;
      const [x, y] = warpPoint(warp[f], u, v), X = Math.floor(x - x0), Q = Math.floor(y - y0);
      if (X < 2 || Q < 2 || X > W - 3 || Q > H - 3) continue;
      const o = (j * NU + i) * 4;
      for (let k = 0; k < 3; k++) { let s = 0; for (let b = -1; b <= 1; b++) for (let a = -1; a <= 1; a++) s += px[((Q + b) * W + X + a) * 3 + k]; C[o + k] = s / 9; }
      C[o + 3] = 1;
      if (u < 0.12 || u > 0.88 || v < 0.12 || v > 0.88) continue;
      // the steepest pixel near this node
      let g = 0, bx = 0, by = 0, gx = 0, gy = 0;
      for (let b = -2; b <= 2; b++) for (let a = -2; a <= 2; a++) {
        const q = (Q + b) * W + X + a; if (q < W || q >= W * (H - 1)) continue;
        const dx = Y[q + 1] - Y[q - 1], dy = Y[q + W] - Y[q - W], m = Math.hypot(dx, dy);
        if (m > g) { g = m; bx = X + a; by = Q + b; gx = dx; gy = dy; }
      }
      if (g > 6) edges.push({ x: bx + x0 + 0.5, y: by + y0 + 0.5, gx: gx / g, gy: gy / g, g });
    }
    colors[f] = C;
    const cand = edges.map(e => {
      const L = new Float64Array(49);
      // average along the edge to calm noise
      for (let i = 0; i < 49; i++) for (let t = -1; t <= 1; t++) L[i] += at(e.x + ((i - 24) / 2) * e.gx - t * e.gy, e.y + ((i - 24) / 2) * e.gy + t * e.gx) / 3;
      return stepSigma(L);
    }).filter((q): q is { s: number; rise: number; p: number } => !!q);
    const top = pct(cand.map(q => q.rise), 0.9), good = cand.filter(q => q.rise > 0.45 * top && q.rise > 25);
    // soft shapes inside the print (a photo, a gradient) say nothing about focus: the steepest third does
    if (good.length >= 12) sig[f] = median(good.sort((a, b) => b.p - a.p).slice(0, Math.max(8, Math.round(good.length * 0.3))).map(q => q.s));
  };

  await new Promise<void>((resolve, reject) => {
    const first = frameNums[0], last = frameNums[N - 1], bytes = W * H * 3;
    const p = spawn(ff.ffmpeg, ["-v", "error", "-i", file, "-vf", `select='between(n\\,${first}\\,${last})',crop=${W}:${H}:${x0}:${y0}:exact=1,format=rgb24`, "-fps_mode", "passthrough", "-f", "rawvideo", "-"]);
    let err = "", parts: Buffer[] = [], have = 0, n = first, f = 0, prev: Buffer | null = null;
    p.stderr.on("data", c => { err += c; });
    p.stdout.on("data", (c: Buffer) => {
      parts.push(c); have += c.length;
      if (have < bytes) return;
      let buf = Buffer.concat(parts);
      try {
        while (buf.length >= bytes) {
          prev = buf.subarray(0, bytes); buf = buf.subarray(bytes);
          while (f < N && frameNums[f] <= n) one(f++, prev);
          n++;
        }
      } catch (e) { p.kill(); reject(e); return; }
      parts = [buf]; have = buf.length;
    });
    p.on("error", reject);
    p.on("close", () => {
      if (!prev) { reject(new Error(`ffmpeg failed: ${err.trim().slice(0, 300)}`)); return; }
      while (f < N) one(f++, prev);
      resolve();
    });
  });

  // ---- softness: calm over time ----
  const known = sig.filter(s => !Number.isNaN(s)).length;
  const mid = sig.map((_, f) => { for (let r = 9; r < 2 * N + 18; r *= 2) { const q = sig.slice(Math.max(0, f - r), f + r + 1).filter(s => !Number.isNaN(s)); if (q.length >= Math.min(5, known)) return q.length ? median(q) : 0; } return 0; });
  const calm = (a: number[], r: number) => a.map((_, f) => { let s = 0, w = 0; for (let g = Math.max(0, f - r); g <= Math.min(N - 1, f + r); g++) { const k = r + 1 - Math.abs(g - f); s += k * a[g]; w += k; } return s / w; });
  const sigma = calm(mid, 9);

  // ---- light ----
  const luma = (C: Uint8Array, o: number) => 0.2126 * C[o] + 0.7152 * C[o + 1] + 0.0722 * C[o + 2];
  const step = Math.max(1, Math.round(N / 150));
  // print and paper mix near the outline: stay clear of it
  const inside = (f: number, i: number, j: number) => {
    const b = warp[f], w = Math.hypot(b[3][0] - b[0][0], b[3][1] - b[0][1]), h = Math.hypot(b[9][0] - b[0][0], b[9][1] - b[0][1]), r = 2.2 * sigma[f] + 1.5;
    const u = (i + 0.5) / NU, v = (j + 0.5) / NV;
    return Math.min(u, 1 - u) * w > r && Math.min(v, 1 - v) * h > r;
  };
  const S: { f: number; t: number; v: number; c: RGB; y: number; i: number }[] = [];
  for (let f = 0; f < N; f += step) for (let j = 0; j < NV; j++) for (let i = 0; i < NU; i++) {
    const o = (j * NU + i) * 4, C = colors[f];
    if (C[o + 3] && inside(f, i, j)) S.push({ f, t: (2 * (i + 0.5)) / NU - 1, v: (j + 0.5) / NV, c: [C[o], C[o + 1], C[o + 2]], y: luma(C, o), i });
  }
  const none: LabelLook = { sigma, sigmaShare: known / N, black: [0, 0, 0], sheenRange: [0, 0], light: () => new Float32Array(LIGHT_W * LIGHT_H * 3).fill(1), paper: "none", lightFrom: "guess", columns: 0 };
  if (S.length < 300) return none;
  const y97 = pct(S.map(s => s.y), 0.97), bright = S.filter(s => s.y > 0.75 * y97);
  const tone = [0, 1, 2].map(k => median(bright.map(s => s.c[k] / s.y)));
  const paper = S.filter(s => s.y > 0.35 * y97 && s.c.every((c, k) => Math.abs(c / s.y - tone[k]) < 0.14));
  const cols = new Set(paper.map(s => s.i)), columns = cols.size / NU;
  if (paper.length < 200 || columns < 0.35) return { ...none, columns };
  const tl = paper.reduce((a, s) => Math.min(a, s.t), 1), tr = paper.reduce((a, s) => Math.max(a, s.t), -1);

  // upper envelope of the paper's brightness over the whole clip: print pulls down, so what is below loses its weight sooner
  const rows = paper.map(s => basis(s.t, s.v)), ys = paper.map(s => s.y);
  // start from the bright end of each cell, otherwise the fit can settle on the print
  const cells = new Map<number, { t: number; v: number; y: number }[]>();
  for (const s of paper) { const k = Math.floor(((s.t + 1) / 2) * 24) * 4 + Math.floor(s.v * 4), q = cells.get(k); if (q) q.push(s); else cells.set(k, [s]); }
  const tops = [...cells.values()].filter(q => q.length > 12).map(q => ({ t: median(q.map(s => s.t)), v: median(q.map(s => s.v)), y: pct(q.map(s => s.y), 0.88) }));
  let w: number[] = paper.map(() => 1), co = fit(rows, ys, w, 0.01);
  if (tops.length > 20) {
    const R = tops.map(s => basis(s.t, s.v)); let q = tops.map(() => 1);
    for (let n = 0; n < 12; n++) { co = fit(R, tops.map(s => s.y), q, 0.003); q = tops.map((s, i) => { const e = s.y - dot(R[i], co); return e > 0 ? 1 : 1 / (1 + (e / (0.04 * y97)) ** 2); }); }
  }
  const tolUp = 0.05 * y97, tolDown = 0.022 * y97;
  for (let n = 0; n < 10; n++) { w = rows.map((r, k) => { const e = ys[k] - dot(r, co); return 1 / (1 + (e / (e > 0 ? tolUp : tolDown)) ** 2); }); co = fit(rows, ys, w, 0.01); }
  const base = [0, 1, 2].map(k => fit(rows, paper.map(s => s.c[k]), w, 0.01));

  // how the light changes over time: a gentle factor per stretch of the clip
  const every = 12, K = Math.max(1, Math.ceil((N - 1) / every)) + 1;
  const rel = paper.map((s, k) => s.y / Math.max(1, dot(rows[k], co)));
  const byFrame = new Map<number, number[]>(); paper.forEach((s, k) => { const q = byFrame.get(s.f); if (q) q.push(k); else byFrame.set(s.f, [k]); });
  let keys = Array.from({ length: K }, (_, i) => {
    const c = Math.min(N - 1, i * every), ks: number[] = [];
    for (const [f, q] of byFrame) if (Math.abs(f - c) <= every) ks.push(...q);
    if (ks.length < 60) return null;
    const R = ks.map(k => drift(paper[k].t, paper[k].v)); let q = [0, 0, 0, 0], ww = ks.map(k => w[k]);
    for (let n = 0; n < 6; n++) {
      q = fit(R, ks.map(k => rel[k] - 1), ww, 0.02 * ks.length);
      ww = ks.map((k, a) => { const e = rel[k] - 1 - dot(R[a], q); return 1 / (1 + (e / (e > 0 ? 0.05 : 0.022)) ** 2); });
    }
    return q;
  });
  const have = keys.map((q, i) => (q ? i : -1)).filter(i => i >= 0);
  const filled = keys.map((q, i) => q ?? (have.length ? keys[have.reduce((a, b) => (Math.abs(b - i) < Math.abs(a - i) ? b : a))]! : [0, 0, 0, 0]));
  const soft = filled.map((_, i) => [0, 1, 2, 3].map(c => { let s = 0, n = 0; for (let j = Math.max(0, i - 2); j <= Math.min(K - 1, i + 2); j++) { const k = 3 - Math.abs(i - j); s += k * filled[j][c]; n += k; } return s / n; }));

  // paper that is not white: keep how the light falls, take its level from the brightest print and leave the color out
  const lit = (s: { t: number; v: number }) => Math.max(1, dot(basis(s.t, s.v), co));
  const peak = pct(S.filter((_, i) => i % 3 === 0).map(s => Math.max(...s.c) / lit(s)), 0.985), own = Math.max(...tone);
  const colored = own < 0.62 * peak || (Math.max(...tone) - Math.min(...tone)) / Math.max(...tone) > 0.45;
  let gain = [1, 1, 1], lightFrom: LabelLook["lightFrom"] = "paper";
  if (colored) {
    gain = [0, 1, 2].map(() => Math.max(1, peak)); lightFrom = "guess";
    const gray = (c: number[]) => Math.min(...c) / Math.max(...c);
    // white print on it (lettering, a logo) shows the light itself
    const white = S.map(s => ({ i: s.i, c: s.c.map(c => c / lit(s)) })).filter(s => Math.max(...s.c) > 0.75 * peak && gray(s.c) > Math.max(0.45, gray(tone) + 0.2));
    if (paperColor) {
      const mean = [0, 1, 2].map(k => median(paper.map(s => s.c[k] / lit(s)))), sure = [0, 1, 2].filter(k => paperColor[k] > 0.25);
      const g = mean.map((m, k) => m / Math.max(0.02, paperColor[k])), rest = sure.length ? sure.reduce((a, k) => a + g[k], 0) / sure.length : 0;
      // (then: a warm or a cool light goes evenly from red over green to blue)
      const line = [g[1] ** 2 / g[2], Math.sqrt(g[0] * g[2]), g[1] ** 2 / g[0]];
      if (rest) { gain = g.map((v, k) => (sure.includes(k) ? v : sure.length === 2 ? clamp(line[k], 0.4 * rest, 1.8 * rest) : rest)); lightFrom = "paperColor"; } // a channel the paper hardly reflects says nothing
    } else if (white.length > Math.max(60, 0.003 * S.length) && new Set(white.map(s => s.i)).size >= 6) {
      const top = pct(white.map(s => Math.max(...s.c)), 0.6), q = white.filter(s => Math.max(...s.c) >= top);
      gain = [0, 1, 2].map(k => median(q.map(s => s.c[k]))); lightFrom = "white print";
    }
  }
  const light = (f: number) => {
    const o = new Float32Array(LIGHT_W * LIGHT_H * 3), p = Math.min(K - 1, f / every), i = Math.min(K - 1, Math.floor(p)), j = Math.min(K - 1, i + 1), a = p - i;
    const d = soft[i].map((v, c) => v * (1 - a) + soft[j][c] * a);
    for (let y = 0; y < LIGHT_H; y++) for (let x = 0; x < LIGHT_W; x++) {
      const t = clamp((2 * (x + 0.5)) / LIGHT_W - 1, tl, tr), v = clamp((y + 0.5) / LIGHT_H, 0.06, 0.94), b = basis(t, v), m = 1 + clamp(dot(drift(t, v), d), -0.5, 0.5), g = dot(b, co);
      for (let k = 0; k < 3; k++) o[(y * LIGHT_W + x) * 3 + k] = clamp(((colored ? g : dot(b, base[k])) * gain[k] * m) / 255, 0.02, 1);
    }
    return o;
  };

  // black print is never quite black on camera; only trust something dark and close to neutral, in the sharper frames
  const calmest = pct(sigma, 0.3), dark = S.filter(s => sigma[s.f] <= calmest + 0.15).sort((a, b) => Math.max(...a.c) - Math.max(...b.c)).slice(0, Math.max(20, Math.round(S.length * 0.002)));
  let black = [0, 1, 2].map(k => median(dark.map(s => s.c[k])) / 255) as RGB;
  if (Math.max(...black) - Math.min(...black) > 0.06) black = black.map(() => Math.min(...black)) as RGB;
  if (Math.max(...black) > 0.3 * (y97 / 255)) black = [0, 0, 0];

  // ---- reflections: a veil V over the print, 1 - seen = (1 - ink)(1 - V) ----
  // The proportions of 1 - seen between red, green and blue belong to the ink alone, its size to the ink and the veil:
  // where the same ink looks paler, there is more veil.
  type Ink = { t: number; v: number; p: number; y: number; k: number };
  const ink: Ink[] = [], kinds = new Map<string, number[]>(), S1 = Math.max(1, Math.round(N / 60));
  for (let f = 0; f < N; f += S1) {
    const L = light(f), C = colors[f], b = warp[f], Q: (number[] | null)[] = Array(NU * NV).fill(null);
    const w = Math.hypot(b[3][0] - b[0][0], b[3][1] - b[0][1]), h = Math.hypot(b[9][0] - b[0][0], b[9][1] - b[0][1]);
    for (let j = 0; j < NV; j++) for (let i = 0; i < NU; i++) {
      const o = j * NU + i; if (!C[o * 4 + 3] || !inside(f, i, j)) continue;
      const l = (Math.floor(((j + 0.5) / NV) * LIGHT_H) * LIGHT_W + Math.floor(((i + 0.5) / NU) * LIGHT_W)) * 3;
      Q[o] = [0, 1, 2].map(k => 1 - C[o * 4 + k] / 255 / L[l + k]);
    }
    const ri = Math.max(1, Math.ceil((1.8 * sigma[f] * NU) / w)), rj = Math.max(1, Math.ceil((1.8 * sigma[f] * NV) / h));
    for (let j = rj; j < NV - rj; j++) for (let i = ri; i < NU - ri; i++) {
      const a = Q[j * NU + i]; if (!a) continue;
      const m = Math.max(...a); if (m < 0.4 || m > 0.99) continue;
      // only the middle of an even patch: edges mix two inks
      if ([[ri, 0], [-ri, 0], [0, rj], [0, -rj]].some(([x, y]) => { const z = Q[(j + y) * NU + i + x]; return !z || z.some((q, k) => Math.abs(q - a[k]) > 0.08); })) continue;
      const lo = Math.min(...a) / m, t = (2 * (i + 0.5)) / NU - 1, v = (j + 0.5) / NV, p = N > 1 ? f / (N - 1) : 0;
      if (lo > 0.8) continue; // gray and black cannot be told apart
      const key = a.map(q => Math.round((q / m) * 8)).join(), q = kinds.get(key) ?? kinds.set(key, []).get(key)!;
      q.push(ink.length); ink.push({ t, v, p, y: Math.log(m), k: 0 });
    }
  }
  // an ink counts when it is seen over a good part of the label's width
  const wide = [...kinds.values()].filter(q => q.length >= 40 && pct(q.map(i => ink[i].t), 0.95) - pct(q.map(i => ink[i].t), 0.05) > 0.25);
  const use = wide.flatMap((q, k) => q.map(i => ({ ...ink[i], k })));
  const KN = 13; // a chain of knots over the width, held together by a penalty on bends
  const veil = (t: number, v: number, p: number) => { const o = Array(KN + 4).fill(0), x = clamp(((t + 1) / 2) * (KN - 1), 0, KN - 1.001), i = x | 0; o[i] = 1 - x + i; o[i + 1] = x - i; o[KN] = v - 0.5; o[KN + 1] = p; o[KN + 2] = p * t; o[KN + 3] = p * t * t; return o; };
  const bends = Array.from({ length: KN - 2 }, (_, i) => { const o = Array(KN + 4).fill(0); o[i] = 1; o[i + 1] = -2; o[i + 2] = 1; return o; });
  let sheen: LabelLook["sheen"], sheenRange: [number, number] = [0, 0];
  const V0 = median(black.map((b, k) => { const l = light(0); let s = 0; for (let i = k; i < l.length; i += 3) s += l[i]; return b / (s / (LIGHT_W * LIGHT_H)); }));
  if (use.length >= 300) {
    const R = use.map(s => veil(s.t, s.v, s.p)), off = wide.map((_, k) => median(use.filter(s => s.k === k).map(s => s.y)));
    let q: number[] = Array(KN + 4).fill(0), ww = use.map(() => 1);
    const by = wide.map((_, k) => use.map((s, i) => (s.k === k ? i : -1)).filter(i => i >= 0));
    for (let n = 0; n < 40; n++) {
      q = fit([...R, ...bends], [...use.map(s => s.y - off[s.k]), ...bends.map(() => 0)], [...ww, ...bends.map(() => 0.03 * use.length)], 0.0005 * use.length);
      by.forEach((is, k) => { let s = 0, w = 0; for (const i of is) { s += ww[i] * (use[i].y - dot(R[i], q)); w += ww[i]; } if (w) off[k] = s / w; });
      ww = use.map((s, i) => 1 / (1 + ((s.y - off[s.k] - dot(R[i], q)) / 0.05) ** 2));
    }
    // nothing is known beyond the outermost print: hold the last value there
    const ts = use.map(s => s.t), vs = use.map(s => s.v), a = pct(ts, 0.01), b = pct(ts, 0.99), c = pct(vs, 0.02), d = pct(vs, 0.98);
    const W = (t: number, v: number, p: number) => dot(veil(clamp(t, a, b), clamp(v, c, d), p), q);
    // how much veil there is where the black print was measured; without black the clearest place counts as none
    const grid: number[] = []; for (const p of [0, 0.5, 1]) for (let i = 0; i <= 20; i++) for (const v of [0.1, 0.5, 0.9]) grid.push(W(i / 10 - 1, v, p));
    const zero = V0 > 0 ? median(dark.map(z => W(z.t, z.v, N > 1 ? z.f / (N - 1) : 0))) : pct(grid, 0.98);
    const V = (t: number, v: number, p: number) => clamp(1 - (1 - V0) * Math.exp(W(t, v, p) - zero), 0, 0.8);
    const all = grid.map(g => clamp(1 - (1 - V0) * Math.exp(g - zero), 0, 0.8));
    sheenRange = [Math.min(...all), Math.max(...all)];
    // small differences are more likely something else (a bit of what stands in front): then the even level will do
    const seenW = R.map(b => dot(b, q));
    if (pct(seenW, 0.95) - pct(seenW, 0.05) < 0.1) sheenRange = [V0, V0];
    else sheen = f => {
      const l = light(f), p = N > 1 ? f / (N - 1) : 0, o = new Float32Array(l.length);
      for (let y = 0; y < LIGHT_H; y++) for (let x = 0; x < LIGHT_W; x++) {
        const e = V((2 * (x + 0.5)) / LIGHT_W - 1, (y + 0.5) / LIGHT_H, p) - V0;
        for (let k = 0; k < 3; k++) { const i = (y * LIGHT_W + x) * 3 + k; o[i] = clamp(black[k] + e * l[i], 0, 0.95 * l[i]); }
      }
      return o;
    };
  }
  return { sigma, sigmaShare: known / N, black, light, sheen, sheenRange, paper: colored ? "colored" : "white", lightFrom, columns };
}

// Setting of After Effects' Gaussian Blur that brings something with softness `own` to softness `sigma`.
// Measured in After Effects: blurriness 2, 4, 8 = sigma 0.55, 1.12, 2.20.
export const blurriness = (sigma: number, own = 0.7): number => 3.62 * Math.sqrt(Math.max(0, sigma * sigma - own * own));

// White has to come out as the light after Multiply (m) and Screen (black level b): 1 - (1 - m)(1 - b) = light
export function multiplyLayer(light: Float32Array, black: ArrayLike<number>): Float32Array {
  return light.map((v, i) => clamp(1 - (1 - v) / (1 - black[i % black.length]), 0, 1));
}

// The Multiply layer as a small ProRes file, one frame per comp frame
// (part "light"), or the reflections over it for Screen (part "sheen")
export async function writeLight(look: LabelLook, count: number, fps: number, out: string, part: "light" | "sheen" = "light"): Promise<void> {
  const ff = findFfmpeg();
  if (!ff) throw new Error("ffmpeg was not found.");
  const p = spawn(ff.ffmpeg, ["-v", "error", "-n", "-f", "rawvideo", "-pix_fmt", "rgb48le", "-s", `${LIGHT_W}x${LIGHT_H}`, "-r", String(fps), "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuv444p10le", "-qscale:v", "2",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", out]);
  let err = ""; p.stderr.on("data", c => { err += c; }); p.stdin.on("error", () => { /* reported by close */ });
  const done = new Promise<void>((res, rej) => { p.on("error", rej); p.on("close", c => (c === 0 ? res() : rej(new Error(`Writing the light file failed: ${err.trim().slice(0, 300)}`)))); });
  for (let f = 0; f < count; f++) {
    const s = look.sheen?.(f), m = part === "sheen" ? s ?? new Float32Array(LIGHT_W * LIGHT_H * 3) : multiplyLayer(look.light(f), s ?? look.black), b = Buffer.alloc(m.length * 2);
    m.forEach((v, i) => b.writeUInt16LE(Math.round(v * 65535), i * 2));
    if (!p.stdin.write(b)) await Promise.race([new Promise(r => p.stdin.once("drain", r)), done]);
  }
  p.stdin.end();
  await done;
}

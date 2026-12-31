// The rim of the old label painted over with what is right outside it, so that nothing of it shines through the
// soft edge of the new one. A thin ring along the measured outline, with alpha, to lie between video and new label.
import { spawn } from "child_process";
import { findFfmpeg } from "./straightAlpha";
import { Gray, samplePlane } from "./tracker";

type XY = [number, number];
export interface PlateRequest {
  video: string; width: number; height: number; // file pixels
  frameNums: number[];                          // the file's frame for each entry (ascending)
  outline: XY[][];                              // per entry: closed outline, file pixels, clockwise on screen
  sigma: number[];                              // per entry: softness of the picture, file pixels
  shown?: number[][];                           // per entry, per outline point: 0 where something in front covers the rim
  fps: number; out: string;
}
export interface PlateResult { box: { x: number; y: number; w: number; h: number } }

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);

export async function writePlate(q: PlateRequest): Promise<PlateResult> {
  const ff = findFfmpeg(); if (!ff) throw new Error("ffmpeg was not found.");
  const N = q.outline.length, first = q.frameNums[0], last = q.frameNums[N - 1];
  // outside: where the old label has faded out; inside: far enough under the new label's soft edge
  const outer = q.sigma.map(s => 2.6 * s + 1.5), inner = q.sigma.map(s => 3 * s + 6), pad = Math.ceil(Math.max(...outer)) + 6;
  const all = q.outline.flat(), xs = all.map(p => p[0]), ys = all.map(p => p[1]), least = (a: number[]) => a.reduce((m, v) => Math.min(m, v), Infinity), most = (a: number[]) => a.reduce((m, v) => Math.max(m, v), -Infinity);
  const x0 = clamp(Math.floor(least(xs)) - pad, 0, q.width - 32) & ~1, y0 = clamp(Math.floor(least(ys)) - pad, 0, q.height - 32) & ~1;
  const W = (clamp(Math.ceil(most(xs)) + pad, x0 + 32, q.width) - x0) & ~1, H = (clamp(Math.ceil(most(ys)) + pad, y0 + 32, q.height) - y0) & ~1, n = W * H, bytes = n * 6;

  const near = new Float32Array(n), who = new Int32Array(n);
  const col = new Float32Array(n * 3), mid = new Float32Array(n * 3), has = new Uint8Array(n), got = new Float32Array(n), cover = new Float32Array(n);
  const paint = (f: number, src: Uint16Array): Buffer => {
    // one point per pixel along the outline, with the direction out of the label
    const P = q.outline[f], shown = q.shown?.[f], D: { x: number; y: number; nx: number; ny: number; a: number }[] = [];
    const area = P.reduce((a, p, i) => { const r = P[(i + 1) % P.length]; return a + p[0] * r[1] - r[0] * p[1]; }, 0), side = area > 0 ? 1 : -1;
    P.forEach((p, i) => {
      const r = P[(i + 1) % P.length], l = Math.hypot(r[0] - p[0], r[1] - p[1]); if (!(l > 1e-6)) return;
      const c = Math.max(1, Math.ceil(l)), nx = (side * (r[1] - p[1])) / l, ny = (-side * (r[0] - p[0])) / l;
      for (let k = 0; k < c; k++) D.push({ x: p[0] + ((r[0] - p[0]) * k) / c - x0, y: p[1] + ((r[1] - p[1]) * k) / c - y0, nx, ny, a: shown ? shown[i] + ((shown[(i + 1) % P.length] - shown[i]) * k) / c : 1 });
    });
    // directions turn gradually from one piece of the outline to the next
    const S = D.map((d, i) => { let a = 0, b = 0; for (let k = -4; k <= 4; k++) { const e = D[(i + k + D.length) % D.length]; a += e.nx; b += e.ny; } const l = Math.hypot(a, b) || 1; return { ...d, nx: a / l, ny: b / l }; });
    const out = outer[f] + 2, inn = inner[f], R = Math.ceil(Math.max(out, inn));
    near.fill(Infinity); has.fill(0); got.fill(0); mid.fill(0);
    S.forEach((d, i) => {
      const ax = Math.max(0, Math.floor(d.x - R)), bx = Math.min(W - 1, Math.ceil(d.x + R)), ay = Math.max(0, Math.floor(d.y - R)), by = Math.min(H - 1, Math.ceil(d.y + R));
      for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) { const e = (x + 0.5 - d.x) ** 2 + (y + 0.5 - d.y) ** 2, o = y * W + x; if (e < near[o]) { near[o] = e; who[o] = i; } }
    });
    const buf = Buffer.alloc(n * 8), O = new Uint16Array(buf.buffer, buf.byteOffset, n * 4);
    for (let y = 0; y < H; y++) { const cut: number[] = []; // where this row enters and leaves the label
     P.forEach((p, i) => { const r = P[(i + 1) % P.length], Y = y + 0.5 + y0; if ((p[1] > Y) !== (r[1] > Y)) cut.push(p[0] + ((r[0] - p[0]) * (Y - p[1])) / (r[1] - p[1]) - x0); });
     for (let x = 0; x < W; x++) {
      const o = y * W + x; if (near[o] === Infinity) continue;
      const d = S[who[o]], ex = x + 0.5 - d.x, ey = y + 0.5 - d.y;
      let inside = false; for (const c of cut) if (x + 0.5 < c) inside = !inside;
      const far = inside ? -Math.sqrt(near[o]) : Math.sqrt(near[o]); // > 0 outside
      if (far < -inn) continue;
      has[o] = 1;
      if (far > out) { for (let c = 0; c < 3; c++) col[o * 3 + c] = src[o * 3 + c]; continue; }
      has[o] = 2;
      // outside, straight away from the outline: around the corners the jar's own silhouette then stays a line
      const w = clamp((far - 0.5) / 1.5, 0, 1), l = Math.max(1e-3, Math.abs(far)), ux = d.nx + (ex / l - d.nx) * w, uy = d.ny + (ey / l - d.ny) * w;
      const px = d.x + ux * (outer[f] + 0.5), py = d.y + uy * (outer[f] + 0.5);
      // the clean color right outside, averaged a little along the edge
      let r = 0, g = 0, b = 0;
      for (let t = -2; t <= 2; t++) {
        const X = clamp(px - uy * t - 0.5, 0, W - 1.001), Y = clamp(py + ux * t - 0.5, 0, H - 1.001), i = X | 0, j = Y | 0, p = X - i, v = Y - j, z = (j * W + i) * 3, a = (1 - p) * (1 - v), c = p * (1 - v), e = (1 - p) * v, h = p * v, row = W * 3;
        r += a * src[z] + c * src[z + 3] + e * src[z + row] + h * src[z + row + 3];
        g += a * src[z + 1] + c * src[z + 4] + e * src[z + row + 1] + h * src[z + row + 4];
        b += a * src[z + 2] + c * src[z + 5] + e * src[z + row + 2] + h * src[z + row + 5];
      }
      col[o * 3] = r / 5; col[o * 3 + 1] = g / 5; col[o * 3 + 2] = b / 5; cover[o] = d.a * clamp((out - far) / 2, 0, 1);
     }
    }
    // where two sides meet at a corner the colors would change in one pixel: make that as soft as the picture is
    const sg = Math.max(0.6, q.sigma[f]), G = Math.ceil(2.5 * sg), kern = Array.from({ length: 2 * G + 1 }, (_, i) => Math.exp(-((i - G) ** 2) / (2 * sg * sg)));
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = y * W + x; if (near[o] === Infinity) continue;
      let w = 0, r = 0, g = 0, b = 0;
      for (let t = Math.max(-G, -x), e = Math.min(G, W - 1 - x); t <= e; t++) if (has[o + t]) { const k = kern[t + G], z = (o + t) * 3; w += k; r += k * col[z]; g += k * col[z + 1]; b += k * col[z + 2]; }
      got[o] = w; mid[o * 3] = r; mid[o * 3 + 1] = g; mid[o * 3 + 2] = b;
    }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const o = y * W + x; if (has[o] !== 2) continue;
      let w = 0, r = 0, g = 0, b = 0;
      for (let t = Math.max(-G, -y), e = Math.min(G, H - 1 - y); t <= e; t++) { const s = o + t * W, k = kern[t + G]; w += k * got[s]; r += k * mid[s * 3]; g += k * mid[s * 3 + 1]; b += k * mid[s * 3 + 2]; }
      O[o * 4] = r / w; O[o * 4 + 1] = g / w; O[o * 4 + 2] = b / w; O[o * 4 + 3] = Math.round(65535 * cover[o]);
    }
    return buf;
  };

  const enc = spawn(ff.ffmpeg, ["-v", "error", "-n", "-f", "rawvideo", "-pix_fmt", "rgba64le", "-s", `${W}x${H}`, "-r", String(q.fps), "-i", "-",
    "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16",
    "-color_primaries", "bt709", "-color_trc", "bt709", "-colorspace", "bt709", q.out]);
  let err = ""; enc.stderr.on("data", c => { err += c; }); enc.stdin.on("error", () => { /* reported by close */ });
  const done = new Promise<void>((res, rej) => { enc.on("error", rej); enc.on("close", c => (c === 0 ? res() : rej(new Error(`Writing the clean plate failed: ${err.trim().slice(0, 300)}`)))); });
  done.catch(() => undefined);
  const put = async (b: Buffer) => { if (!enc.stdin.write(b)) await Promise.race([new Promise(r => enc.stdin.once("drain", r)), done]); };
  const dec = spawn(ff.ffmpeg, ["-v", "error", "-i", q.video, "-vf", `select='between(n\\,${first}\\,${last})',crop=${W}:${H}:${x0}:${y0}:exact=1,format=rgb48le`, "-fps_mode", "passthrough", "-f", "rawvideo", "-"]);
  let bad = ""; dec.stderr.on("data", c => { bad += c; }); dec.on("error", e => { bad += e.message; });
  try {
    let rest = Buffer.alloc(0), at = first, f = 0, now: Uint16Array | null = null;
    for await (const c of dec.stdout) {
      rest = rest.length ? Buffer.concat([rest, c as Buffer]) : (c as Buffer);
      while (rest.length >= bytes) {
        now = new Uint16Array(new Uint8Array(rest.subarray(0, bytes)).buffer); rest = rest.subarray(bytes);
        while (f < N && q.frameNums[f] <= at) await put(paint(f++, now));
        at++;
      }
    }
    if (!now) throw new Error(`Reading the video failed: ${bad.trim().slice(0, 300)}`);
    while (f < N) await put(paint(f++, now)); // the layer is longer than the file
    enc.stdin.end();
    await done;
  } finally { if (dec.exitCode === null) dec.kill(); if (enc.exitCode === null) enc.kill(); }
  return { box: { x: x0, y: y0, w: W, h: H } };
}

// Where along the outline the old label's edge can really be seen (1), for every frame and outline point. Where
// something stands in front, the picture goes on across the outline: no clear step there, only that thing's own
// texture; and on a blurred label nothing can be sharp. Such places need no paint, and paint would smear what is in
// front. Outlines and sigma in pixels of `frames`.
export function rimShown(frames: Gray[], outline: XY[][], sigma: number[]): number[][] {
  const N = frames.length, n = outline[0].length, planes = frames[0].u ? 3 : 1, unit = frames[0].w / 1920;
  // per frame and point: difference across the outline and how uneven both sides are, over ~13 px along and 5 px away
  const step = new Float32Array(N * n * 3), rough = new Float32Array(N * n), fine = new Float32Array(N * n);
  const m = [0, 0, 0], q = [0, 0, 0];
  outline.forEach((P, f) => P.forEach((p, i) => {
    const a = P[(i + n - 1) % n], b = P[(i + 1) % n], l = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1, tx = (b[0] - a[0]) / l, ty = (b[1] - a[1]) / l;
    let o = (f * n + i) * 3;
    for (const side of [1, -1]) { // the outline runs clockwise: (ty, -tx) points out
      let c = 0; m.fill(0); q.fill(0);
      for (let t = -6; t <= 6; t += 2) for (let d = 0; d <= 4; d++) {
        const e = side * (1.5 * sigma[f] + (1 + d) * unit), x = p[0] + tx * t * unit + ty * e, y = p[1] + ty * t * unit - tx * e;
        if (Number.isNaN(samplePlane(frames[f], 0, x, y))) continue;
        for (let k = 0; k < planes; k++) { const v = samplePlane(frames[f], k, x, y); if (v === v) { m[k] += v; q[k] += v * v; } }
        const g = frames[f], h = samplePlane(g, 0, x, y) - (samplePlane(g, 0, x + 2, y) + samplePlane(g, 0, x - 2, y) + samplePlane(g, 0, x, y + 2) + samplePlane(g, 0, x, y - 2)) / 4;
        if (h === h) fine[f * n + i] += (h * h) / 70;
        c++;
      }
      if (!c) { step[o] = step[o + 1] = step[o + 2] = NaN; break; }
      for (let k = 0; k < planes; k++) { const w = k ? 2 : 1; step[o + k] += (side * w * m[k]) / c; rough[f * n + i] += w * w * Math.max(0, q[k] / c - (m[k] / c) ** 2); }
    }
  }));
  // the finest detail a label this soft can show, above the picture's noise
  const limit = outline.map((_, f) => { const v = Array.from(fine.subarray(f * n, (f + 1) * n)).sort((a, b) => a - b); return 1.2 * Math.sqrt(v[Math.floor(n / 5)]) + 10 / Math.max(0.5, sigma[f]) ** 2; });
  const raw = outline.map((_, f) => Array.from({ length: n }, (_, i) => {
    let a = 0, b = 0, c = 0, r = 0, w = 0, h = 0;
    for (let t = Math.max(0, f - 8); t <= Math.min(N - 1, f + 8); t++) { const o = (t * n + i) * 3; if (step[o] !== step[o]) continue; a += step[o]; b += step[o + 1]; c += step[o + 2]; r += rough[t * n + i]; h += fine[t * n + i]; w++; }
    if (!w) return 0;
    const sharp = clamp((Math.sqrt(h / w) / limit[f] - 1) / 0.4, 0, 1);
    return (1 - sharp) * Math.min(6, Math.hypot(a, b, c) / w / (Math.sqrt(r / w) + 3));
  }));
  // a single point says little: take the middle one of its neighbours, then turn it on and off gently
  const calm = raw.map(R => R.map((_, i) => { const v = [-2, -1, 0, 1, 2].map(k => R[(i + k + n) % n]).sort((x, y) => x - y)[2]; const t = clamp((v - 1) / 0.8, 0, 1); return t * t * (3 - 2 * t); }));
  return calm.map((_, f) => calm[f].map((_, i) => {
    let s = 0, w = 0;
    for (let t = Math.max(0, f - 4); t <= Math.min(N - 1, f + 4); t++) for (let k = -1; k <= 1; k++) { s += calm[t][(i + k + n) % n]; w++; }
    return s / w;
  }));
}

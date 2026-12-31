// Handwriting: turn text into single-stroke pen paths (Hershey fonts) with natural variation and a
// writing schedule. The After Effects panel draws each line as a shape layer whose Trim Paths End is
// keyframed stroke by stroke (see addHandwriting in mcp-bridge-auto.jsx).
import { HERSHEY_FONTS } from "./hersheyFonts";

type Pt = [number, number];
interface Glyph { left: number; right: number; strokes: Pt[][] }

export type HandFont = "script" | "print";
export const HAND_FONTS: HandFont[] = ["script", "print"];

// Font units: baseline at y = 9, capital top at y = -12 (cap height 21) in both fonts
const BASELINE = 9;
const CAP_UNITS = 21;

const fontCache: Partial<Record<HandFont, Map<string, Glyph>>> = {};

function parseFont(font: HandFont): Map<string, Glyph> {
  const cached = fontCache[font];
  if (cached) return cached;
  const map = new Map<string, Glyph>();
  HERSHEY_FONTS[font].forEach((line, i) => {
    const left = line.charCodeAt(8) - 82, right = line.charCodeAt(9) - 82;
    const body = line.slice(10);
    const strokes: Pt[][] = [[]];
    for (let k = 0; k + 1 < body.length; k += 2) {
      const pair = body.slice(k, k + 2);
      if (pair === " R") { strokes.push([]); continue; }
      strokes[strokes.length - 1].push([pair.charCodeAt(0) - 82, pair.charCodeAt(1) - 82]);
    }
    map.set(String.fromCharCode(32 + i), { left, right, strokes: strokes.filter(s => s.length > 0) });
  });
  fontCache[font] = map;
  return map;
}

function box(strokes: Pt[][]) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const s of strokes) for (const [x, y] of s) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  return { x0, x1, y0, y1 };
}

// A dot (of i, j, punctuation) is a tiny stroke
const isDot = (s: Pt[]) => { const b = box([s]); return b.x1 - b.x0 <= 2.5 && b.y1 - b.y0 <= 2.5; };

// Real hands dot the i after writing it: move dots after the other strokes
function penOrder(strokes: Pt[][]): Pt[][] {
  return [...strokes.filter(s => !isDot(s)), ...strokes.filter(isDot)];
}

const shift = (s: Pt[], dx: number, dy: number): Pt[] => s.map(([x, y]) => [x + dx, y + dy] as Pt);

// Turkish (and circumflex) letters built from the font's own glyphs plus marks
const BASES: Record<string, [string, "dots" | "dot" | "breve" | "cedilla" | "circumflex" | "dotless"]> = {
  "ç": ["c", "cedilla"], "Ç": ["C", "cedilla"], "ş": ["s", "cedilla"], "Ş": ["S", "cedilla"],
  "ğ": ["g", "breve"], "Ğ": ["G", "breve"], "ö": ["o", "dots"], "Ö": ["O", "dots"], "ü": ["u", "dots"], "Ü": ["U", "dots"],
  "ı": ["i", "dotless"], "İ": ["I", "dot"], "â": ["a", "circumflex"], "Â": ["A", "circumflex"], "î": ["i", "circumflex"],
  "Î": ["I", "circumflex"], "û": ["u", "circumflex"], "Û": ["U", "circumflex"]
};

function glyphFor(font: HandFont, ch: string): Glyph | null {
  const G = parseFont(font);
  const direct = G.get(ch);
  if (direct) return { ...direct, strokes: penOrder(direct.strokes) };
  const spec = BASES[ch];
  if (!spec) return null;
  const base = G.get(spec[0])!;
  const iGlyph = G.get("i")!;
  const iDot = iGlyph.strokes.find(isDot)!;
  const iBody = box(iGlyph.strokes.filter(s => !isDot(s)));
  const iDotBox = box([iDot]);
  const dotCenter: Pt = [(iDotBox.x0 + iDotBox.x1) / 2, (iDotBox.y0 + iDotBox.y1) / 2];
  const lift = iBody.y0 - dotCenter[1];                       // how far above the letter the i dot sits
  const body = base.strokes.filter(s => !isDot(s));
  const b = box(body);
  const upper = spec[0] === spec[0].toUpperCase();
  const above = b.y0 - (upper ? lift * 0.8 : lift);            // centre line of marks above the letter
  // Horizontal centre of the top (slanted script letters lean right) and of the bottom
  const topPts = body.flat().filter(([, y]) => y <= b.y0 + 3);
  const cx = topPts.reduce((a, p) => a + p[0], 0) / Math.max(1, topPts.length);
  const botPts = body.flat().filter(([, y]) => y >= b.y1 - 3);
  const bx = botPts.reduce((a, p) => a + p[0], 0) / Math.max(1, botPts.length);
  const dot = (x: number, y: number) => shift(iDot, x - dotCenter[0], y - dotCenter[1]);
  let marks: Pt[][] = [];
  let strokes = body;
  switch (spec[1]) {
    case "dotless": marks = []; break;
    case "dot": marks = [dot(cx, above)]; break;
    case "dots": marks = [dot(cx - 2.6, above), dot(cx + 2.6, above)]; break;
    case "breve": marks = [[[cx - 3.2, above - 1.6], [cx - 2.2, above], [cx, above + 0.7], [cx + 2.2, above], [cx + 3.2, above - 1.6]]]; break;
    case "circumflex":
      if (spec[0] === "i") strokes = body;                     // î: dotless i with a circumflex
      marks = [[[cx - 2.6, above + 1.2], [cx, above - 1.6], [cx + 2.6, above + 1.2]]];
      break;
    case "cedilla": {
      const y = b.y1;
      marks = [[[bx, y], [bx + 1.3, y + 1.6], [bx + 1.5, y + 3.1], [bx + 0.3, y + 4.2], [bx - 1.7, y + 4.4]]];
      break;
    }
  }
  return { left: base.left, right: base.right, strokes: [...strokes, ...marks] };
}

// Small seeded random generator, so the same seed gives the same handwriting
function rng(seed: number) {
  let a = (seed >>> 0) || 1;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PenStroke {
  ch: string;
  letter: number;          // index of the letter in its line
  wordStart: boolean;      // first letter after a space
  vertices: Pt[];
  inTangents: Pt[];
  outTangents: Pt[];
  length: number;
  start?: number;
  end?: number;
}
export interface PenLine { text: string; strokes: PenStroke[]; width: number; baseline: number }

export interface LayoutOptions {
  text: string;
  font: HandFont;
  size: number;            // capital height in pixels
  lineHeight: number;      // multiple of size
  align: "left" | "center" | "right";
  letterSpacing: number;   // extra pixels between letters
  wordSpacing: number;     // multiple of the font's space
  slant: number;           // degrees, positive leans right
  wobble: number;          // 0..1 natural variation
  seed: number;
}

// Bezier tangents: smooth through gentle bends, keep sharp corners
function tangents(p: Pt[]) {
  const n = p.length, inT: Pt[] = [], outT: Pt[] = [];
  for (let i = 0; i < n; i++) {
    if (i === 0 || i === n - 1) { inT.push([0, 0]); outT.push([0, 0]); continue; }
    const a = p[i - 1], b = p[i], c = p[i + 1];
    const v1 = [b[0] - a[0], b[1] - a[1]], v2 = [c[0] - b[0], c[1] - b[1]];
    const l1 = Math.hypot(v1[0], v1[1]), l2 = Math.hypot(v2[0], v2[1]);
    const cos = l1 && l2 ? (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2) : 1;
    if (cos < 0.5) { inT.push([0, 0]); outT.push([0, 0]); continue; }   // turn of more than 60 degrees
    const t: Pt = [(c[0] - a[0]) / 6, (c[1] - a[1]) / 6];
    inT.push([-t[0], -t[1]]); outT.push(t);
  }
  return { inT, outT };
}

// Length of an open bezier path, as After Effects measures it for Trim Paths
export function bezierLength(v: Pt[], inT: Pt[], outT: Pt[]): number {
  let len = 0;
  for (let i = 0; i + 1 < v.length; i++) {
    const p0 = v[i], p3 = v[i + 1];
    const p1: Pt = [p0[0] + outT[i][0], p0[1] + outT[i][1]], p2: Pt = [p3[0] + inT[i + 1][0], p3[1] + inT[i + 1][1]];
    let prev = p0;
    for (let k = 1; k <= 16; k++) {
      const u = k / 16, w = 1 - u;
      const q: Pt = [0, 1].map(a => w * w * w * p0[a] + 3 * w * w * u * p1[a] + 3 * w * u * u * p2[a] + u * u * u * p3[a]) as Pt;
      len += Math.hypot(q[0] - prev[0], q[1] - prev[1]);
      prev = q;
    }
  }
  return len;
}

export function layoutHandwriting(o: LayoutOptions): { lines: PenLine[]; width: number; height: number; unsupported: string[] } {
  const k = o.size / CAP_UNITS;
  const rand = rng(o.seed);
  const r = (a: number, b: number) => a + (b - a) * rand();
  const G = parseFont(o.font);
  const space = G.get(" ")!;
  const tanSlant = Math.tan((o.slant * Math.PI) / 180);
  const unsupported = new Set<string>();
  const lines: PenLine[] = [];
  const texts = o.text.replace(/\r\n?/g, "\n").split("\n");
  texts.forEach((text, li) => {
    const baseline = o.size + li * o.size * o.lineHeight;
    let x = 0;
    const strokes: PenStroke[] = [];
    const phase = r(0, 6);
    let ci = 0, spaced = false;
    for (const ch of Array.from(text)) {
      if (ch === " " || ch === "\t") { spaced = ci > 0; x += (space.right - space.left) * k * o.wordSpacing * (1 + o.wobble * r(-0.08, 0.1)) + o.letterSpacing; continue; }
      const g = glyphFor(o.font, ch);
      if (!g) { unsupported.add(ch); continue; }
      const s = k * (1 + o.wobble * r(-0.04, 0.04));
      const rot = ((o.wobble * r(-2.5, 2.2)) * Math.PI) / 180;
      const lift = o.wobble * (Math.sin(ci * 0.45 + phase) * 0.03 + r(-0.02, 0.02)) * o.size;
      for (const st of g.strokes) {
        const pts: Pt[] = st.map(([gx, gy]) => {
          const jx = gx + o.wobble * r(-0.25, 0.25), jy = gy + o.wobble * r(-0.25, 0.25);
          let X = (jx - g.left) * s, Y = (jy - BASELINE) * s;               // relative to the letter's baseline start
          X -= Y * tanSlant;                                                 // slant (Y is negative above the baseline)
          const rx = X * Math.cos(rot) - Y * Math.sin(rot), ry = X * Math.sin(rot) + Y * Math.cos(rot);
          return [x + rx, baseline + ry + lift] as Pt;
        });
        if (pts.length === 1) pts.push([pts[0][0] + 0.3, pts[0][1] + 0.3]);  // a dot still needs a tiny path
        const { inT, outT } = tangents(pts);
        strokes.push({ ch, letter: ci, wordStart: spaced, vertices: pts, inTangents: inT, outTangents: outT, length: 0 });
      }
      x += (g.right - g.left) * s + o.letterSpacing;
      ci++;
      spaced = false;
    }
    lines.push({ text, strokes, width: x, baseline });
  });
  const width = Math.max(0, ...lines.map(l => l.width));
  for (const l of lines) {
    const dx = o.align === "center" ? (width - l.width) / 2 : o.align === "right" ? width - l.width : 0;
    if (dx) for (const s of l.strokes) s.vertices = s.vertices.map(([x, y]) => [x + dx, y] as Pt);
  }
  const last = lines[lines.length - 1];
  const height = last ? last.baseline + o.size * 0.55 : 0;                // room for descenders
  const round = (p: Pt): Pt => [Math.round(p[0] * 100) / 100, Math.round(p[1] * 100) / 100];
  for (const l of lines) for (const s of l.strokes) {
    s.vertices = s.vertices.map(round); s.inTangents = s.inTangents.map(round); s.outTangents = s.outTangents.map(round);
    s.length = bezierLength(s.vertices, s.inTangents, s.outTangents);   // the real drawn length (Trim Paths)
  }
  return { lines, width, height, unsupported: [...unsupported] };
}

export interface ScheduleOptions {
  startTime: number;
  duration?: number;      // total writing time; otherwise speed
  speed?: number;         // pen speed in pixels per second
  strokePause: number;    // pen lifted inside a letter
  letterPause: number;
  wordPause: number;
  linePause: number;
}

// Give each stroke a start and end time. Returns the end of the writing.
export function scheduleHandwriting(lines: PenLine[], o: ScheduleOptions, size: number): { end: number; speed: number } {
  // Pause before each stroke: pen lifted inside a letter, between letters, words and lines
  const pauses: number[] = [];
  lines.forEach((l, li) => l.strokes.forEach((s, i) => {
    if (i === 0) pauses.push(li === 0 || pauses.length === 0 ? 0 : o.linePause);
    else if (s.letter === l.strokes[i - 1].letter) pauses.push(o.strokePause);
    else pauses.push(s.wordStart ? o.wordPause : o.letterPause);
  }));
  const all = lines.flatMap(l => l.strokes);
  const totalLen = all.reduce((a, s) => a + Math.max(s.length, size * 0.06), 0);
  let totalPause = pauses.reduce((a, b) => a + b, 0);
  let speed = o.speed ?? size * 25;
  if (o.duration !== undefined) {
    let scale = 1;
    if (totalPause > o.duration * 0.4) { scale = (o.duration * 0.4) / totalPause; totalPause *= scale; }
    for (let i = 0; i < pauses.length; i++) pauses[i] *= scale;
    speed = totalLen / Math.max(0.001, o.duration - totalPause);
  }
  let t = o.startTime;
  all.forEach((s, i) => {
    t += pauses[i] ?? 0;
    s.start = Math.round(t * 10000) / 10000;
    t += Math.max(s.length, size * 0.06) / speed;
    s.end = Math.round(t * 10000) / 10000;
  });
  return { end: t, speed };
}

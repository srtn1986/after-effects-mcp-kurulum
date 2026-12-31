// Writes an effect preset (.ffx) with a Lumetri Color effect whose Input LUT is a .cube file, for apply-lut.
// Scripts cannot choose a LUT: the "Browse..." entry of the Input LUT menu opens a file window that blocks the
// panel. A preset carries the LUT inside, exactly as After Effects saves it in a project, so no window opens.
import * as crypto from "crypto";
import * as zlib from "zlib";
import { LUMETRI_TEMPLATE } from "./lutTemplate";

export interface CubeLut { title: string | null; size: number; min: number[]; max: number[]; values: Float32Array }

export function parseCube(text: string): CubeLut {
  let title: string | null = null, size = 0;
  let min = [0, 0, 0], max = [1, 1, 1];
  const nums: number[] = [];
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const three = (w: string[], line: number) => {
    const v = w.slice(0, 3).map(Number);
    if (v.length < 3 || v.some((x) => !Number.isFinite(x))) throw new Error(`Line ${line} of the .cube file should have three numbers.`);
    return v;
  };
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].trim();
    if (!s || s[0] === "#") continue;
    const w = s.split(/\s+/);
    if (/^[-+.\d]/.test(w[0])) { const v = three(w, i + 1); nums.push(v[0], v[1], v[2]); continue; }
    switch (w[0].toUpperCase()) {
      case "TITLE": title = s.slice(5).trim().replace(/^"|"$/g, "") || null; break;
      case "LUT_3D_SIZE": size = Number(w[1]); break;
      case "LUT_1D_SIZE": throw new Error("This is a 1D LUT (or has a 1D part); only 3D .cube LUTs are supported. Export it as a 3D LUT.");
      case "DOMAIN_MIN": min = three(w.slice(1), i + 1); break;
      case "DOMAIN_MAX": max = three(w.slice(1), i + 1); break;
      case "LUT_3D_INPUT_RANGE": {
        const v = three([w[1], w[2], "0"], i + 1);
        min = [v[0], v[0], v[0]]; max = [v[1], v[1], v[1]];
        break;
      }
    }
  }
  if (!size) throw new Error("Not a 3D .cube LUT: LUT_3D_SIZE is missing.");
  if (!Number.isInteger(size) || size < 2 || size > 129) throw new Error(`LUT_3D_SIZE ${size} is not supported (2 to 129).`);
  if (nums.length !== size ** 3 * 3) throw new Error(`The .cube file is incomplete or damaged: ${size}x${size}x${size} needs ${size ** 3} rows, it has ${nums.length / 3}.`);
  if (min.some((m, i) => m >= max[i])) throw new Error("The .cube file has an invalid input range (DOMAIN_MIN is not below DOMAIN_MAX).");
  return { title, size, min, max, values: Float32Array.from(nums) };
}

// The LUT as Lumetri stores it: "ITX3", size, channels, 0, input range, then the rows as in the .cube file (red fastest).
// Lumetri reads the file while it exists and this copy when it is gone, so test changes here with the file removed.
function lutData(lut: CubeLut): Buffer {
  const b = Buffer.alloc(40 + lut.values.length * 4);
  b.write("ITX3", 0, "latin1");
  b.writeUInt32LE(lut.size, 4);
  b.writeUInt32LE(3, 8);
  [...lut.min, ...lut.max].forEach((v, i) => b.writeFloatLE(v, 16 + i * 4));
  for (let i = 0; i < lut.values.length; i++) b.writeFloatLE(lut.values[i], 40 + i * 4);
  return b;
}

// Copy RIFF chunks, replacing the marked ones; lengths of all enclosing chunks are written anew
function rewrite(b: Buffer, start: number, end: number, replace: (data: Buffer) => Buffer): Buffer {
  const out: Buffer[] = [];
  for (let o = start; o + 8 <= end;) {
    const id = b.toString("latin1", o, o + 4), n = b.readUInt32BE(o + 4), d = o + 8;
    const body = id === "LIST" || id === "RIFX"
      ? Buffer.concat([b.subarray(d, d + 4), rewrite(b, d + 4, d + n, replace)])
      : id === "aRbp" ? replace(b.subarray(d, d + n)) : b.subarray(d, d + n);
    const head = Buffer.alloc(8);
    head.write(id, 0, "latin1");
    head.writeUInt32BE(body.length, 4);
    out.push(head, body);
    if (body.length & 1) out.push(Buffer.alloc(1));
    o = d + n + (n & 1);
  }
  return Buffer.concat(out);
}

// lutPath is what the effect shows and After Effects lists as the source; the picture uses the data inside
export function buildLutPreset(lut: CubeLut, lutPath: string): Buffer {
  const data = lutData(lut);
  const key = crypto.createHash("md5").update(data).digest();
  const len = Buffer.alloc(4);
  len.writeUInt32LE(data.length);
  const xmlPath = lutPath.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const t = zlib.inflateSync(Buffer.from(LUMETRI_TEMPLATE, "base64"));
  return rewrite(t, 0, t.length, (d) => {
    if (d.length === 8) {
      const mark = d.toString("latin1");
      if (mark === "@@PATH@@") return Buffer.from(lutPath + "\0", "utf16le");
      if (mark === "@@DATA@@") return Buffer.concat([key, len, data]);
    }
    if (d.includes("@@LUT@@")) {
      return Buffer.from(d.toString("utf8")
        .replace(/<guid>"[^"]*"/, () => `<guid>"${crypto.randomUUID()}"`)
        .replace(/@@LUT@@/g, () => xmlPath)
        .replace(/@@HASH@@/g, () => key.toString("hex").toUpperCase()), "utf8");
    }
    return d;
  });
}

// Straight (unmatted) alpha for After Effects renders. Output modules render premultiplied alpha and the
// Color setting cannot be changed by script, so after aerender finishes each output with alpha is rewritten
// with ffmpeg. After Effects mattes the colors with the comp's background color: P = a*C + (1-a)*BG, so
// C = (P - (1-a)*BG) / a. The file keeps its codec (ProRes 4444, QuickTime Animation, PNG, TIFF) and its other tracks.
import { execFileSync, spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

export function findFfmpeg(): { ffmpeg: string; ffprobe: string } | null {
  const dirs: string[] = [];
  if (process.env.FFMPEG_PATH) dirs.push(path.dirname(process.env.FFMPEG_PATH));
  dirs.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");
  for (const p of (process.env.PATH || "").split(path.delimiter)) if (p) dirs.push(p);
  const exe = process.platform === "win32" ? ".exe" : "";
  for (const d of dirs) {
    const ffmpeg = process.env.FFMPEG_PATH && path.dirname(process.env.FFMPEG_PATH) === d ? process.env.FFMPEG_PATH : path.join(d, "ffmpeg" + exe);
    const ffprobe = path.join(d, "ffprobe" + exe);
    if (fs.existsSync(ffmpeg) && fs.existsSync(ffprobe)) return { ffmpeg, ffprobe };
  }
  return null;
}

// "shot_[####].png" -> the files of that sequence
export function expandOutput(output: string): string[] {
  const m = path.basename(output).match(/^(.*)\[(#+)\](.*)$/);
  if (!m) return fs.existsSync(output) ? [output] : [];
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${esc(m[1])}\\d{${m[2].length},}${esc(m[3])}$`);
  const dir = path.dirname(output);
  try {
    return fs.readdirSync(dir).filter(f => re.test(f.normalize("NFC")) || re.test(f)).sort().map(f => path.join(dir, f));
  } catch { return []; }
}

type Probe = { codec: string; profile: string; pixFmt: string };

function probe(ffprobe: string, file: string): Probe | null {
  try {
    const out = execFileSync(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,profile,pix_fmt", "-of", "json", file], { encoding: "utf8" });
    const s = JSON.parse(out).streams?.[0];
    return s ? { codec: s.codec_name ?? "", profile: s.profile ?? "", pixFmt: s.pix_fmt ?? "" } : null;
  } catch { return null; }
}

const hasAlpha = (pixFmt: string) => /^(yuva|gbrap|rgba|bgra|argb|abgr|ya\d)/.test(pixFmt);
const highBit = (pixFmt: string) => /(1[0-6]|9)(le|be)?$|64|48/.test(pixFmt);

// Encoder settings that keep the file's codec
function encoderFor(p: Probe): { args: string[]; high: boolean } | null {
  switch (p.codec) {
    case "prores":
      return { args: ["-c:v", "prores_ks", "-profile:v", /xq/i.test(p.profile) ? "5" : "4", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-vendor", "apl0"], high: true };
    case "qtrle":
      return { args: ["-c:v", "qtrle", "-pix_fmt", "argb"], high: false };
    case "png":
      return { args: ["-c:v", "png", "-pix_fmt", highBit(p.pixFmt) ? "rgba64be" : "rgba"], high: highBit(p.pixFmt) };
    case "tiff":
      return { args: ["-c:v", "tiff", "-compression_algo", "lzw", "-pix_fmt", highBit(p.pixFmt) ? "rgba64le" : "rgba"], high: highBit(p.pixFmt) };
    default:
      return null;
  }
}

function unpremultiplyFilter(high: boolean, bg: [number, number, number]): string {
  const M = high ? 65535 : 255;
  const B = { r: bg[0] * M, g: bg[1] * M, b: bg[2] * M };
  // The single quotes protect the commas from the filtergraph parser
  const ch = (c: "r" | "g" | "b") =>
    `if(gt(alpha(X,Y),0),clip((${c}(X,Y)*${M}-(${M}-alpha(X,Y))*${B[c].toFixed(3)})/alpha(X,Y),0,${M}),0)`;
  return `format=${high ? "gbrap16le" : "gbrap"},geq=r='${ch("r")}':g='${ch("g")}':b='${ch("b")}':a='alpha(X,Y)'`;
}

export type StraightResult = { converted: string[]; skipped: { file: string; reason: string }[]; failed: { file: string; reason: string }[] };

// Rewrite each output (movie or image sequence) with straight alpha. log() receives progress lines.
export function straightenOutputs(outputs: { output: string; bgColor: [number, number, number] }[], log: (line: string) => void): StraightResult {
  const res: StraightResult = { converted: [], skipped: [], failed: [] };
  const tools = findFfmpeg();
  if (!tools) {
    for (const o of outputs) res.failed.push({ file: o.output, reason: "ffmpeg/ffprobe not found (set FFMPEG_PATH)" });
    return res;
  }
  for (const { output, bgColor } of outputs) {
    const files = expandOutput(output);
    if (!files.length) { res.failed.push({ file: output, reason: "output file not found" }); continue; }
    log(`converting ${files.length === 1 ? files[0] : `${files.length} files of ${output}`}`);
    for (const file of files) {
      const p = probe(tools.ffprobe, file);
      if (!p) { res.failed.push({ file, reason: "ffprobe could not read the file" }); continue; }
      if (!hasAlpha(p.pixFmt)) { res.skipped.push({ file, reason: `no alpha channel (${p.codec}, ${p.pixFmt})` }); continue; }
      const enc = encoderFor(p);
      if (!enc) { res.failed.push({ file, reason: `codec ${p.codec} is not supported for straight alpha (ProRes 4444, QuickTime Animation, PNG and TIFF are)` }); continue; }
      const ext = path.extname(file);
      const tmp = path.join(path.dirname(file), `.${path.basename(file, ext)}.straight-tmp${ext}`);
      const isMovie = !/^\.(png|tif|tiff)$/i.test(ext);
      const args = ["-v", "error", "-y", "-i", file,
        ...(isMovie ? ["-map", "0", "-c", "copy", "-map_metadata", "0"] : []),
        "-vf", unpremultiplyFilter(enc.high, bgColor), ...enc.args, tmp];
      const r = spawnSync(tools.ffmpeg, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
      if (r.status !== 0 || !fs.existsSync(tmp) || fs.statSync(tmp).size === 0) {
        try { fs.unlinkSync(tmp); } catch { /* not written */ }
        res.failed.push({ file, reason: `ffmpeg failed: ${(r.stderr || r.error?.message || "").trim().split("\n").slice(-2).join(" ")}` });
        continue;
      }
      fs.renameSync(tmp, file);
      res.converted.push(file);
    }
  }
  return res;
}

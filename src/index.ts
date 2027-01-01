import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { layoutHandwriting, scheduleHandwriting } from "./handwriting";
import { findFfmpeg, straightenOutputs } from "./straightAlpha";
import { probeVideo, decodeGrayFrames, trackSequence, calmTrack, smoothTrack, trackSequenceQuad, calmQuads, smoothQuads, quadToParams, squareToQuad, mapUnit, Gray, Quad, TrackSample } from "./tracker";
import { trackCylinder, CylResult } from "./cylinder";
import { buildFront, FrontResult, XY } from "./frontMatte";
import { writePlate, rimShown, PlateResult } from "./cleanPlate";
import { refineOutline, placeOnFront, growOutline, warpPoint, OutlineResult, P2, Side } from "./labelOutline";
import { measureLook, writeLight, blurriness, LabelLook } from "./labelLook";
import { parseCube, buildLutPreset, CubeLut } from "./lutPreset";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { execSync, execFileSync, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { createHash } from "crypto";
import { z } from "zod";
import { fileURLToPath } from 'url';

// Create an MCP server
const server = new McpServer({
  name: "AfterEffectsServer",
  version: "1.0.0"
});

// Notes for the user of a tool (panel timer restarted, old panel version). They are added to the finished answer of
// whichever tool runs, in blocks of their own, because tools parse or rewrite the first block of a bridge result.
const pendingNotes: string[] = [];

// The parameters of every tool, so batch and run-script can check the arguments of the same commands
const toolShapes: Record<string, z.ZodRawShape> = {};

// Registers a tool. Parameters it does not know are refused, and its schema says so: a misspelled one is an error instead
// of being dropped without a word.
function addTool<S extends z.ZodRawShape>(name: string, description: string, shape: S,
  run: (params: z.infer<z.ZodObject<S>>) => Promise<{ content: any[]; isError?: boolean }>) {
  toolShapes[name] = shape;
  const handler = async (params: any) => {
    const res = await run(params);
    if (pendingNotes.length && Array.isArray(res?.content)) {
      return { ...res, content: [...res.content, ...pendingNotes.splice(0).map(n => ({ type: "text", text: "Note: " + n }))] };
    }
    return res;
  };
  server.registerTool(name, { description, inputSchema: z.strictObject(shape) as any }, handler as any);
}

// ES Modules replacement for __dirname
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Define paths
const SCRIPTS_DIR = path.join(__dirname, "scripts");
const TEMP_DIR = path.join(__dirname, "temp");

// Get the correct directory for AE bridge files
// Use ~/Documents/ae-mcp-bridge for reliable cross-process access
function getAETempDir(): string {
  const homeDir = os.homedir();
  const bridgeDir = path.join(homeDir, 'Documents', 'ae-mcp-bridge');
  // Ensure the directory exists
  if (!fs.existsSync(bridgeDir)) {
    fs.mkdirSync(bridgeDir, { recursive: true });
  }
  return bridgeDir;
}

// Headless CLI execution has been removed. All interactions are routed through the Bridge panel.

// Helper function to read results from After Effects temp file
function readResultsFromTempFile(): string {
  try {
    const tempFilePath = path.join(getAETempDir(), 'ae_mcp_result.json');
    
    // Add debugging info
    console.error(`Checking for results at: ${tempFilePath}`);
    
    if (fs.existsSync(tempFilePath)) {
      // Get file stats to check modification time
      const stats = fs.statSync(tempFilePath);
      console.error(`Result file exists, last modified: ${stats.mtime.toISOString()}`);
      
      const content = fs.readFileSync(tempFilePath, 'utf8');
      console.error(`Result file content length: ${content.length} bytes`);
      
      // If the result file is older than 30 seconds, warn the user
      const thirtySecondsAgo = new Date(Date.now() - 30 * 1000);
      if (stats.mtime < thirtySecondsAgo) {
        console.error(`WARNING: Result file is older than 30 seconds. After Effects may not be updating results.`);
        return JSON.stringify({ 
          warning: "Result file appears to be stale (not recently updated).",
          message: "This could indicate After Effects is not properly writing results or the MCP Bridge Auto panel isn't running.",
          lastModified: stats.mtime.toISOString(),
          originalContent: content
        });
      }
      
      return content;
    } else {
      console.error(`Result file not found at: ${tempFilePath}`);
      return JSON.stringify({ error: "No results file found. Please run a script in After Effects first." });
    }
  } catch (error) {
    console.error("Error reading results file:", error);
    return JSON.stringify({ error: `Failed to read results: ${String(error)}` });
  }
}

// Helper to wait for a fresh result produced by a specific command
async function waitForBridgeResult(expectedCommand?: string, timeoutMs: number = 5000, pollMs: number = 250, commandId?: string): Promise<string> {
  const start = Date.now();
  const resultPath = path.join(getAETempDir(), 'ae_mcp_result.json');
  let lastSize = -1;

  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(resultPath)) {
      try {
        const content = fs.readFileSync(resultPath, 'utf8');
        if (content && content.length > 0 && content.length !== lastSize) {
          lastSize = content.length;
          try {
            const parsed = JSON.parse(content);
            // Accept a result tagged with the expected command, or (since ExtendScript can fail to add
            // the tag) any fresh result that is not the "waiting" placeholder written by clearResultsFile.
            const tagged = parsed._commandExecuted !== undefined;
            // Panels that tag results with the command id: only accept the result of this command
            if (commandId && parsed._commandId !== undefined) {
              if (parsed._commandId === commandId) return content;
            } else if (!expectedCommand || parsed._commandExecuted === expectedCommand || (!tagged && parsed.status !== "waiting")) {
              return content;
            }
          } catch {
            // not JSON yet; continue polling
          }
        }
      } catch {
        // transient read error; continue polling
      }
    }
    await new Promise(r => setTimeout(r, pollMs));
  }
  return JSON.stringify(describeBridgeTimeout(expectedCommand, timeoutMs));
}

// Is After Effects running? null when it cannot be checked.
function isAfterEffectsRunning(): boolean | null {
  try {
    if (process.platform === "darwin") {
      const out = execSync('pgrep -f "Contents/MacOS/After Effects" || true', { encoding: "utf8", timeout: 3000 });
      return out.trim().length > 0;
    }
    if (process.platform === "win32") {
      const out = execSync('tasklist /FI "IMAGENAME eq AfterFX.exe" /NH', { encoding: "utf8", timeout: 5000 });
      return /AfterFX\.exe/i.test(out);
    }
  } catch {
    // fall through
  }
  return null;
}

// --- Panel heartbeat and recovery ---
// The panel writes ae_mcp_heartbeat.json on every timer tick (about every 2 s). If it is old while
// After Effects is running and the panel is not busy with a command, the panel's timer has stopped.
type Heartbeat = { ageSeconds: number; state: string; autoRun: boolean; version: number; build: string | null };
function readHeartbeat(): Heartbeat | null {
  try {
    const hb = JSON.parse(fs.readFileSync(path.join(getAETempDir(), "ae_mcp_heartbeat.json"), "utf8"));
    if (typeof hb.time !== "number") return null;
    return {
      ageSeconds: Math.round((Date.now() - hb.time) / 100) / 10,
      state: String(hb.state || "unknown"),
      autoRun: hb.autoRun !== false,
      version: Number(hb.version) || 0,
      build: typeof hb.build === "string" ? hb.build : null
    };
  } catch {
    return null;
  }
}
const HEARTBEAT_STALE_SECONDS = 15;

// The running After Effects (Beta or release): bundle id for osascript, install folder and how long
// it has been running. macOS only.
function runningAfterEffects(): { bundleId: string; installDir: string; uptimeSeconds: number | null } | null {
  if (process.platform !== "darwin") return null;
  try {
    const out = execSync('pgrep -fl "Contents/MacOS/After Effects" || true', { encoding: "utf8", timeout: 3000 });
    const m = out.match(/^(\d+)\s+(\/.*?\.app)\/Contents\/MacOS\/After Effects/m);
    if (!m) return null;
    const bundleId = execFileSync("defaults", ["read", path.join(m[2], "Contents", "Info"), "CFBundleIdentifier"], { encoding: "utf8", timeout: 3000 }).trim();
    if (!bundleId) return null;
    let uptimeSeconds: number | null = null;
    try {
      // [[dd-]hh:]mm:ss
      const t = execFileSync("ps", ["-o", "etime=", "-p", m[1]], { encoding: "utf8", timeout: 3000 }).trim().match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/);
      if (t) uptimeSeconds = Number(t[1] || 0) * 86400 + Number(t[2] || 0) * 3600 + Number(t[3]) * 60 + Number(t[4]);
    } catch { /* unknown */ }
    return { bundleId, installDir: path.dirname(m[2]), uptimeSeconds };
  } catch {
    return null;
  }
}

// Every recovery attempt is logged with the state it found, to trace why the timer stops.
function logRecovery(entry: Record<string, any>): void {
  try {
    fs.appendFileSync(path.join(getAETempDir(), "ae_mcp_recovery.log"), JSON.stringify({ time: new Date().toISOString(), ...entry }) + "\n", "utf8");
  } catch { /* logging must never break a command */ }
}

// Restart the panel's command timer from outside, through osascript: call aeMcpBridge.restart(), or
// if that global is gone or broken, load the panel file again (it opens as a floating panel).
// The panel is only loaded if it was running since After Effects started; a panel the user has not
// opened stays closed.
function restartPanelTimer(): { attempted: boolean; ok: boolean; detail: string } {
  const ae = runningAfterEffects();
  if (!ae) return { attempted: false, ok: false, detail: "Automatic restart is only possible on macOS with After Effects running." };
  const before = readHeartbeat();
  const panelFile = path.join(ae.installDir, "Scripts", "ScriptUI Panels", "mcp-bridge-auto.jsx");
  const wasOpen = !!before && before.state !== "panelClosed" && ae.uptimeSeconds !== null && before.ageSeconds < ae.uptimeSeconds;
  const mayReload = wasOpen && fs.existsSync(panelFile);
  const scriptPath = path.join(getAETempDir(), "ae_mcp_restart.jsx");
  const reportPath = path.join(getAETempDir(), "ae_mcp_restart_report.json");
  let diag: any = null;
  const finish = (ok: boolean, detail: string) => {
    let found: any = null;
    try { found = JSON.parse(fs.readFileSync(reportPath, "utf8")); } catch { /* the script did not run */ }
    logRecovery({ ok, detail, heartbeat: before, aeUptimeSeconds: ae.uptimeSeconds, found, diag });
    return { attempted: true, ok, detail };
  };
  // First only look: what the timer did last, and whether it comes back by itself once After Effects is spoken to
  // (macOS slows down apps in the background). Restarting right away would erase both.
  const probePath = path.join(getAETempDir(), "ae_mcp_probe.jsx");
  const probeReport = path.join(getAETempDir(), "ae_mcp_probe_report.json");
  try {
    fs.rmSync(probeReport, { force: true });
    fs.writeFileSync(probePath, `(function () {
  try {
    var b = $.global.aeMcpBridge;
    if (!b || typeof b.diag !== "function") { return; }
    var s = b.diag(), f = new File(${JSON.stringify(probeReport)});
    f.encoding = "UTF-8"; f.open("w"); f.write(s); f.close();
  } catch (e) {}
})();
`, "utf8");
    execFileSync("osascript", ["-e", `tell application id "${ae.bundleId}" to DoScriptFile ${JSON.stringify(probePath)}`], { timeout: 8000, stdio: "ignore" });
    const until = Date.now() + 1500;
    let back = false;
    while (!back && Date.now() < until) {
      execSync("sleep 0.25");
      const hb = readHeartbeat();
      back = !!hb && hb.ageSeconds < 3;
    }
    try { diag = JSON.parse(fs.readFileSync(probeReport, "utf8")); } catch { /* older panel, or a dialog is open */ }
    if (back) {
      fs.rmSync(reportPath, { force: true });
      return finish(true, "The timer was only paused and came back by itself; it was not restarted.");
    }
  } catch { /* the restart below reports why After Effects does not answer */ }
  try {
    fs.rmSync(reportPath, { force: true });
    // Everything is inside try/catch: an uncaught error would open a dialog that blocks After Effects
    fs.writeFileSync(scriptPath, `(function () {
  var found = "", action = "none", error = "";
  try {
    var b = $.global.aeMcpBridge;
    found = (typeof b) + (b ? ", taskId " + b.taskId + ", tick " + (typeof b.tick) + ", restart " + (typeof b.restart) : "");
    if (b && typeof b.restart === "function") {
      try { b.restart(); action = "restart"; } catch (e1) { error = "restart: " + e1.toString(); }
    }
    if (action === "none" && ${mayReload}) {
      $.evalFile(new File(${JSON.stringify(panelFile)}));
      action = "reload";
    }
  } catch (e) { error += " " + e.toString(); }
  try {
    var f = new File(${JSON.stringify(reportPath)});
    f.encoding = "UTF-8";
    f.open("w");
    f.write('{"bridge":"' + found + '","action":"' + action + '","error":"' + error.replace(/["\\\\\\r\\n]/g, " ") + '"}');
    f.close();
  } catch (e2) {}
})();
`, "utf8");
    execFileSync("osascript", ["-e", `tell application id "${ae.bundleId}" to DoScriptFile ${JSON.stringify(scriptPath)}`], { timeout: 8000, stdio: "ignore" });
  } catch (e: any) {
    return finish(false, e && (e.killed || e.code === "ETIMEDOUT")
      ? "After Effects did not answer within 8 s: a dialog is probably open in After Effects (for example a script error). Close it and try again."
      : "osascript could not run the restart script (After Effects may be busy, or macOS has not allowed this app to control After Effects).");
  }
  // Wait for a heartbeat written after the restart
  const until = Date.now() + 5000;
  while (Date.now() < until) {
    try {
      const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
      if (report.action === "none" && !report.error) {
        return finish(false, "The MCP Bridge Auto panel is not open: open it from Window > mcp-bridge-auto.jsx.");
      }
    } catch { /* not written yet */ }
    const hb = readHeartbeat();
    if (hb && hb.ageSeconds < 3) {
      let action = "";
      try { action = JSON.parse(fs.readFileSync(reportPath, "utf8")).action; } catch { /* unknown */ }
      return finish(true, action === "reload"
        ? "The panel had been lost and was loaded again as a floating panel."
        : "The panel's command timer was restarted.");
    }
    execSync("sleep 0.25");
  }
  // While a dialog is open, After Effects accepts the script but does not run it
  return finish(false, fs.existsSync(reportPath)
    ? "The restart script ran but the panel did not respond (try reopening it: Window > mcp-bridge-auto.jsx)."
    : "After Effects did not run the restart script: a dialog is probably open in After Effects (for example a script error). Close it and try again.");
}

// The panel in After Effects keeps running the code it was opened with. stamp-panel.js writes a hash of the panel into
// the built file and the panel repeats it in the heartbeat; when it differs from this server's, say what to do.
function panelStamp(file: string): string | null {
  try { return /MCP_PANEL_BUILD = "([0-9a-f]+)"/.exec(fs.readFileSync(file, "utf8"))?.[1] ?? null; } catch { return null; }
}
const PANEL_FILE = path.join(SCRIPTS_DIR, "mcp-bridge-auto.jsx");
const EXPECTED_PANEL_BUILD = panelStamp(PANEL_FILE); // as it was when this server started
function installedPanelStamps(): (string | null)[] {
  const root = process.platform === "win32" ? "C:\\Program Files\\Adobe" : "/Applications";
  const sub = process.platform === "win32" ? ["Support Files", "Scripts", "ScriptUI Panels"] : ["Scripts", "ScriptUI Panels"];
  try {
    return fs.readdirSync(root).filter(n => n.startsWith("Adobe After Effects"))
      .map(n => path.join(root, n, ...sub, "mcp-bridge-auto.jsx")).filter(f => fs.existsSync(f)).map(panelStamp);
  } catch { return []; }
}
let reportedPanelBuild: string | undefined; // each state is reported once per server, not with every command
function panelVersionNote(): string | null {
  const hb = readHeartbeat();
  if (!hb || !EXPECTED_PANEL_BUILD || hb.build === EXPECTED_PANEL_BUILD) return null;
  const seen = hb.build ?? "none";
  if (reportedPanelBuild === seen) return null;
  reportedPanelBuild = seen;
  if (hb.build && hb.build === panelStamp(PANEL_FILE)) {
    return "This MCP server is older than the After Effects panel (it was rebuilt after the server started). Restart Claude to load the current tools.";
  }
  return "The panel open in After Effects runs an older version of its code, so recent fixes are missing. " +
    (installedPanelStamps().includes(EXPECTED_PANEL_BUILD)
      ? "The current version is installed: close the mcp-bridge-auto panel and open it again from the Window menu."
      : "Run npm run install-bridge in the after-effects-mcp folder, then close the mcp-bridge-auto panel and open it again from the Window menu.");
}

// Before sending a command: if the heartbeat shows a stopped timer, try to restart it.
let lastRecoveryNote: string | null = null;
function ensurePanelAlive(): void {
  const hb = readHeartbeat();
  if (!hb || hb.ageSeconds < HEARTBEAT_STALE_SECONDS || hb.state === "running") return;
  if (isAfterEffectsRunning() !== true) return;
  const r = restartPanelTimer();
  lastRecoveryNote = r.ok
    ? `The panel's command timer had gone quiet (last heartbeat ${Math.round(hb.ageSeconds)} s ago). ${r.detail}`
    : null;
  console.error(`[ae-mcp] Panel heartbeat ${hb.ageSeconds}s old; restart: ${r.detail}`);
}

// Explain why no result came back, based on the command file's status, instead of a bare "timed out".
// A command the panel never picked up is marked "expired", so it does not run unexpectedly later
// when the panel is opened again.
function describeBridgeTimeout(expectedCommand: string | undefined, timeoutMs: number) {
  const seconds = Math.round(timeoutMs / 1000);
  const base = `Timed out waiting for bridge result${expectedCommand ? ` for command '${expectedCommand}'` : ""} after ${seconds}s.`;
  const commandPath = path.join(getAETempDir(), "ae_command.json");
  let data: any = null;
  try { data = JSON.parse(fs.readFileSync(commandPath, "utf8")); } catch { /* missing or unreadable */ }
  const status: string = data && typeof data.status === "string" ? data.status : "unknown";
  const running = isAfterEffectsRunning();

  if (running === false) {
    if (data && status === "pending") { expireCommand(commandPath, data); }
    return {
      status: "error",
      error: base,
      reason: "After Effects is not running.",
      hint: "Open After Effects and the MCP Bridge Auto panel (Window > mcp-bridge-auto.jsx), then try again.",
      commandStatus: status === "pending" ? "expired" : status
    };
  }

  if (status === "pending") {
    const expired = data ? expireCommand(commandPath, data) : false;
    const hb = readHeartbeat();
    let panelTimer: any;
    if (!hb) {
      panelTimer = "No heartbeat file: the panel is an old version or has never been opened. Run npm run install-bridge and reopen the panel.";
    } else if (hb.state === "panelClosed" && hb.ageSeconds < HEARTBEAT_STALE_SECONDS) {
      panelTimer = "The MCP Bridge Auto panel is closed: open it from Window > mcp-bridge-auto.jsx.";
    } else if (!hb.autoRun && hb.ageSeconds < HEARTBEAT_STALE_SECONDS) {
      panelTimer = "The panel is running but Auto-run commands is switched off.";
    } else if (hb.ageSeconds >= HEARTBEAT_STALE_SECONDS) {
      const r = restartPanelTimer();
      panelTimer = {
        lastHeartbeatSecondsAgo: Math.round(hb.ageSeconds),
        meaning: "The panel's command timer has stopped, or After Effects is blocked (open dialog, render, long script).",
        restartAttempt: r.detail
      };
    } else {
      panelTimer = `The panel's timer is running (heartbeat ${hb.ageSeconds} s ago), so the command was probably blocked by After Effects itself (open dialog or long task).`;
    }
    return {
      status: "error",
      error: base,
      reason: "The After Effects panel did not pick up the command.",
      panelTimer,
      likelyCauses: [
        "The MCP Bridge Auto panel is closed: open it from Window > mcp-bridge-auto.jsx.",
        "After Effects is busy: a render is running, a dialog is open, or another script is running. Scripts wait until it is free.",
        "Auto-run commands is switched off in the panel."
      ],
      commandStatus: expired ? "expired" : status,
      note: expired
        ? "The command was cancelled (marked expired) so it will not run later by surprise. It is safe to send it again."
        : "The command could not be cancelled and may still run when the panel becomes free."
    };
  }

  if (status === "running") {
    return {
      status: "error",
      error: base,
      reason: "After Effects started the command but it has not finished yet.",
      hint: "It may still finish: check with get-results before sending it again, otherwise it could run twice. Long operations (renders, big exports) can take longer than the wait.",
      commandStatus: status
    };
  }

  if (status === "completed" || status === "error") {
    return {
      status: "error",
      error: base,
      reason: `The panel reports the command as ${status}, but no result reached the server.`,
      hint: "Use get-results to read the last result file. If it is empty, reopen the panel and try again.",
      commandStatus: status
    };
  }

  return {
    status: "error",
    error: base,
    reason: "The command file is missing or unreadable.",
    hint: `Check that ${getAETempDir()} is writable, reopen the panel and try again.`,
    commandStatus: status
  };
}

// Mark a still-pending command as expired so the panel skips it. Returns true if it did.
function expireCommand(commandPath: string, data: any): boolean {
  try {
    const current = JSON.parse(fs.readFileSync(commandPath, "utf8"));
    if (current.status !== "pending" || current.timestamp !== data.timestamp) { return false; }
    current.status = "expired";
    current.expiredAt = new Date().toISOString();
    fs.writeFileSync(commandPath, JSON.stringify(current, null, 2));
    return true;
  } catch {
    return false;
  }
}

// Helper function to write command to file
function writeCommandFile(command: string, args: Record<string, any> = {}): string {
  // Unique id: the panel tags the result with it and only updates the status of this command
  const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const commandFile = path.join(getAETempDir(), 'ae_command.json');
    const commandData = {
      id,
      command,
      args,
      timestamp: new Date().toISOString(),
      status: "pending"  // pending, running, completed, error
    };
    // ASCII only: After Effects guesses the file's encoding from its beginning, so Turkish letters that come
    // after a long list of numbers (keyframes) were read wrongly
    const json = JSON.stringify(commandData, null, 2)
      .replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
    fs.writeFileSync(commandFile, json);
    console.error(`Command "${command}" written to ${commandFile}`);
  } catch (error) {
    console.error("Error writing command file:", error);
  }
  return id;
}

// Helper function to clear the results file to avoid stale cache
function clearResultsFile(): void {
  try {
    const resultFile = path.join(getAETempDir(), 'ae_mcp_result.json');
    
    // Write a placeholder message to indicate the file is being reset
    const resetData = {
      status: "waiting",
      message: "Waiting for new result from After Effects...",
      timestamp: new Date().toISOString()
    };
    
    fs.writeFileSync(resultFile, JSON.stringify(resetData, null, 2));
    console.error(`Results file cleared at ${resultFile}`);
  } catch (error) {
    console.error("Error clearing results file:", error);
  }
}

// Add a resource to expose project compositions
server.resource(
  "compositions",
  "aftereffects://compositions",
  async (uri) => {
    // Queue the command and wait for bridge output (shares the bridge lock with the tools)
    const result = (await queueAndWait("listCompositions", {}, 6000)).content[0].text;

    return {
      contents: [{
        uri: uri.href,
        mimeType: "application/json",
        text: result
      }]
    };
  }
);

// Add a tool for running the bridge commands by name
addTool(
  "run-script",
  "Run one of the bridge commands by its name (see get-help). Most of them change the project; only the get..., list..., inspect... and measure... commands just read. Prefer the dedicated tool when there is one: it checks the parameters.",
  {
    script: z.string().describe("Name of the command, e.g. 'getProjectInfo'"),
    parameters: z.record(z.string(), z.unknown()).optional().describe("Arguments of the command")
  },
  async ({ script, parameters = {} }) => {
    const allowedScripts = [
      "listCompositions", "getProjectInfo", "getLayerInfo", "createComposition",
      "createTextLayer", "createShapeLayer", "createSolidLayer", "setLayerProperties",
      "setLayerKeyframe", "setLayerExpression", "applyEffect", "applyEffectTemplate",
      "bridgeTestEffects", "createCamera", "batchSetLayerProperties", "setCompositionProperties",
      "duplicateLayer", "deleteLayer", "setLayerMask", "listEffects", "deleteEffect",
      "setKeyframeEase", "addToRenderQueue", "saveProject", "batchCommands", "exportFrame",
      "setTextStyle", "listFonts", "setTrackMatte", "setBlendingMode", "precomposeLayers",
      "setParent", "addMarker", "listMarkers", "deleteMarker",
      "addExpressionControl", "setExpression", "inspectLayers", "replaceText", "measureLayers", "deleteProjectItems", "exportContactSheet", "importFootage", "replaceFootage", "replaceLayerSource", "addItemToComp", "duplicateComposition", "getMasks", "addMask", "setKeyframes", "moveLayer", "createNull", "createPathLayer", "trimPaths", "addTextAnimator", "renderPrecheck", "listRenderTemplates"
    ];
    if (!allowedScripts.includes(script)) {
      return {
        content: [{ type: "text" as const, text: `Error: Script "${script}" is not allowed. Allowed scripts are: ${allowedScripts.join(", ")}` }],
        isError: true
      };
    }
    const problems = script === "batchCommands"
      ? batchProblems((parameters as any).commands)
      : commandProblems(script, parameters as Record<string, unknown>);
    if (problems.length) return refused(problems);
    return queueAndWait(script, parameters as Record<string, any>, 30000);
  }
);

// Add a tool to get the results from the last script execution
addTool(
  "get-results",
  "Get results from the last script executed in After Effects",
  {},
  async () => {
    try {
      const result = readResultsFromTempFile();
      return {
        content: [
          {
            type: "text",
            text: result
          }
        ]
      };
    } catch (error) {
      return {
        content: [
          {
            type: "text",
            text: `Error getting results: ${String(error)}`
          }
        ],
        isError: true
      };
    }
  }
);

// Add prompts for common After Effects tasks
server.prompt(
  "list-compositions",
  "List compositions in the current After Effects project",
  () => {
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: "Please list all compositions in the current After Effects project."
        }
      }]
    };
  }
);

server.prompt(
  "analyze-composition",
  {
    compositionName: z.string().describe("Name of the composition to analyze")
  },
  (args) => {
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Please analyze the composition named "${args.compositionName}" in the current After Effects project. Provide details about its duration, frame rate, resolution, and layers.`
        }
      }]
    };
  }
);

// Add a prompt for creating compositions
server.prompt(
  "create-composition",
  "Create a new composition with specified settings",
  () => {
    return {
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `Please create a new composition with custom settings. You can specify parameters like name, width, height, frame rate, etc.`
        }
      }]
    };
  }
);

// Add a tool to provide help and instructions
addTool(
  "get-help",
  "Get help on using the After Effects MCP integration",
  {},
  async () => {
    return {
      content: [
        {
          type: "text",
          text: `# After Effects MCP Integration Help

To use this integration with After Effects, follow these steps:

 1. **Install the scripts in After Effects**
   - Run \`node install-bridge.js\` with administrator privileges
   - This copies the necessary scripts to your After Effects installation

2. **Open After Effects**
   - Launch Adobe After Effects 
   - Open a project that you want to work with

3. **Open the MCP Bridge Auto panel**
   - In After Effects, go to Window > mcp-bridge-auto.jsx
   - The panel will automatically check for commands every few seconds

4. **Run scripts through MCP**
   - Use the \`run-script\` tool to queue a command
   - The Auto panel will detect and run the command automatically
   - Results will be saved to a temp file

5. **Get results through MCP**
   - After a command is executed, use the \`get-results\` tool
   - This will retrieve the results from After Effects

Available scripts:
- getProjectInfo: Information about the current project
- listCompositions: List all compositions in the project
- getLayerInfo: Layers of a composition (compName or compIndex; default the active one): kind, timing, parent, position
- createComposition: Create a new composition
- createTextLayer / createShapeLayer / createSolidLayer / createCamera: New layers (use "create-text-layer", "create-shape-layer", "create-solid-layer", "create-camera")
- createNull / createPathLayer: Null object as a parent; line, curve or free shape, optionally drawn over time (use "create-null", "create-path-layer")
- trimPaths: Draw or erase the lines of a shape layer (use "trim-paths")
- moveLayer: Stacking order of a layer (use "move-layer")
- setKeyframes: All keyframes of a property with their curves in one call (use "set-keyframes")
- setLayerProperties: Position, scale, rotation, opacity, timing, text, visibility, name and lock of a layer (use "set-layer-properties")
- setLayerKeyframe: Set a keyframe for a layer property (Source Text keeps its character styles)
- applyEffect: Apply an effect to a layer
- applyEffectTemplate: Apply a predefined effect template to a layer
- listEffects / deleteEffect: List or remove effects on a layer
- setKeyframeEase: Easy Ease / Ease In / Ease Out / Linear / Hold or a cubic-bezier curve on existing keyframes
- addToRenderQueue: Add a comp to the render queue (optionally render)
- saveProject: Save the project (optionally to a new path)
- batchCommands: Run several commands at once as one undo step (use the "batch" tool)
- exportFrame: Render one frame to PNG and return the image (use the "export-frame" tool)
- setTextStyle / listFonts: Text content, font, size, colors, tracking, leading, justification (use "set-text-style", "list-fonts")
- setTrackMatte: Alpha/luma track matte from another layer (use "set-track-matte")
- setBlendingMode: Layer blending mode (use "set-blending-mode")
- precomposeLayers: Pre-compose layers into a new comp (use "precompose")
- setParent: Parent a layer to another layer or remove the parent (use "set-parent")
- addMarker / listMarkers / deleteMarker: Comp or layer markers (use "add-marker", "list-markers", "delete-marker")
- addExpressionControl: Slider/angle/checkbox/color/point/layer/dropdown controls that can drive properties (use "add-expression-control")
- setExpression: Expression on any property by name or path, with error reporting (use "set-expression")
- inspectLayers: Read-only layer details with text content and precomp timing (use "inspect-layers")
- replaceText: Find text by content in all comps and precomps and replace it (use "replace-text")
- measureLayers: Width, height and position of text or other layers as seen in the comp (use "measure-layers")
- setCompositionProperties: Name, size, frame rate, duration, background color, work area (use "set-composition-properties")
- deleteProjectItems: Delete comps, folders, footage or solids by name or id (use "delete-project-items")
- exportContactSheet: Several evenly spaced frames of a comp in one image (use "export-contact-sheet")
- importFootage / replaceFootage: Import files (also image sequences, layered PSD/AI as comps); point footage to another file (use "import-footage", "replace-footage")
- applyLut: Apply a .cube LUT to layers with Lumetri Color, no file window (use "apply-lut")
- replaceLayerSource / addItemToComp: Swap a layer's source; add a project item to a comp as a layer (use "replace-layer-source", "add-item-to-comp")
- duplicateComposition: Duplicate a comp, optionally with its nested comps (use "duplicate-composition")
- addHandwriting: Write text by hand stroke by stroke (single-line pen, or outlines of any installed font), Turkish included (use "add-handwriting")
- addTextAnimator: Text animator with properties, letter/word/line entrance or exit, or expression selector (use "add-text-animator")
- addMask: Add or change a mask: rectangle, ellipse, polygon, bezier path; mode, feather, keyframes (use "add-mask")
- trackRegion: Track an area of a video layer and pin a null or an image (e.g. a clean label) to it (use "track-region")
- getMasks: Mask paths (vertices, tangents), mode, feather, in layer or comp coordinates (use "get-masks")
- runExtendScript: Run any ExtendScript code; errors come back as JSON instead of a blocking dialog (use "run-extendscript")
- Background render with progress: "render", "render-status", "stop-render" (aerender; renders the saved project; straightAlpha for unmatted alpha)

All tools wait for After Effects and return the result directly; commands run one at a time in the order they were called. get-results is only needed to re-read the last result.

Common effect match names (for apply-effect's effectMatchName; list-effects shows those on a layer):
- Gaussian Blur "ADBE Gaussian Blur 2", Directional Blur "ADBE Motion Blur", Radial Blur "ADBE Radial Blur"
- Brightness & Contrast "ADBE Brightness & Contrast 2", Curves "ADBE CurvesCustom", Levels "ADBE Pro Levels2",
  Hue/Saturation "ADBE HUE SATURATION", Exposure "ADBE Exposure2", Vibrance "ADBE Vibrance"
- Glow "ADBE Glo2", Drop Shadow "ADBE Drop Shadow", Fractal Noise "ADBE Fractal Noise", Fill "ADBE Fill",
  Tint "ADBE Tint", CC Light Sweep "CC Light Sweep"

Effect Templates:
- gaussian-blur: Simple Gaussian blur effect
- directional-blur: Motion blur in a specific direction
- color-balance: Adjust hue, lightness, and saturation
- brightness-contrast: Basic brightness and contrast adjustment
- curves: Advanced color adjustment using curves
- glow: Add a glow effect to elements
- drop-shadow: Add a customizable drop shadow
- cinematic-look: Combination of effects for a cinematic appearance
- text-pop: Effects to make text stand out (glow and shadow)

Note: The auto-running panel can be left open in After Effects to continuously listen for commands from external applications.`
        }
      ]
    };
  }
);

// Add a tool specifically for creating compositions
addTool(
  "create-composition",
  "Create a new composition in After Effects with specified parameters",
  {
    name: z.string().describe("Name of the composition"),
    width: z.number().int().positive().describe("Width of the composition in pixels"),
    height: z.number().int().positive().describe("Height of the composition in pixels"),
    pixelAspect: z.number().positive().optional().describe("Pixel aspect ratio (default: 1.0)"),
    duration: z.number().positive().optional().describe("Duration in seconds (default: 10.0)"),
    frameRate: z.number().positive().optional().describe("Frame rate in frames per second (default: 30.0)"),
    backgroundColor: z.object({
      r: z.number().int().min(0).max(255),
      g: z.number().int().min(0).max(255),
      b: z.number().int().min(0).max(255)
    }).optional().describe("Background color of the composition (RGB values 0-255)")
  },
  async (params) => queueAndWait("createComposition", params)
);

// --- BEGIN NEW TOOLS --- 

// Composition and layer targets shared by most tools. compName is safer than compIndex: the project
// panel is sorted by name, so indices shift when items are added.
const compTarget = {
  compIndex: z.number().int().positive().optional().describe("1-based index of the composition in the project panel. Prefer compName: indices shift when items are added. Omit both for the active composition."),
  compName: z.string().optional().describe("Composition name. Omit to use compIndex or the active composition.")
};
const layerTarget = {
  layerIndex: z.number().int().positive().optional().describe("1-based layer index (use this or layerName)."),
  layerName: z.string().optional().describe("Layer name (use this or layerIndex).")
};
const LayerIdentifierSchema = { ...compTarget, ...layerTarget };

// --- New layers ---
const colorSchema = (what: string) => z.array(z.number().min(0).max(1)).length(3).optional().describe(`${what} [r, g, b], each 0-1`);
const newLayerTiming = {
  startTime: z.number().optional().describe("Layer start in seconds (default 0)."),
  duration: z.number().positive().optional().describe("Length in seconds (default: to the end of the composition).")
};
const newLayerPosition = z.array(z.number()).min(2).max(3).optional().describe("Position [x, y] in comp pixels (default: the center).");

addTool(
  "create-text-layer",
  "Create a text layer on top of a composition. Starts from a plain style, not from what the Character panel was last set to; use set-text-style afterwards for tracking, stroke, leading or mixed styles.",
  {
    ...compTarget,
    text: z.string().min(1).describe("The text; \\n starts a new line."),
    name: z.string().min(1).optional().describe("Layer name (default: the text)."),
    position: newLayerPosition,
    fontSize: z.number().positive().optional().describe("Font size in pixels (default 72)."),
    fontFamily: z.string().min(1).optional().describe("PostScript name ('ArialMT', 'Montserrat-Bold') or family name ('Arial', its Regular style). Default ArialMT. A font that is not installed is an error; list-fonts finds names."),
    color: colorSchema("Text color (default white)"),
    alignment: z.enum(["left", "center", "right"]).optional().describe("Paragraph alignment; position is this point of the text's baseline (default center)."),
    ...newLayerTiming
  },
  async (params) => queueAndWait("createTextLayer", params)
);

addTool(
  "create-shape-layer",
  "Create a shape layer with one rectangle, ellipse, polygon or star on top of a composition.",
  {
    ...compTarget,
    shapeType: z.enum(["rectangle", "ellipse", "polygon", "star"]).default("rectangle").describe("Kind of shape."),
    name: z.string().min(1).optional().describe("Layer name (default 'Shape Layer')."),
    size: z.array(z.number().positive()).length(2).optional().describe("[width, height] in pixels (default [200, 200]). Polygon and star use the width as their diameter."),
    points: z.number().int().min(3).max(100).optional().describe("Corners of a polygon or points of a star (default 5)."),
    position: newLayerPosition,
    fillColor: colorSchema("Fill color (default red)"),
    strokeColor: colorSchema("Outline color (default black); needs strokeWidth"),
    strokeWidth: z.number().min(0).optional().describe("Outline width in pixels (default 0 = no outline)."),
    ...newLayerTiming
  },
  async (params) => queueAndWait("createShapeLayer", params)
);

addTool(
  "create-solid-layer",
  "Create a solid (e.g. a background) or an adjustment layer on top of a composition.",
  {
    ...compTarget,
    name: z.string().min(1).optional().describe("Layer name (default 'Solid Layer')."),
    color: colorSchema("Solid color (default white); not used for an adjustment layer"),
    size: z.array(z.number().int().min(1).max(30000)).length(2).optional().describe("[width, height] in pixels (default: the composition's size)."),
    position: newLayerPosition,
    isAdjustment: z.boolean().optional().describe("Make it an adjustment layer: its effects apply to all layers below."),
    ...newLayerTiming
  },
  async (params) => queueAndWait("createSolidLayer", params)
);

addTool(
  "create-camera",
  "Create a camera in a composition. Only 3D layers react to it (set-layer-properties threeDLayer: true). By default it stands in front of the center at the distance of its zoom, so layers at z 0 keep their size.",
  {
    ...compTarget,
    name: z.string().min(1).optional().describe("Layer name (default 'Camera')."),
    zoom: z.number().positive().optional().describe("Zoom in pixels; higher is a longer lens (default 1777.78)."),
    position: z.array(z.number()).length(3).optional().describe("[x, y, z] (default: center, z = -zoom)."),
    pointOfInterest: z.array(z.number()).length(3).optional().describe("[x, y, z] the camera looks at (default the center at z 0); not for a one-node camera."),
    oneNode: z.boolean().optional().describe("One-node camera: no point of interest, aimed with its rotation (default false).")
  },
  async (params) => queueAndWait("createCamera", params)
);

// --- Keyframes, nulls, paths ---
const bezierCurve = z.array(z.number()).length(4);
const ease = z.union([z.enum(["linear", "hold", "easyEase", "accelerate", "decelerate", "inOut"]), bezierCurve]);
const points2d = z.array(z.array(z.number()).length(2));
const trimAnimation = z.strictObject({
  startTime: z.number().min(0).optional().describe("Seconds (default 0)."),
  duration: z.number().positive().describe("Seconds."),
  direction: z.enum(["draw", "erase"]).optional().describe("draw (default): the line appears. erase: it disappears."),
  from: z.enum(["start", "end", "center"]).optional().describe("Where it begins: the first point (default), the last point, or the middle outwards (erase: towards the middle)."),
  ease: ease.optional().describe("Default easyEase; or a curve [x1, y1, x2, y2].")
});

addTool(
  "set-keyframes",
  "Animate one property in one call: all its keyframes with the curve of each movement. Works on transform, effect, mask, text and shape properties by name or path. By default the keyframes replace the ones the property had. If anything fails, nothing is changed. To animate several properties as one undo step, put several setKeyframes commands in batch.",
  {
    ...LayerIdentifierSchema,
    propertyName: z.string().min(1).describe("'Position', 'Scale', 'Rotation', 'Opacity', 'Anchor Point', or a path like 'Effects/Gaussian Blur/Blurriness' or 'Contents/Path/Contents/Path/Path'."),
    keyframes: z.array(z.strictObject({
      time: z.number().optional().describe("Seconds (or use frame)."),
      frame: z.number().int().optional().describe("Frame number, from 0 (or use time)."),
      value: z.unknown().describe("Number, [x, y], color [r, g, b, 1] 0-1, text, or a path {vertices, inTangents, outTangents, closed}."),
      ease: ease.optional().describe("Movement from this keyframe to the next one (default: the ease of the call).")
    })).min(1).max(500),
    ease: ease.optional().describe("Movement between keyframes that have no ease of their own: linear (default), hold, easyEase, accelerate (slow start, for exits), decelerate (fast start and long settle, for entrances), inOut (heavy, for cameras), or a cubic-bezier [x1, y1, x2, y2]."),
    replace: z.boolean().optional().describe("Remove the property's other keyframes (default true). false adds to them."),
    smoothPath: z.boolean().optional().describe("Position: round the motion path through the points (default false: straight lines).")
  },
  async (params) => queueAndWait("setKeyframes", params, 30000)
);

addTool(
  "move-layer",
  "Change the stacking order of a layer: to the top or bottom, to an index, or directly above or below another layer. Returns the new order; layer indices change.",
  {
    ...LayerIdentifierSchema,
    to: z.enum(["top", "bottom"]).optional(),
    toIndex: z.number().int().positive().optional().describe("New layer index (1 = top)."),
    aboveLayer: z.string().min(1).optional().describe("Name of the layer it goes directly above."),
    belowLayer: z.string().min(1).optional().describe("Name of the layer it goes directly below.")
  },
  async (params) => queueAndWait("moveLayer", params)
);

addTool(
  "create-null",
  "Create a null object, optionally as the parent of other layers, to move, scale or turn them together or to carry expression controls. The layers stay where they are.",
  {
    ...compTarget,
    name: z.string().min(1).optional().describe("Layer name (default 'Null')."),
    position: newLayerPosition,
    threeDLayer: z.boolean().optional().describe("3D null, e.g. to move a camera or 3D layers."),
    childLayerNames: z.array(z.string()).optional().describe("Layers to parent to the null, by name."),
    childLayerIndices: z.array(z.number().int().positive()).optional().describe("Layers to parent to the null, by index (before the null is added)."),
    ...newLayerTiming
  },
  async (params) => queueAndWait("createNull", params)
);

addTool(
  "create-path-layer",
  "Draw a line, curve or free shape as a shape layer, and optionally animate it being drawn (Trim Paths). Points are composition pixels. For rectangles, ellipses, polygons and stars use create-shape-layer.",
  {
    ...compTarget,
    points: points2d.min(2).describe("[[x, y], ...] in comp pixels; two points make a straight line."),
    smooth: z.boolean().optional().describe("Round the line through the points (default false: straight segments)."),
    inTangents: points2d.optional().describe("Bezier handle before each point, relative to it."),
    outTangents: points2d.optional().describe("Bezier handle after each point, relative to it."),
    closed: z.boolean().optional().describe("Join the last point to the first (default false)."),
    name: z.string().min(1).optional().describe("Layer name (default 'Path')."),
    strokeColor: colorSchema("Line color (default white)"),
    strokeWidth: z.number().min(0).optional().describe("Line width in pixels (default 4; 0 = no line)."),
    lineCap: z.enum(["butt", "round", "projecting"]).optional().describe("Line ends (default butt)."),
    lineJoin: z.enum(["miter", "round", "bevel"]).optional().describe("Corners (default miter)."),
    dash: z.array(z.number().positive()).min(1).max(2).optional().describe("Dashed line: [dash, gap] in pixels."),
    fillColor: colorSchema("Fill color (default no fill)"),
    animate: trimAnimation.optional().describe("Draw or erase the line over time."),
    ...newLayerTiming
  },
  async (params) => queueAndWait("createPathLayer", params)
);

addTool(
  "trim-paths",
  "Add Trim Paths to a shape layer, or change the one it has: show part of its lines, or animate them being drawn or erased. Replaces earlier keyframes of Start and End.",
  {
    ...LayerIdentifierSchema,
    groupName: z.string().min(1).optional().describe("Only this shape group (default: everything on the layer)."),
    start: z.number().min(0).max(100).optional().describe("Start in percent of the path (default 0)."),
    end: z.number().min(0).max(100).optional().describe("End in percent of the path (default 100)."),
    offset: z.number().optional().describe("Offset in degrees."),
    multipleShapes: z.enum(["simultaneously", "individually"]).optional().describe("Trim several paths together or one after the other (default simultaneously)."),
    animate: trimAnimation.optional().describe("Animate between start and end.")
  },
  async (params) => queueAndWait("trimPaths", params)
);

// Zod schema for keyframe value (more specific types might be needed depending on property)
// Using z.any() for flexibility, but can be refined (e.g., z.array(z.number()) for position/scale)
const KeyframeValueSchema = z.unknown().describe("The value for the keyframe (e.g., [x,y] for Position, [w,h] for Scale, angle for Rotation, percentage for Opacity)");

// Tool for setting a layer keyframe
addTool(
  "setLayerKeyframe", // Corresponds to the function name in ExtendScript
  "Set a keyframe for a specific layer property at a given time.",
  {
    ...LayerIdentifierSchema, // Reuse common identifiers
    propertyName: z.string().describe("Name of the property to keyframe (e.g., 'Position', 'Scale', 'Rotation', 'Opacity')."),
    timeInSeconds: z.number().describe("The time (in seconds) for the keyframe."),
    value: KeyframeValueSchema
  },
  async (parameters) => queueAndWait("setLayerKeyframe", parameters)
);

// --- END NEW TOOLS --- 

// --- END NEW TESTING TOOL --- 

// --- BEGIN NEW EFFECTS TOOLS ---

// Add a tool for applying effects to layers
addTool(
  "apply-effect",
  "Apply an effect to a layer in After Effects",
  {
    ...compTarget,
    ...layerTarget,
    effectName: z.string().optional().describe("Display name of the effect to apply (e.g., 'Gaussian Blur')."),
    effectMatchName: z.string().optional().describe("After Effects internal name for the effect (more reliable, e.g., 'ADBE Gaussian Blur 2')."),
    effectCategory: z.string().optional().describe("Optional category for filtering effects."),
    presetPath: z.string().optional().describe("Optional path to an effect preset file (.ffx). It goes only to this layer; the selection in After Effects is kept."),
    effectSettings: z.record(z.string(), z.unknown()).optional().describe("Optional parameters for the effect (e.g., { 'Blurriness': 25 }).")
  },
  async (parameters) => queueAndWait("applyEffect", parameters)
);

// Add a tool for applying effect templates
addTool(
  "apply-effect-template",
  "Apply a predefined effect template to a layer in After Effects",
  {
    ...compTarget,
    ...layerTarget,
    templateName: z.enum([
      "gaussian-blur", 
      "directional-blur", 
      "color-balance", 
      "brightness-contrast",
      "curves",
      "glow",
      "drop-shadow",
      "cinematic-look",
      "text-pop"
    ]).describe("Name of the effect template to apply."),
    customSettings: z.record(z.string(), z.unknown()).optional().describe("Optional settings instead of the defaults. gaussian-blur: blurriness; directional-blur: direction, length; color-balance: hue, lightness, saturation; brightness-contrast: brightness, contrast; glow: threshold (percent), radius, intensity; drop-shadow: color [r,g,b,1] 0-1, opacity (percent), direction, distance, softness. The others take none.")
  },
  async (parameters) => queueAndWait("applyEffectTemplate", parameters)
);

// --- END NEW EFFECTS TOOLS ---

// ===================== Added tools (Claude) =====================

// The bridge uses a single command file and a single result file, so only one command may be
// in flight at a time. Every caller goes through this lock; parallel tool calls run in order.
let bridgeQueue: Promise<unknown> = Promise.resolve();
function withBridgeLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = bridgeQueue.then(fn, fn);
  bridgeQueue = run.catch(() => undefined);
  return run;
}

// Queue a command, wait for After Effects to answer, and return the result directly
async function queueAndWait(command: string, args: Record<string, any>, timeoutMs: number = 15000) {
  let recoveryNote: string | null = null;
  const result = await withBridgeLock(async () => {
    lastRecoveryNote = null;
    ensurePanelAlive();
    recoveryNote = lastRecoveryNote;
    clearResultsFile();
    const id = writeCommandFile(command, args);
    return waitForBridgeResult(command, timeoutMs, 10, id);
  });
  const versionNote = panelVersionNote();
  let isError = false;
  try {
    const parsed = JSON.parse(result);
    isError = parsed.status === "error" || parsed.success === false || parsed.error !== undefined;
  } catch {
    // leave as text
  }
  for (const note of [recoveryNote, versionNote]) if (note) pendingNotes.push(note);
  return {
    content: [{ type: "text" as const, text: result }],
    isError
  };
}

addTool(
  "delete-layer",
  "Delete a layer from a composition. Waits for the result.",
  { ...compTarget, ...layerTarget },
  async (params) => queueAndWait("deleteLayer", params)
);

addTool(
  "duplicate-layer",
  "Duplicate a layer, optionally renaming the copy. Waits for the result.",
  { ...compTarget, ...layerTarget, newName: z.string().optional().describe("Optional name for the duplicate.") },
  async (params) => queueAndWait("duplicateLayer", params)
);

addTool(
  "list-effects",
  "List the effects applied to a layer (index, name, matchName). Waits for the result.",
  { ...compTarget, ...layerTarget },
  async (params) => queueAndWait("listEffects", params)
);

addTool(
  "delete-effect",
  "Remove an effect from a layer by its index or name. Waits for the result.",
  {
    ...compTarget,
    ...layerTarget,
    effectIndex: z.number().int().positive().optional().describe("1-based index of the effect on the layer."),
    effectName: z.string().optional().describe("Effect name as shown in the Effect Controls panel (e.g. 'Drop Shadow 2').")
  },
  async (params) => queueAndWait("deleteEffect", params)
);

addTool(
  "set-keyframe-ease",
  "Change how a property moves between its existing keyframes: Easy Ease, Ease In, Ease Out, Linear, Hold (no movement until the next key), or any cubic-bezier curve with bezier, e.g. [0.16, 1, 0.3, 1] for a fast start with a long settle. To set keyframes and their curves together use set-keyframes.",
  {
    ...compTarget,
    ...layerTarget,
    propertyName: z.string().describe("Property name ('Position', 'Scale', 'Opacity', 'Rotation'...) or a path like 'Effects/Drop Shadow/Opacity'."),
    easeType: z.enum(["easyEase", "easeIn", "easeOut", "linear", "hold"]).default("easyEase").describe("Type of easing."),
    bezier: bezierCurve.optional().describe("Curve [x1, y1, x2, y2] as in CSS cubic-bezier, for the movement from each chosen keyframe to the next one. Used instead of easeType and influence."),
    influence: z.number().min(0.1).max(100).optional().describe("Ease influence in percent (default 33.33; higher = smoother)."),
    keyIndices: z.array(z.number().int().positive()).optional().describe("1-based keyframe indices to change. Omit for all keyframes.")
  },
  async (params) => queueAndWait("setKeyframeEase", params)
);

const rgb = z.array(z.number().min(0).max(255)).length(3).describe("[r, g, b] in 0-1 (or 0-255).");

addTool(
  "set-text-style",
  "Change the text and style of a text layer: content, font, size, fill and stroke color, tracking, leading, justification, caps and faux bold/italic. Only the fields you pass are changed; with no fields it only reads the current style. Style fields can apply to part of the text (characterStart/characterEnd or matchText, AE 24.3+). When the text changes, mixed character styles are kept (word by word when the word count stays the same). If Source Text has keyframes, all of them get the change. Returns the style After Effects actually applied (styleRuns lists each style part), and warns if the font was substituted.",
  {
    ...compTarget,
    ...layerTarget,
    text: z.string().optional().describe("New text content. Use \\r for a line break."),
    font: z.string().optional().describe("PostScript font name, e.g. 'Montserrat-Bold'. Use list-fonts to find it."),
    fontFamily: z.string().optional().describe("Font family, e.g. 'Montserrat' (with fontStyle). Ignored when font is given."),
    fontStyle: z.string().optional().describe("Font style with fontFamily, e.g. 'Bold', 'SemiBold Italic' (default 'Regular')."),
    fontSize: z.number().positive().optional().describe("Font size in pixels."),
    fillColor: rgb.optional(),
    strokeColor: rgb.optional(),
    strokeWidth: z.number().min(0).optional().describe("Stroke width in pixels; 0 removes the stroke."),
    strokeOverFill: z.boolean().optional().describe("Draw the stroke over the fill."),
    tracking: z.number().optional().describe("Tracking (letter spacing) in thousandths of an em, e.g. 50 or -20."),
    leading: z.number().min(0).optional().describe("Line spacing in pixels; 0 = auto."),
    justification: z.enum(["left", "center", "right"]).optional(),
    allCaps: z.boolean().optional(),
    smallCaps: z.boolean().optional(),
    fauxBold: z.boolean().optional(),
    fauxItalic: z.boolean().optional(),
    baselineShift: z.number().optional().describe("Baseline shift in pixels."),
    characterStart: z.number().int().min(0).optional().describe("Apply the style fields only from this character (0-based, AE 24.3+). Justification and strokeOverFill always apply to the whole text."),
    characterEnd: z.number().int().min(1).optional().describe("Apply the style fields only up to this character (exclusive). Default: the end of the text."),
    matchText: z.string().optional().describe("Apply the style fields only to every occurrence of this text (case-sensitive, AE 24.3+), e.g. '9' to color just the number.")
  },
  async (params) => queueAndWait("setTextStyle", params)
);

addTool(
  "list-fonts",
  "Search the fonts installed for After Effects (needs AE 24.0+). Returns family, style and the PostScript name to pass to set-text-style.",
  {
    query: z.string().optional().describe("Text to match in the family, style or PostScript name (case-insensitive), e.g. 'montserrat' or 'bold'."),
    limit: z.number().int().min(1).max(500).default(50).describe("Maximum fonts to return (default 50).")
  },
  async (params) => queueAndWait("listFonts", params, 30000)
);

addTool(
  "set-track-matte",
  "Use another layer as the track matte of a layer (alpha, alpha inverted, luma, luma inverted), or remove it with matteType 'none'. On AE 2023+ the matte can be anywhere in the comp; on older versions it must sit directly above the target. The matte layer's video is turned off unless hideMatte is false; when a matte is removed or replaced, the old matte layer's video is turned back on (unless another layer still uses it as a matte, or restoreMatte is false).",
  {
    ...compTarget,
    ...layerTarget,
    matteLayerIndex: z.number().int().positive().optional().describe("1-based index of the matte layer (use this or matteLayerName)."),
    matteLayerName: z.string().optional().describe("Name of the matte layer (use this or matteLayerIndex)."),
    matteType: z.enum(["alpha", "alphaInverted", "luma", "lumaInverted", "none"]).default("alpha").describe("Matte type; 'none' removes the track matte."),
    hideMatte: z.boolean().default(true).describe("Turn off the matte layer's video so only its shape is used (default true)."),
    restoreMatte: z.boolean().default(true).describe("When the matte is removed or replaced, turn the previous matte layer's video back on (default true).")
  },
  async (params) => queueAndWait("setTrackMatte", params)
);

const blendModes = [
  "normal", "dissolve", "dancingDissolve",
  "darken", "multiply", "colorBurn", "classicColorBurn", "linearBurn", "darkerColor",
  "add", "lighten", "screen", "colorDodge", "classicColorDodge", "linearDodge", "lighterColor",
  "overlay", "softLight", "hardLight", "linearLight", "vividLight", "pinLight", "hardMix",
  "difference", "classicDifference", "exclusion", "subtract", "divide",
  "hue", "saturation", "color", "luminosity",
  "stencilAlpha", "stencilLuma", "silhouetteAlpha", "silhouetteLuma", "alphaAdd", "luminescentPremul"
] as const;

addTool(
  "set-blending-mode",
  "Set the blending mode (Mode column) of a layer, e.g. screen, add, multiply, overlay, softLight. Returns the previous and the new mode.",
  {
    ...compTarget,
    ...layerTarget,
    mode: z.enum(blendModes).describe("Blending mode.")
  },
  async (params) => queueAndWait("setBlendingMode", params)
);

addTool(
  "precompose",
  "Move layers of a composition into a new composition (Layer > Pre-compose). Returns the new comp (with its compIndex for other tools) and the precomp layer that replaces them. Layer indices in the parent comp change afterwards.",
  {
    ...compTarget,
    layerIndices: z.array(z.number().int().positive()).optional().describe("1-based indices of the layers to precompose."),
    layerNames: z.array(z.string()).optional().describe("Names of the layers to precompose (can be combined with layerIndices)."),
    name: z.string().optional().describe("Name of the new composition. Default: '<layer> Comp' for one layer, otherwise 'Precomp'."),
    moveAllAttributes: z.boolean().default(true).describe("Move effects, masks and keyframes into the new comp (default true). false keeps them on the precomp layer and only works with a single layer.")
  },
  async (params) => queueAndWait("precomposeLayers", params)
);

addTool(
  "set-parent",
  "Parent a layer to another layer (like the pick whip), or remove its parent. By default the layer stays where it is on screen; refuses loops. Returns the position before and after (positions of parented layers are relative to the parent).",
  {
    ...compTarget,
    ...layerTarget,
    parentLayerIndex: z.number().int().positive().optional().describe("1-based index of the new parent layer."),
    parentLayerName: z.string().optional().describe("Name of the new parent layer."),
    unparent: z.boolean().optional().describe("Remove the parent (also done when no parent is given)."),
    keepTransform: z.boolean().default(true).describe("Keep the layer where it is on screen (default true). false keeps its transform values, so it jumps relative to the parent.")
  },
  async (params) => queueAndWait("setParent", params)
);

const markerTarget = {
  ...compTarget,
  layerIndex: z.number().int().positive().optional().describe("1-based layer index for a layer marker. Omit layerIndex and layerName for a composition marker (AE 2023+)."),
  layerName: z.string().optional().describe("Layer name for a layer marker. Omit layerIndex and layerName for a composition marker (AE 2023+).")
};

addTool(
  "add-marker",
  "Add a marker to a composition (no layer given, AE 2023+) or to a layer, with a comment, duration and label color. A marker already at that time is replaced.",
  {
    ...markerTarget,
    time: z.number().min(0).optional().describe("Time in seconds. Default: the current time indicator."),
    comment: z.string().optional().describe("Marker comment (text shown on the marker)."),
    duration: z.number().min(0).optional().describe("Marker duration in seconds (0 = a single point)."),
    label: z.number().int().min(0).max(16).optional().describe("Label color 0-16 (0 = none, as in the Label menu)."),
    chapter: z.string().optional().describe("Chapter name."),
    url: z.string().optional().describe("Web link."),
    protectedRegion: z.boolean().optional().describe("Make it a protected region (comp markers with a duration).")
  },
  async (params) => queueAndWait("addMarker", params)
);

addTool(
  "list-markers",
  "List the markers of a composition (no layer given, AE 2023+) or of a layer: index, time, frame, comment, duration and label.",
  markerTarget,
  async (params) => queueAndWait("listMarkers", params)
);

addTool(
  "delete-marker",
  "Remove markers from a composition (no layer given, AE 2023+) or a layer, by index, time, exact comment, or all.",
  {
    ...markerTarget,
    markerIndex: z.number().int().positive().optional().describe("1-based marker index (from list-markers)."),
    time: z.number().min(0).optional().describe("Time in seconds; removes the marker on that frame."),
    comment: z.string().optional().describe("Removes every marker with exactly this comment."),
    all: z.boolean().optional().describe("Remove all markers.")
  },
  async (params) => queueAndWait("deleteMarker", params)
);

addTool(
  "add-expression-control",
  "Add an expression control effect (slider, angle, checkbox, color, point, point3d, layer, dropdown) to a layer, or update its value if a control with that name already exists. Optionally drive properties on this or other layers with it in the same call. Returns the expression reference to use, e.g. effect(\"Speed\")(1), and any expression errors.",
  {
    ...compTarget,
    ...layerTarget,
    type: z.enum(["slider", "angle", "checkbox", "color", "point", "point3d", "layer", "dropdown"]).default("slider").describe("Control type."),
    name: z.string().optional().describe("Effect name, e.g. 'Speed' (default: the control's own name, e.g. 'Slider Control')."),
    value: z.union([z.number(), z.boolean(), z.string(), z.array(z.number())]).optional().describe("Value: number (slider, angle; dropdown item 1-based), boolean (checkbox), [r,g,b] 0-1 or 0-255 (color), [x,y] (point), [x,y,z] (point3d), layer index or name (layer)."),
    items: z.array(z.string()).min(1).optional().describe("Dropdown menu entries (AE 17.0.1+)."),
    drive: z.array(z.object({
      layerIndex: z.number().int().positive().optional().describe("Layer whose property is driven (default: the control's layer)."),
      layerName: z.string().optional().describe("Layer whose property is driven (default: the control's layer)."),
      propertyName: z.string().describe("Property to drive: 'Rotation', 'Opacity', 'Scale'... or a path like 'Effects/Glow/Glow Radius'."),
      expression: z.string().optional().describe("Expression to set; {ctrl} is replaced by the control reference, e.g. 'time * {ctrl}' or '[{ctrl}, {ctrl}]'. Default: the reference alone.")
    })).optional().describe("Properties to link to this control.")
  },
  async (params) => queueAndWait("addExpressionControl", params)
);

addTool(
  "set-expression",
  "Set or remove (empty string) an expression on any layer property, found by name or by path like 'Effects/Glow/Glow Radius'. Evaluates it and returns After Effects' expression error, if any, plus the resulting value.",
  {
    ...compTarget,
    ...layerTarget,
    propertyName: z.string().describe("Property name ('Position', 'Rotation', 'Opacity'...) or a path such as 'Effects/Glow/Glow Radius' or 'Text/Source Text'."),
    expression: z.string().describe("Expression code; an empty string removes the expression.")
  },
  async (params) => queueAndWait("setExpression", params)
);

addTool(
  "inspect-layers",
  "Read-only: list a composition's layers with kind (text, precomp, shape, solid, null...), timing (startTime, in/out), parent and track matte. Text layers include their text, font, Source Text keyframes and expression; precomp layers include their source comp and, with depth, its layers. Works on any comp, not only the active one.",
  {
    ...compTarget,
    layerIndex: z.number().int().positive().optional().describe("Inspect only this layer (1-based)."),
    layerName: z.string().optional().describe("Inspect only this layer."),
    depth: z.number().int().min(0).max(3).default(0).describe("How many precomp levels to open (default 0)."),
    textOnly: z.boolean().optional().describe("Keep only text layers and the precomps that lead to them.")
  },
  async (params) => queueAndWait("inspectLayers", params, 30000)
);

addTool(
  "set-layer-properties",
  "Change a layer: name, lock, visibility, position, scale, rotation, opacity, anchor point, 3D, motion blur, start time, in and out point, and for text layers the text, font, size and fill color. Only the fields you pass change. A locked layer is refused unless locked: false is passed (then it is unlocked and changed); locked: true locks it after the other changes. Warns about unknown fields and duplicate layer names.",
  {
    ...compTarget,
    ...layerTarget,
    name: z.string().min(1).optional().describe("New layer name."),
    locked: z.boolean().optional().describe("Lock (true) or unlock (false) the layer."),
    enabled: z.boolean().optional().describe("Show (true) or hide (false) the layer (eye switch)."),
    position: z.array(z.number()).min(2).max(3).optional().describe("[x, y] or [x, y, z]. Removes existing Position keyframes."),
    scale: z.array(z.number()).min(2).max(3).optional().describe("[x, y] or [x, y, z] in percent."),
    rotation: z.number().optional().describe("Rotation in degrees (Z rotation for 3D layers)."),
    opacity: z.number().min(0).max(100).optional(),
    threeDLayer: z.boolean().optional(),
    startTime: z.number().optional().describe("Layer start time in seconds."),
    duration: z.number().positive().optional().describe("Sets the out point to start time + duration."),
    inPoint: z.number().optional().describe("In point in seconds: trims the start of the layer, its content and out point stay where they are (startTime moves the whole layer)."),
    outPoint: z.number().optional().describe("Out point in seconds (instead of duration)."),
    motionBlur: z.boolean().optional().describe("Motion blur switch of the layer. It shows only when the composition has motion blur on too (set-composition-properties)."),
    anchorPoint: z.union([
      z.enum(["center", "top", "bottom", "left", "right", "topLeft", "topRight", "bottomLeft", "bottomRight"]),
      z.array(z.number()).min(2).max(3)
    ]).optional().describe("Pivot of scale and rotation: a place on the visible content, or [x, y] in layer coordinates. Removes Anchor Point keyframes."),
    keepPosition: z.boolean().optional().describe("With anchorPoint: move the layer so it stays where it is on screen (default true, unless position is given)."),
    text: z.string().optional().describe("Text layers: new text (use replace-text to find text by content)."),
    fontFamily: z.string().optional().describe("Text layers: PostScript font name (set-text-style checks the font is installed)."),
    fontSize: z.number().positive().optional(),
    fillColor: z.array(z.number()).length(3).optional().describe("Text layers: [r, g, b] in 0-1.")
  },
  async (params) => queueAndWait("setLayerProperties", params)
);

addTool(
  "replace-text",
  "Find text layers by their content, in the whole project or in one composition and the precomps inside it, and replace the text (static value and every Source Text keyframe). Use dryRun first to see what would change. Mixed character styles are kept: unchanged characters keep their style and the new text takes the style of the text it replaces. Reports where each match is, which comps use that comp, and layers renamed.",
  {
    find: z.string().min(1).describe("Text to look for, e.g. 'Parex'."),
    replace: z.string().describe("New text; an empty string deletes the found text."),
    match: z.enum(["contains", "exact"]).default("contains").describe("contains: replace every occurrence inside texts. exact: only texts that are exactly 'find'."),
    caseSensitive: z.boolean().default(true).describe("Match upper/lower case exactly (default true)."),
    ...compTarget,
    includeDisabled: z.boolean().default(true).describe("Also change text layers that are turned off (default true)."),
    renameLayers: z.boolean().default(true).describe("Rename a layer whose name equals its old text (default true)."),
    force: z.boolean().optional().describe("No longer needed: mixed character styles are now kept."),
    dryRun: z.boolean().optional().describe("Only list what would change.")
  },
  async (params) => queueAndWait("replaceText", params, 60000)
);

addTool(
  "measure-layers",
  "Measure the real size and position of text (or any) layers as they appear in the composition: left, right, top, bottom, width, height and center in comp pixels, with parents, scale and rotation applied. A precomp layer is measured by its visible content (e.g. the text inside it), not its frame. With several layers it also gives the left-to-right gaps and the combined box, e.g. to close the space between two words or center them. Read-only (uses a temporary helper effect that is removed again).",
  {
    ...compTarget,
    ...layerTarget,
    layerIndices: z.array(z.number().int().positive()).optional().describe("Several layers by index."),
    layerNames: z.array(z.string()).optional().describe("Several layers by name."),
    timeInSeconds: z.number().min(0).optional().describe("Time to measure at (default: current time). Text and animation can change size over time."),
    includeExtents: z.boolean().optional().describe("Include stroke, shadow and similar extents (default false)."),
    precompContent: z.boolean().default(true).describe("Measure a precomp layer by its visible content (default true); false measures its frame."),
    precompTextOnly: z.boolean().optional().describe("Inside precomps, measure only text layers.")
  },
  async (params) => queueAndWait("measureLayers", params, 30000)
);

addTool(
  "run-extendscript",
  "Run ExtendScript code in After Effects safely, for anything no other tool covers (import or replace footage, duplicate comps, read mask points...). The code is the body of a function: use `return` to send a value back (plain values, arrays and objects; After Effects objects come back as {type, name, id}). `log(...)` collects messages. Build text with `str(x)` instead of `'...' + x` when x may be an Error or an array (e.g. `str(e)` in a catch, `str(prop.keyValue(1))`): plain concatenation of those can stop the script or open a dialog even inside try/catch. Errors never open After Effects' 'Unable to execute script' dialog (which blocks AE and the MCP until someone clicks OK): they come back as JSON with the message and the line number in your code; syntax errors are reported before anything runs. alert/confirm/prompt are replaced so they cannot open dialogs, After Effects' own warning dialogs are suppressed (suppressDialogs), and all changes are one Undo step. Known traps: after `addProperty` on a group, references taken earlier from that group are invalid ('Object is invalid'), so fetch them again; removing the last Time Remap keyframe with `removeKey` hides the property ('property is hidden'), so add the new keyframe first; setting `inPoint` also moves `outPoint`, and `timeRemapEnabled = true` can leave it too long, so set `outPoint` last and check it. Variables stay local. Prefer the dedicated tools when one exists. Waits for the result.",
  {
    code: z.string().min(1).describe("ExtendScript code (function body). Example: 'var c = app.project.activeItem; return { name: c.name, layers: c.numLayers };'"),
    undoName: z.string().optional().describe("Name of the Undo step (default 'MCP script')."),
    suppressDialogs: z.boolean().optional().describe("Suppress After Effects' own warning dialogs while the code runs (default true)."),
    timeoutSeconds: z.number().int().min(5).max(600).optional().describe("How long to wait for the result (default 60).")
  },
  async ({ code, undoName, suppressDialogs, timeoutSeconds }) =>
    queueAndWait("runExtendScript", { code, undoName, suppressDialogs }, (timeoutSeconds ?? 60) * 1000)
);

const itemById = z.number().int().positive().optional();

addTool(
  "apply-lut",
  "Apply a .cube LUT file to one or more layers with Lumetri Color, without the file window that blocks scripts. The LUT is stored inside the effect (as when it is chosen by hand), so the project keeps working if the file is moved. The effect is named 'LUT: <file>'; running it again on a layer replaces the LUT applied before (replace: false adds a second one). Use position 'first' for a camera/log conversion that must come before the other effects. One undo step.",
  {
    ...compTarget,
    lutPath: z.string().describe("The 3D .cube file, absolute or ~/ path."),
    layerNames: z.array(z.string()).optional().describe("Names of the layers. Give layerNames and/or layerIndexes."),
    layerIndexes: z.array(z.number().int().positive()).optional().describe("1-based indexes of the layers."),
    position: z.enum(["first", "last"]).optional().describe("Place among the layer's effects. Default: where the replaced LUT was, otherwise last."),
    replace: z.boolean().optional().describe("Replace a LUT applied earlier with this tool (default true).")
  },
  async (params) => {
    const lutPath = path.resolve(expandHome(params.lutPath));
    const fail = (message: string) => ({
      content: [{ type: "text" as const, text: JSON.stringify({ status: "error", message, note: "Nothing was changed." }, null, 2) }],
      isError: true
    });
    if (!params.layerNames?.length && !params.layerIndexes?.length) return fail("Give layerNames or layerIndexes.");
    let lut, preset: Buffer;
    try {
      if (!fs.existsSync(lutPath)) throw new Error("LUT file not found: " + lutPath);
      if (path.extname(lutPath).toLowerCase() !== ".cube") throw new Error("Only .cube files are supported: " + lutPath);
      lut = parseCube(fs.readFileSync(lutPath, "utf8"));
      preset = buildLutPreset(lut, lutPath);
    } catch (e) {
      return fail(e instanceof Error ? e.message : String(e));
    }
    const presetFile = lutPresetFile(preset, lutPath, lut);
    const args = {
      compName: params.compName, compIndex: params.compIndex, layerNames: params.layerNames ?? [], layerIndexes: params.layerIndexes ?? [],
      position: params.position ?? null, replace: params.replace !== false, presetFile,
      effectName: "LUT: " + path.basename(lutPath, path.extname(lutPath)),
      lut: { file: lutPath, title: lut.title, size: lut.size }
    };
    return await queueAndWait("runExtendScript", { code: `var args = ${JSON.stringify(args)};\n${APPLY_LUT_SCRIPT}`, undoName: "Apply LUT" }, 60000);
  }
);

// After Effects reads the LUT data from the preset when it first needs it, not when the preset is applied. Deleting the
// file right away left the layer without its LUT (seen after opening a project), so presets stay in ~/Documents/
// ae-mcp-bridge/luts and are reused; the ones not used for 30 days are removed.
function lutPresetFile(preset: Buffer, lutPath: string, lut: CubeLut): string {
  const v = lut.values;
  const dir = path.join(getAETempDir(), "luts");
  fs.mkdirSync(dir, { recursive: true });
  const key = createHash("md5").update(JSON.stringify([lutPath, lut.size, lut.min, lut.max]))
    .update(Buffer.from(v.buffer, v.byteOffset, v.byteLength)).digest("hex");
  const file = path.join(dir, `lut_${key}.ffx`);
  for (const name of fs.readdirSync(dir)) {
    const old = path.join(dir, name);
    if (old === file || !/^lut_[0-9a-f]{32}\.ffx$/.test(name)) continue;
    try { if (Date.now() - fs.statSync(old).mtimeMs > 30 * 86400000) fs.rmSync(old); } catch { /* in use or gone */ }
  }
  if (fs.existsSync(file) && fs.statSync(file).size === preset.length) {
    fs.utimesSync(file, new Date(), new Date());
  } else {
    fs.writeFileSync(file + ".tmp", preset);
    fs.renameSync(file + ".tmp", file);
  }
  return file;
}

// Runs in the panel through runExtendScript, so the installed panel needs no update. applyPreset ignores the layer it
// is called on and goes to the selected layers, so the selection is set for the call and put back afterwards.
const APPLY_LUT_SCRIPT = String.raw`
var comp = mcpFindComp(args), layers = [], i, j, k;
function addLayer(l) { for (var q = 0; q < layers.length; q++) { if (layers[q].index === l.index) { return; } } layers.push(l); }
for (i = 0; i < args.layerNames.length; i++) { addLayer(mcpFindLayer(comp, { layerName: args.layerNames[i] })); }
for (i = 0; i < args.layerIndexes.length; i++) { addLayer(mcpFindLayer(comp, { layerIndex: args.layerIndexes[i] })); }
for (i = 0; i < layers.length; i++) {
    if (!layers[i].property("ADBE Effect Parade")) { throw new Error("Layer '" + layers[i].name + "' cannot have effects. Nothing was changed."); }
}
var selected = [], locked = [], out = [], failure = null;
for (i = 1; i <= comp.numLayers; i++) { if (comp.layer(i).selected) { selected.push(comp.layer(i)); } }
try {
    for (i = 0; i < layers.length; i++) { if (layers[i].locked) { locked.push(layers[i]); layers[i].locked = false; } }
    for (i = 0; i < layers.length; i++) {
        var layer = layers[i], fx = layer.property("ADBE Effect Parade"), before = fx.numProperties;
        for (j = 1; j <= comp.numLayers; j++) { if (comp.layer(j).selected) { comp.layer(j).selected = false; } }
        layer.selected = true;
        layer.applyPreset(new File(args.presetFile));
        fx = layer.property("ADBE Effect Parade");
        if (fx.numProperties !== before + 1) { throw new Error("After Effects did not add the effect to '" + layer.name + "'."); }
        // a preset lands after a selected effect, otherwise at the end: find it by its unchanged name
        var at = 0;
        for (j = fx.numProperties; j >= 1; j--) { if (fx.property(j).matchName === "ADBE Lumetri" && fx.property(j).name === "@@LUT@@") { at = j; break; } }
        if (!at) { throw new Error("The new effect was not found on '" + layer.name + "'."); }
        fx.property(at).name = args.effectName;
        var place = args.position === "first" ? 1 : fx.numProperties, replaced = [];
        if (args.replace) {
            for (j = fx.numProperties; j >= 1; j--) {
                var e = fx.property(j);
                if (j === at || e.matchName !== "ADBE Lumetri" || e.name.indexOf("LUT: ") !== 0) { continue; }
                replaced.push(e.name);
                e.remove();
                if (j < at) { at--; }
                if (!args.position) { place = j; }
            }
        }
        if (place > fx.numProperties) { place = fx.numProperties; }
        if (at !== place) { fx.property(at).moveTo(place); }
        out.push({ layer: layer.name, layerIndex: layer.index, effect: fx.property(place).name, effectIndex: place, effectsOnLayer: fx.numProperties, replaced: replaced.length ? replaced : undefined });
    }
} catch (err) { failure = err; }
for (i = 1; i <= comp.numLayers; i++) { if (comp.layer(i).selected) { comp.layer(i).selected = false; } }
for (i = 0; i < selected.length; i++) { try { selected[i].selected = true; } catch (e1) {} }
for (i = 0; i < locked.length; i++) { try { locked[i].locked = true; } catch (e2) {} }
if (failure) { throw failure; }
return { composition: comp.name, lut: args.lut, layers: out };
`;

addTool(
  "import-footage",
  "Import files into the project: video, images, audio, image sequences (sequence: true with the first frame) and layered PSD/AI files as comps (importAs). Paths may start with ~. A file that is already in the project is reused instead of imported again (allowDuplicates: true imports it again). Checks that every file exists before importing anything. Returns the new items (id, name, size, duration). One undo step.",
  {
    files: z.array(z.string()).min(1).describe("Absolute paths (or ~/...) of the files to import."),
    sequence: z.boolean().optional().describe("Import each file as the first frame of a numbered image sequence."),
    frameRate: z.number().positive().optional().describe("Frame rate for imported sequences/videos (conform). Image sequences otherwise use After Effects' preference, often 30 fps."),
    importAs: z.enum(["footage", "comp", "compCroppedLayers"]).optional().describe("For layered PSD/AI files: comp (layers at document size) or compCroppedLayers. Default footage."),
    folder: z.string().optional().describe("Project folder to put the items in (created at the top level if missing)."),
    allowDuplicates: z.boolean().optional().describe("Import files that are already in the project again.")
  },
  async (params) => queueAndWait("importFootage", { ...params, files: params.files.map(expandHome) }, 120000)
);

addTool(
  "replace-footage",
  "Point a footage item to another file (File > Replace Footage): every layer that uses it shows the new file and keeps its keyframes and effects. Warns when the size or duration changes. One undo step.",
  {
    itemId: itemById.describe("Project item id of the footage (from getProjectInfo or import-footage)."),
    itemName: z.string().optional().describe("Name of the footage item (must be unique; otherwise use itemId)."),
    file: z.string().describe("Path of the new file (or ~/...)."),
    sequence: z.boolean().optional().describe("The new file is the first frame of an image sequence.")
  },
  async (params) => queueAndWait("replaceFootage", { ...params, file: expandHome(params.file) }, 60000)
);

addTool(
  "replace-layer-source",
  "Replace the source of one layer with another project item (like Alt/Option-dragging in After Effects): the layer keeps its transform, effects, masks and keyframes. Unlike replace-footage, only this layer changes. Expressions that refer to the old source are fixed by default. One undo step.",
  {
    ...compTarget,
    ...layerTarget,
    sourceItemId: itemById.describe("Project item id of the new source."),
    sourceName: z.string().optional().describe("Name of the new source item (footage, comp or solid; must be unique)."),
    fixExpressions: z.boolean().optional().describe("Update expressions that refer to the old source (default true).")
  },
  async (params) => queueAndWait("replaceLayerSource", params)
);

addTool(
  "add-item-to-comp",
  "Add a project item (footage, comp, solid) to a comp as a new layer. By default it goes on top at time 0; set startTime, layerName, position, or place it with aboveLayer / belowLayer / moveToIndex. One undo step.",
  {
    ...compTarget,
    itemId: itemById.describe("Project item id of the item to add."),
    itemName: z.string().optional().describe("Name of the item to add (must be unique; otherwise use itemId)."),
    startTime: z.number().optional().describe("Layer start time in seconds (default 0)."),
    layerName: z.string().optional().describe("Name for the new layer."),
    position: z.array(z.number()).min(2).max(3).optional().describe("Position [x, y] in comp pixels (default comp center)."),
    aboveLayer: z.string().optional().describe("Put the new layer directly above this layer."),
    belowLayer: z.string().optional().describe("Put the new layer directly below this layer."),
    moveToIndex: z.number().int().positive().optional().describe("Layer index for the new layer (1 = top).")
  },
  async (params) => queueAndWait("addItemToComp", params)
);

addTool(
  "duplicate-composition",
  "Duplicate a composition. By default nested comps are shared with the original (as in After Effects' Duplicate); duplicateNested: true also duplicates every nested comp (recursively) and points the copy to them, so the copy can be changed without touching the original (e.g. for a new version or language). One undo step.",
  {
    ...compTarget,
    newName: z.string().optional().describe("Name of the copy (default After Effects' name, e.g. 'Comp 2')."),
    duplicateNested: z.boolean().optional().describe("Also duplicate nested comps, so the copy is fully separate."),
    nestedSuffix: z.string().optional().describe("Added to the names of duplicated nested comps (default ' copy')."),
    folder: z.string().optional().describe("Project folder for the copies (created if missing; default same folder as the original).")
  },
  async (params) => queueAndWait("duplicateComposition", params, 60000)
);

addTool(
  "get-masks",
  "Read a layer's masks: name, mode, inverted, closed, path vertices and bezier tangents, opacity, feather, expansion, number of path keyframes and bounds, at the current or a given time. Vertices are in layer coordinates; compSpace: true also gives them in comp coordinates. Read-only.",
  {
    ...compTarget,
    ...layerTarget,
    timeInSeconds: z.number().min(0).optional().describe("Time to read animated masks at (default the current time)."),
    maskName: z.string().optional().describe("Only this mask."),
    compSpace: z.boolean().optional().describe("Also return the vertices in comp coordinates.")
  },
  async (params) => queueAndWait("getMasks", params, 30000)
);

addTool(
  "track-region",
  "Track an area of a video layer (position, scale and rotation) and pin something to it, e.g. put the clean product label back over a label that AI video garbled. Mark the area with a mask drawn on the video layer at the reference time (or give region in layer pixels); pick an area with detail that stays visible. The video file is analysed with ffmpeg (no After Effects tracker), forward and backward from the reference time. Creates a null parented to the video layer with Position/Scale/Rotation keys on every frame (origin = centre of the area); with imagePath the image is imported, parented to the null and fitted to the area. With perspective: true the four corners are tracked (for surfaces that tilt toward or away from the camera): the image gets a Corner Pin with keys on every frame and the null also carries the corners as Point Controls. With surface 'cylinder' the area is a label around an upright jar, bottle or can: mark it from silhouette to silhouette, label top to label bottom; the label's real edges are measured on every frame and averaged over time (oval jars and soft footage included), the turning of the cylinder is tracked, and the image is wrapped around it (precomp with the flat image + Bezier Warp keys on every frame). The image is centred between the visible edges at the reference time; when the jar's front is not there (jar seen from the side), let the user draw a small shape on it and pass centerLayer (or centerOn), and centerPart for the part of the image (e.g. the logo) that has to sit on that line. Frames where the match was weak are interpolated and marked on the null. The mask is set to mode None so it does not cut the video. Returns the match quality per range; check the result with export-frame or export-contact-sheet. On a cylinder the light and the softness (focus) of the old label are measured and given to the new one (matchLight, matchBlur; editable layers in the flat comp and a keyed Gaussian Blur); for something standing in front of the area pass its matte video as foregroundMatte (e.g. a black and white Magic Mask render from DaVinci): the matte is steadied on the object's own texture, cleaned, freed of the old background's color at its edge and placed above the image as a foreground layer. The rim of the old label is painted over with what is right outside it (cleanPlate), so it does not shine through the new one's soft edge.",
  {
    ...compTarget,
    ...layerTarget,
    maskName: z.string().optional().describe("Mask that marks the area (default the first mask on the layer)."),
    region: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).optional()
      .describe("Area in layer pixels (top-left x, y) at the reference time, instead of a mask."),
    referenceTime: z.number().min(0).optional().describe("Comp time where the mask/region matches the video (default the current time)."),
    startTime: z.number().min(0).optional().describe("Start of the tracked range in comp seconds (default the layer's in point)."),
    endTime: z.number().min(0).optional().describe("End of the tracked range in comp seconds (default the layer's out point)."),
    imagePath: z.string().optional().describe("Image to pin to the tracked area (e.g. the clean label), absolute or ~/ path."),
    fit: z.enum(["stretch", "width", "height"]).optional().describe("How the image fills the area: stretch to it (default), or match its width or height and keep the image's proportions. On a cylinder the default is height, and stretch/width make the image cover the whole visible half."),
    opacity: z.number().min(0).max(100).optional().describe("Opacity of the pinned image."),
    name: z.string().optional().describe("Name of the track null (default '<layer> Takip')."),
    perspective: z.boolean().optional().describe("Track the four corners (perspective) and pin the image with Corner Pin, for surfaces that tilt toward or away from the camera (default false: position, scale, rotation)."),
    surface: z.enum(["flat", "cylinder"]).optional().describe("Shape of the surface: flat (default), or cylinder for a label wrapped around a jar, bottle or can (perspective is then ignored)."),
    centerLayer: z.string().optional().describe("Cylinder: name of a layer in the comp (e.g. a thin shape the user drew) whose centre marks the front of the jar at the reference time; the image is centred on it and turns with the jar from there. Not changed: hide it or make it a guide layer before rendering."),
    centerOn: z.object({ x: z.number(), y: z.number() }).optional().describe("Cylinder: the same point in layer pixels of the video, instead of centerLayer."),
    centerPart: z.tuple([z.number(), z.number()]).optional().describe("Cylinder: left and right edge (image pixels) of the part of the image that has to look centred, e.g. the logo (default the image's middle)."),
    matchLight: z.boolean().optional().describe("Cylinder with an image: measure the light on the old label (its white paper and its black print) and put it on the new one, as a Multiply and a Screen layer inside the flat comp; reflections that are stronger in some places come along (default true)."),
    paperColor: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional().describe("With matchLight, when the old label's paper is not white and has no white print on it: the paper's real color as #RRGGBB (from the old label's artwork), so that the light's strength and color can be measured instead of guessed."),
    matchBlur: z.boolean().optional().describe("Cylinder with an image: measure how soft the old label's print is on every frame (focus changes) and give the new one the same softness with a keyed Gaussian Blur (default true)."),
    cleanPlate: z.boolean().optional().describe("Cylinder with an image: paint the rim of the old label over with what is right outside it (a layer between the video and the new label), so the old one does not shine through the new one's soft edge (default true)."),
    foregroundMatte: z.string().optional().describe("Matte video of what stands in front of the area (white or opaque = in front), made from the same video file: same frame count and picture shape. Flicker and haze are cleaned; works alone with a soft matte that has fringes (DaVinci Magic Mask 'Better')."),
    foregroundDetail: z.string().optional().describe("Second matte of the same object for the fringe only: then give a hard, steady matte as foregroundMatte (Magic Mask 'Faster') and the soft, detailed one ('Better') here."),
    foregroundStrands: z.string().optional().describe("Matte that has thin strands or hairs the other mattes miss (e.g. hand made); only its thin parts are used."),
    trackScale: z.boolean().optional().describe("Track size changes (default true)."),
    trackRotation: z.boolean().optional().describe("Track rotation (default true)."),
    smoothing: z.number().int().min(0).max(10).optional().describe("Average over this many frames on each side to calm jitter (default 0; 6 for a cylinder)."),
    searchRadius: z.number().positive().optional().describe("How far (layer pixels) the area may move between two frames (default ~35% of its size)."),
    minScore: z.number().min(0).max(1).optional().describe("Match quality below which a frame counts as lost and is interpolated (default 0.5)."),
    analysisWidth: z.number().int().min(160).max(4096).optional().describe("Width the video is analysed at (default 960, 1920 for a cylinder; higher is more precise and slower)."),
    keepMask: z.boolean().optional().describe("Leave the mask's mode as it is (by default it is set to None).")
  },
  async (params) => {
    const started = Date.now();
    const cylinder = params.surface === "cylinder";
    const prepRes = await queueAndWait("trackPrepare", {
      compName: params.compName, compIndex: params.compIndex, layerName: params.layerName, layerIndex: params.layerIndex,
      maskName: params.maskName, region: params.region, referenceTime: params.referenceTime,
      startTime: params.startTime, endTime: params.endTime,
      centerLayer: cylinder && !params.centerOn ? params.centerLayer : undefined
    }, 60000);
    let prep: any;
    try { prep = JSON.parse(prepRes.content[0].text); } catch { return prepRes; }
    if (prep.status !== "success") return prepRes;

    const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });
    const centre: { x: number; y: number } | undefined = params.centerOn ?? prep.centerOn;
    if (cylinder && params.centerLayer && !centre) return fail("The After Effects panel did not return the centre layer: run npm run install-bridge and reopen the panel, or give centerOn {x, y}.");

    let imagePath: string | undefined;
    if (params.imagePath) {
      imagePath = expandHome(params.imagePath);
      if (!fs.existsSync(imagePath)) return { content: [{ type: "text" as const, text: `Image not found: ${imagePath}` }], isError: true };
    }

    const mattes = [params.foregroundMatte, params.foregroundDetail, params.foregroundStrands].map(f => (f ? expandHome(f) : undefined));
    if (!mattes[0] && (mattes[1] || mattes[2])) return fail("foregroundDetail and foregroundStrands only add to a foregroundMatte; give that one too.");
    for (const f of mattes) if (f && !fs.existsSync(f)) return fail(`Matte not found: ${f}`);

    let info;
    try { info = probeVideo(prep.file); } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Could not read the video ${prep.file}: ${e.message || e}` }], isError: true };
    }
    // layer pixels -> file pixels (proxies or odd interpretation can differ) -> analysis pixels
    const fileScale = info.width / prep.width;
    // long clips: keep the decoded frames within ~1.2 GB
    const span = Math.max(...prep.frames.map((f: [number, number]) => f[1])) - Math.min(...prep.frames.map((f: [number, number]) => f[1])) + 1;
    const cylWidth = Math.max(960, Math.min(1920, Math.sqrt((1.2e9 / span) * (info.width / info.height))));
    const k = Math.min(1, (params.analysisWidth ?? (cylinder ? cylWidth : 960)) / info.width) * fileScale;
    const aw = Math.max(2, Math.round((prep.width * k) / 2) * 2), ah = Math.max(2, Math.round((prep.height * k) / 2) * 2);
    const kx = aw / prep.width, ky = ah / prep.height;

    const frameNums: number[] = prep.frames.map((f: [number, number]) => f[1]);
    const lo = Math.min(...frameNums), hi = Math.max(...frameNums);
    let decoded: Map<number, Gray>;
    try { decoded = await decodeGrayFrames(prep.file, lo, hi, aw, ah, cylinder); } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Decoding the video failed: ${e.message || e}` }], isError: true };
    }
    const lastAvail = Math.max(...decoded.keys());
    const frames: Gray[] = frameNums.map(n => decoded.get(Math.min(n, lastAvail))!);
    if (frames.some(f => !f)) return { content: [{ type: "text" as const, text: "Some video frames could not be decoded." }], isError: true };

    const r = prep.region;
    const regionA = { cx: (r.x + r.width / 2) * kx, cy: (r.y + r.height / 2) * ky, w: r.width * kx, h: r.height * ky };
    const trackOpts = {
      searchRadius: params.searchRadius !== undefined ? params.searchRadius * kx : undefined,
      minScore: params.minScore, trackScale: params.trackScale, trackRotation: params.trackRotation
    };
    let samples: TrackSample[];
    let quads: Quad[] | null = null; // perspective: corners in layer pixels
    let cyl: CylResult | null = null;
    let outline: OutlineResult | null = null; // cylinder: warp points in layer pixels
    try {
      if (cylinder) {
        cyl = trackCylinder(frames, prep.referenceIndex, regionA, trackOpts, params.smoothing ?? 6);
        outline = refineOutline(frames, prep.referenceIndex, cyl, params.smoothing ?? 6);
        const corners = outline.warp.map(b => [b[0], b[3], b[6], b[9]] as Quad);
        samples = corners.map((q, i) => ({ ...quadToParams(q, regionA.w, regionA.h), score: cyl!.samples[i].score, lost: cyl!.samples[i].lost }));
        outline.warp = outline.warp.map(b => b.map(([px, py]) => [px / kx, py / ky] as P2));
        quads = outline.warp.map(b => [b[0], b[3], b[6], b[9]] as Quad);
      } else if (params.perspective) {
        const qs = smoothQuads(calmQuads(frames, trackSequenceQuad(frames, prep.referenceIndex, regionA, trackOpts), prep.referenceIndex), params.smoothing ?? 0);
        quads = qs.map(x => x.q.map(([px, py]) => [px / kx, py / ky]) as Quad);
        samples = qs.map(x => ({ ...quadToParams(x.q, regionA.w, regionA.h), score: x.score, lost: x.lost }));
      } else {
        samples = smoothTrack(calmTrack(frames, trackSequence(frames, prep.referenceIndex, regionA, trackOpts), regionA, trackOpts), params.smoothing ?? 0);
      }
    } catch (e: any) {
      return { content: [{ type: "text" as const, text: `Tracking failed: ${e.message || e}` }], isError: true };
    }

    // perspective + image: where the image's corners go each frame (fitted inside the region like `fit`)
    let imageCorners: number[][][] | undefined;
    if (quads && imagePath && !cylinder) {
      let iw = r.width, ih = r.height;
      try { const im = probeVideo(imagePath); iw = im.width; ih = im.height; } catch { /* treat as stretch */ }
      let s0 = 0, s1 = 1, t0 = 0, t1 = 1;
      if (params.fit === "width") { const hh = (r.width * ih / iw) / r.height; t0 = (1 - hh) / 2; t1 = (1 + hh) / 2; }
      else if (params.fit === "height") { const ww = (r.height * iw / ih) / r.width; s0 = (1 - ww) / 2; s1 = (1 + ww) / 2; }
      imageCorners = quads.map(q => {
        const H = squareToQuad(q);
        return [mapUnit(H, s0, t0), mapUnit(H, s1, t0), mapUnit(H, s1, t1), mapUnit(H, s0, t1)];
      });
    }
    const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;
    // Bezier Warp snaps its edge to whole pixels: the image goes a little further out (points) and a matte
    // with a real, soft edge cuts it (edge)
    const edgePoints = (warp: P2[][], by: number | number[]) => {
      const tidy = (w: P2[][]) => w.map(b => b.map(q => q.map(v => Math.round(v * 1000) / 1000)));
      return { points: tidy(growOutline(warp, typeof by === "number" ? by + 1.5 : by.map(v => v + 1.5))), edge: tidy(growOutline(warp, by)) };
    };
    // cylinder + image: flat precomp that spans the visible half turn, and the warp points in layer pixels
    let wrap: Record<string, any> | undefined;
    let coverage: number | undefined;
    const turns = cyl ? cyl.samples.map(x => (x.p[10] * 180) / Math.PI) : null;
    let front: { angle: number; mirrored: number } | undefined;
    if (cyl && outline && turns && imagePath) {
      let im;
      try { im = probeVideo(imagePath); } catch (e: any) { return fail(`Could not read the image: ${e.message || e}`); }
      const size = (b: P2[]) => {
        const mid = (p: P2[]) => (p[0][1] + 3 * p[1][1] + 3 * p[2][1] + p[3][1]) / 8;
        return { w: (b[3][0] - b[0][0] + b[6][0] - b[9][0]) / 2, h: mid([b[9], b[8], b[7], b[6]]) - mid([b[0], b[1], b[2], b[3]]),
          tall: Math.max(b[6][1], b[9][1], mid([b[9], b[8], b[7], b[6]])) - Math.min(b[0][1], b[3][1], mid([b[0], b[1], b[2], b[3]])) };
      };
      const ref = size(outline.warp[prep.referenceIndex]), tallest = Math.max(...outline.warp.map(b => size(b).tall));
      // little more than the size on screen: a far larger image shimmers when it is warped down
      const ph = Math.max(16, Math.round(Math.min(im.height, tallest * 1.2) / 2) * 2);
      const pw = Math.max(16, Math.round((ph * (Math.PI / 2) * ref.w) / ref.h / 2) * 2);
      const fit = params.fit ?? "height";
      const sx = fit === "height" ? ph / im.height : pw / im.width;
      const sy = fit === "width" ? sx : ph / im.height;
      coverage = ((im.width * sx) / pw) * 180;
      const ends = (params.centerPart ?? [im.width / 2, im.width / 2]).map((x: number) => ((x - im.width / 2) * sx) / pw) as [number, number];
      const place = placeOnFront(outline.warp, cyl.samples.map(x => x.p[10]), prep.referenceIndex, centre ? [centre.x, centre.y] : undefined, ends);
      // share of the image's width needed to reach both edges of the outline on every frame
      const need = Math.max(...place.u.map(u => Math.max(u, 1 - u))) * 2 * pw / (im.width * sx);
      const extend = coverage >= 150 && need > 0.995 ? Math.ceil(need * 100 + 2) : 0;
      front = { angle: (place.angle * 180) / Math.PI, mirrored: extend ? Math.max(0, need - 1) / 2 : 0 };
      wrap = {
        width: pw, height: ph, scale: [sx * 100, sy * 100],
        offsets: place.u.map(u => Math.round((u - 0.5) * pw * 1000) / 1000),
        // a label that covers (almost) the whole visible half goes on around the jar: mirror its edges
        extend,
        ...edgePoints(outline.warp, 0.5),
        // At the silhouette Bezier Warp squeezes dozens of image pixels into one and reads only one of them, so the rim
        // flashes in changing colors as soon as anything moves: soften the image there as much as it is squeezed.
        // x: distance from the edge on screen, blur: for an image 876 px wide on a label 240 px wide
        rim: (() => {
          const w = Math.max(20, Math.min(...outline!.warp.map(b => size(b).w))), at = (x: number) => (pw / Math.PI) * Math.acos(1 - 2 * Math.min(0.5, x / w)), k = pw / Math.sqrt(w) / 56.5;
          return [[0, 2, 24], [2, 6, 8], [6, 16, 3.5]].map(([a, b, s]) => ({ to: round(at(b) + (at(b) - at(a)) / 4, 1), feather: round((at(b) - at(a)) / 2, 1), blur: round(blurriness(s * k, 0), 1) }));
        })()
      };
    }
    // a name that was never used: After Effects keeps showing cached frames of a deleted file with the same name
    const newTrackFile = (kind: string): string => {
      const dir = prep.projectFolder ? path.join(prep.projectFolder, "MCP_Takip") : path.join(getAETempDir(), "track");
      fs.mkdirSync(dir, { recursive: true });
      const d = new Date(), two = (v: number) => String(v).padStart(2, "0");
      const stamp = `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
      return path.join(dir, `${path.basename(prep.file).replace(/\.[^.]+$/, "")}_${kind}_${stamp}.mov`);
    };
    // the outline as a closed line, clockwise from the top left
    const rimOf = (b: P2[], each: number): P2[] => ([[0, 0, 1, 0], [1, 0, 0, 1], [1, 1, -1, 0], [0, 1, 0, -1]] as number[][])
      .flatMap(([u, v, du, dv]) => Array.from({ length: each }, (_, k) => warpPoint(b, u + (du * k) / each, v + (dv * k) / each)));
    // the old label's rim painted over
    let plate: PlateResult | undefined, plateFile: string | undefined;
    const makePlate = async () => {
      if (!wrap || !outline || params.cleanPlate === false) return;
      if (frameNums.some((n, i) => i > 0 && n < frameNums[i - 1])) { lookNotes.push("No clean plate was made: the layer plays backwards."); return; }
      const fx = info.width / prep.width, fy = info.height / prep.height, out = newTrackFile("temiz_zemin");
      try {
        // without a matte: leave the rim alone where something stands in front of it
        const shown = mattes[0] ? undefined : rimShown(frames, outline.warp.map(b => rimOf(b, 48).map(([x, y]) => [x * kx, y * ky] as XY)), (sigma ?? outline.softness.map(s => (s / kx) * 0.8)).map(s => s * kx));
        plate = await writePlate({ video: prep.file, width: info.width, height: info.height, frameNums, fps: 1 / prep.frameDuration, out, shown,
          outline: outline.warp.map(b => rimOf(b, 48).map(([x, y]) => [x * fx, y * fy] as XY)),
          sigma: (sigma ?? outline.softness.map(s => (s / kx) * 0.8)).map(s => s * fx) });
        plateFile = out;
      } catch (e: any) { try { fs.unlinkSync(out); } catch { /* not written */ } lookNotes.push(`No clean plate was made: ${e.message || e}`); }
    };
    // what stands in front of the area, as its own layer
    let front2: FrontResult | undefined, frontFile: string | undefined;
    const frontNotes: string[] = [];
    const makeFront = async () => {
      if (!mattes[0]) return;
      const fx = info.width / prep.width, fy = info.height / prep.height;
      const outlines: XY[][] = samples.map((s, i) => {
        if (outline) return rimOf(outline.warp[i], 12);
        if (quads) return quads[i].map(p => [p[0], p[1]] as XY);
        const c = Math.cos(s.r) * s.s, d = Math.sin(s.r) * s.s;
        return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => { const x = (a * r.width) / 2, y = (b * r.height) / 2; return [s.cx / kx + c * x - d * y, s.cy / ky + d * x + c * y] as XY; });
      }).map(P => P.map(([x, y]) => [x * fx, y * fy] as XY));
      const out = newTrackFile("on_plan");
      try {
        front2 = await buildFront({ video: prep.file, width: info.width, height: info.height, frameCount: info.frames ?? lastAvail + 1, frameNums, outline: outlines,
          body: mattes[0], detail: mattes[1], extra: mattes[2], fps: 1 / prep.frameDuration, out, tempDir: getAETempDir() });
        if (front2.empty) throw new Error("the matte is empty around the tracked area on every frame; is it white (or opaque) where the object is?");
        frontFile = out;
        if (front2.weakFrames.length > frames.length * 0.05) frontNotes.push(`On ${front2.weakFrames.length} frames the object showed too little detail to line the matte up with its neighbours; flicker may remain there.`);
        if (prep.projectSaved === false) frontNotes.push(`The project has not been saved yet, so the foreground file is in ${path.dirname(out)}.`);
      } catch (e: any) { try { fs.unlinkSync(out); } catch { /* not written */ } throw e; }
    };
    // the old label's light and softness, for the new one
    let look: LabelLook | undefined, lightFile: string | undefined, sheenFile: string | undefined, sigma: number[] | undefined;
    const lookNotes: string[] = [];
    let coverMore: (() => void) | undefined;
    const paperRgb = params.paperColor ? [1, 3, 5].map(i => parseInt(params.paperColor!.slice(i, i + 2), 16) / 255) : undefined;
    const wantLight = params.matchLight !== false, wantBlur = params.matchBlur !== false;
    if (wrap && cyl && outline && (wantLight || wantBlur)) {
      if (frameNums.some((n, i) => i > 0 && n < frameNums[i - 1])) lookNotes.push("Light and softness were not matched: the layer plays backwards.");
      else try {
        const fx = info.width / prep.width, fy = info.height / prep.height;
        look = await measureLook(prep.file, frameNums, info, outline.warp.map(b => b.map(([px, py]) => [px * fx, py * fy] as P2)), cyl.samples, paperRgb);
        if (wantBlur) {
          if (look.sigmaShare < 0.1) lookNotes.push("The softness of the old label could not be measured (too few clear print edges); no blur was added.");
          else {
            sigma = look.sigma.map(s => s / fx);
            // a soft edge lets the old label shine through: without a clean plate, cover a little more
            coverMore = () => { Object.assign(wrap!, edgePoints(outline!.warp, sigma!.map(s => 0.5 + s))); };
            if (params.cleanPlate === false) coverMore();
            wrap.blur = sigma.map(s => Math.round(blurriness(s) * 100) / 100);
          }
        }
        if (wantLight) {
          if (look.paper === "none") lookNotes.push("The light could not be measured (the old label shows too little plain paper); the new label keeps its own colors.");
          else {
            const out = newTrackFile("isik");
            await writeLight(look, frameNums.length, 1 / prep.frameDuration, out);
            lightFile = out;
            // an uneven reflection goes into its own Screen layer instead of one even black level
            if (look.sheen) { sheenFile = newTrackFile("yansima"); await writeLight(look, frameNums.length, 1 / prep.frameDuration, sheenFile, "sheen"); }
            wrap.light = { path: out, sheen: sheenFile, black: Math.max(...look.black) > 0.02 ? look.black.map(v => Math.round(v * 1000) / 1000) : null };
            if (prep.projectSaved === false) lookNotes.push(`The project has not been saved yet, so the light file is in ${path.dirname(out)}.`);
            if (look.lightFrom === "guess") lookNotes.push("The old label's paper is not white: how the light falls was taken from it, but its strength and color are a guess. Give paperColor (the paper's real color) for a measured light, or check the 'Işık (Multiply)' layer.");
            else if (look.columns < 0.7) lookNotes.push(`Plain paper was seen on only ${Math.round(look.columns * 100)}% of the label's width; the light in the rest is estimated.`);
          }
        }
      } catch (e: any) { lookNotes.push(`Light and softness were not matched: ${e.message || e}`); }
    }
    // side by side: they share nothing. The plate reports its own trouble and never throws
    const [frontDone] = await Promise.allSettled([makeFront(), makePlate()]);
    if (frontDone.status === "rejected") {
      const e: any = frontDone.reason;
      for (const f of [lightFile, plateFile]) if (f) try { fs.unlinkSync(f); } catch { /* leave it */ }
      return fail(`The foreground matte could not be used, nothing was added to the comp: ${e.message || e}`);
    }
    if (!plateFile) coverMore?.();
    const trackMs = Date.now() - started;

    // the panel rounds times to a millisecond; put the keys exactly on the comp's frames
    const times: number[] = prep.frames.map((f: [number, number]) => Math.round(f[0] / prep.frameDuration) * prep.frameDuration);
    const lostRanges: [number, number][] = [];
    for (let i = 0; i < samples.length; i++) {
      if (!samples[i].lost) continue;
      let j = i; while (j + 1 < samples.length && samples[j + 1].lost) j++;
      lostRanges.push([times[i], times[j] + prep.frameDuration]);
      i = j;
    }
    const applyRes = await queueAndWait("trackApply", {
      compName: params.compName, compIndex: params.compIndex, layerIndex: prep.layer.index,
      times,
      positions: samples.map(s => [round(s.cx / kx), round(s.cy / ky)]),
      scales: samples.map(s => round(s.s * 100)),
      rotations: samples.map(s => round((s.r * 180) / Math.PI)),
      trackScale: params.trackScale, trackRotation: params.trackRotation,
      lostRanges, name: params.name, imagePath, fit: params.fit, opacity: params.opacity,
      regionWidth: r.width, regionHeight: r.height,
      corners: quads ? quads.map(q => q.map(([x, y]) => [round(x), round(y)])) : undefined,
      imageCorners: imageCorners ? imageCorners.map(q => q.map(([x, y]) => [round(x), round(y)])) : undefined,
      turns: turns ? turns.map(d => round(d)) : undefined, wrap,
      front: front2 && frontFile ? { path: frontFile, x: (front2.box.x * prep.width) / info.width, y: (front2.box.y * prep.height) / info.height, scale: [(prep.width / info.width) * 100, (prep.height / info.height) * 100] } : undefined,
      plate: plate && plateFile ? { path: plateFile, x: (plate.box.x * prep.width) / info.width, y: (plate.box.y * prep.height) / info.height, scale: [(prep.width / info.width) * 100, (prep.height / info.height) * 100] } : undefined,
      maskIndex: prep.mask ? prep.mask.index : undefined, disableMask: !params.keepMask
    }, 120000);
    let applied: any;
    try { applied = JSON.parse(applyRes.content[0].text); } catch { return applyRes; }
    if (applied.status !== "success") {
      for (const f of [lightFile, frontFile, plateFile]) if (f) try { fs.unlinkSync(f); } catch { /* leave it */ }
      return applyRes;
    }
    if (look && wrap && (wrap.light || wrap.blur) && !applied.look) {
      if (lightFile) try { fs.unlinkSync(lightFile); } catch { /* leave it */ }
      lookNotes.push("The After Effects panel is older than this server, so light and blur were NOT applied: run npm run install-bridge and reopen the panel.");
    }

    if (frontFile && !(applied.created ?? []).some((c: any) => c.role === "foreground")) {
      try { fs.unlinkSync(frontFile); } catch { /* leave it */ }
      frontNotes.push("The After Effects panel is older than this server, so the foreground layer was NOT added: run npm run install-bridge and reopen the panel.");
    }

    if (plateFile && !(applied.created ?? []).some((c: any) => c.role === "clean plate")) {
      try { fs.unlinkSync(plateFile); } catch { /* leave it */ }
      plateFile = undefined;
      lookNotes.push("The After Effects panel is older than this server, so the clean plate was NOT added: run npm run install-bridge and reopen the panel.");
    }

    if (wrap && !(applied.created ?? []).some((c: any) => c.role === "edge matte")) lookNotes.push("The After Effects panel is older than this server, so the label's edge was NOT smoothed and may flicker: run npm run install-bridge and reopen the panel.");

    const scores = samples.filter(s => !s.lost).map(s => s.score);
    const mean = scores.length ? scores.reduce((a, b) => a + b, 0) / scores.length : 0;
    // quality per second for a quick overview
    const perSecond: { from: number; to: number; minScore: number }[] = [];
    for (let i = 0; i < samples.length; ) {
      const from = times[i]; let j = i, mn = 1;
      while (j < samples.length && times[j] < from + 1 - 1e-6) { mn = Math.min(mn, samples[j].score); j++; }
      perSecond.push({ from: round(from, 2), to: round(times[j - 1] + prep.frameDuration, 2), minScore: round(mn, 2) });
      i = j;
    }
    const sc = samples.map(s => s.s), rt = samples.map(s => (s.r * 180) / Math.PI);
    const result = {
      status: "success",
      composition: applied.composition,
      trackedLayer: applied.trackedLayer,
      created: applied.created,
      frames: samples.length,
      mode: cylinder ? "cylinder (Bezier Warp)" : params.perspective ? "perspective (Corner Pin)" : "position/scale/rotation",
      referenceTime: prep.referenceTime,
      region: r,
      mask: prep.mask ? { ...prep.mask, setToNone: !params.keepMask } : null,
      quality: {
        meanScore: round(mean, 3),
        lostFrames: samples.filter(s => s.lost).length,
        lostRanges: lostRanges.map(([a, b]) => [round(a, 3), round(b, 3)]),
        perSecond,
        note: "Score 1 = identical to the reference; above ~0.8 is a solid match. Lost frames are interpolated between good ones (held at the ends) and marked on the null."
      },
      scaleRange: [round(Math.min(...sc) * 100, 1), round(Math.max(...sc) * 100, 1)],
      rotationRange: [round(Math.min(...rt), 2), round(Math.max(...rt), 2)],
      cylinder: cyl && turns ? {
        turnRange: [round(Math.min(...turns), 1), round(Math.max(...turns), 1)],
        outlineFound: cyl.edges,
        leastVisible: round(Math.min(...cyl.samples.map(x => x.visible ?? 1)), 2),
        snappedOutline: quads![prep.referenceIndex].map(q => q.map(v => round(v, 1))),
        measuredShare: outline ? Object.fromEntries(Object.entries(outline.measured).map(([k, v]) => [k, round(v, 2)])) : undefined,
        imageCoversDegrees: coverage === undefined ? undefined : round(coverage, 0),
        front: front ? { angle: round(front.angle, 1), from: params.centerOn ? "centerOn" : centre ? params.centerLayer : "middle of the outline" } : undefined
      } : undefined,
      look: look && applied.look ? {
        blurSigma: sigma ? [round(Math.min(...sigma), 2), round(Math.max(...sigma), 2)] : undefined,
        lightFile, sheenFile, reflection: wantLight ? look.sheenRange.map(v => round(v, 2)) : undefined, paper: wantLight ? look.paper : undefined, lightFrom: wantLight ? look.lightFrom : undefined, blackLevel: wantLight ? look.black.map(v => round(v, 3)) : undefined
      } : undefined,
      cleanPlate: plateFile,
      analysis: { width: aw, height: ah, seconds: round(trackMs / 1000, 1) },
      foreground: front2 && frontFile ? {
        file: frontFile,
        edgeMovement: front2.jitter ? { mean: round(front2.jitter.mean, 2), max: round(front2.jitter.max, 2), note: "Pixels per frame the cleaned edge moves against the object's own texture; below ~0.3 it looks still." } : null,
        weakFrames: front2.weakFrames.length
      } : undefined,
      warnings: [
        ...(prep.warnings || []),
        ...lookNotes,
        ...frontNotes,
        ...(applied.warnings || []),
        ...(cyl && Object.values(cyl.edges).some(v => !v) ? ["Some edges of the label could not be found (see cylinder.outlineFound); the mask's own edge was used there, so check the fit. The area must run from silhouette to silhouette."] : []),
        ...(outline && cyl ? Object.entries(outline.measured).filter(([k, v]) => v < 0.1 && cyl!.edges[k as Side]).map(([k]) => `The ${k} edge could hardly be measured (covered, or the same brightness as what is behind it); it follows the cylinder model, so check it.`) : []),
        ...(front && front.mirrored > 0.03 ? [`At one side the image ends before the label does (up to ${Math.round(front.mirrored * 100)}% of its width is filled with its mirrored edge); check how that looks.`] : []),
        ...(coverage !== undefined && coverage < 150 ? [`The image covers only ${Math.round(coverage)} of the visible 180 degrees; the old label may show beside it (fit: "width" or "stretch" fills it).`] : [])
      ]
    };
    return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
  }
);

const point2 = z.tuple([z.number(), z.number()]);
addTool(
  "add-handwriting",
  "Write text by hand, Turkish letters included. style 'pen' (default): the text is drawn stroke by stroke with a single-line pen (built-in Hershey script or print letters), one shape layer per line, with small natural variations and pauses between strokes, letters, words and lines; each pen stroke is a path and one Trim Paths (Individually) is keyed on End, so color, width and timing stay editable. style 'outline': any installed font (fontName, PostScript name from list-fonts); the letter outlines are drawn at constant pen speed (Create Shapes from Text + Trim Paths) and each letter's fill fades in when its outline is done. Returns the layers and when the writing starts and ends.",
  {
    ...compTarget,
    text: z.string().min(1).describe("Text; use \\n for new lines."),
    style: z.enum(["pen", "outline"]).optional().describe("pen (default): single-line pen letters. outline: draw the outlines of an installed font, then fill."),
    font: z.enum(["script", "print"]).optional().describe("pen style: script (default) joined handwriting, print plain letters."),
    fontName: z.string().optional().describe("outline style: PostScript font name (see list-fonts); default is the text layer's default font."),
    size: z.number().positive().optional().describe("pen style: capital letter height in pixels (default 60). outline style: font size (default 100)."),
    position: z.tuple([z.number(), z.number()]).optional().describe("Top-left of the text block in comp pixels (default: centred in the comp)."),
    align: z.enum(["left", "center", "right"]).optional().describe("Line alignment inside the block (default left)."),
    lineHeight: z.number().positive().optional().describe("Line distance as a multiple of size (pen default 1.7; outline default: the font's auto leading)."),
    letterSpacing: z.number().optional().describe("Extra pixels between letters (default 0)."),
    wordSpacing: z.number().positive().optional().describe("Word gap as a multiple of the font's space (default 0.8)."),
    slant: z.number().min(-45).max(45).optional().describe("Lean in degrees, positive to the right (default 0)."),
    wobble: z.number().min(0).max(1).optional().describe("Natural variation of letter size, angle and baseline, 0-1 (default 0.35)."),
    seed: z.number().int().optional().describe("Another seed gives another variation (default 1)."),
    color: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).optional().describe("Ink color 0-1 (default dark blue-black)."),
    strokeWidth: z.number().positive().optional().describe("Pen width in pixels (pen default 7% of size, outline default 2% of size)."),
    startTime: z.number().min(0).optional().describe("When the pen starts, seconds (default 0)."),
    duration: z.number().positive().optional().describe("Total writing time in seconds; the pen speed follows from it."),
    speed: z.number().positive().optional().describe("Pen speed in pixels per second (pen default 25 x size, outline default 12 x size). Ignored with duration."),
    strokePause: z.number().min(0).optional().describe("Pen lifted between strokes of one letter, seconds (default 0.05)."),
    letterPause: z.number().min(0).optional().describe("Between letters (default 0.02)."),
    wordPause: z.number().min(0).optional().describe("Between words (default 0.12)."),
    linePause: z.number().min(0).optional().describe("Between lines (default 0.3)."),
    fill: z.boolean().optional().describe("outline style: fill the letters after drawing them (default true)."),
    fillColor: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).optional().describe("outline style: fill color (default the ink color)."),
    fillFade: z.number().min(0).optional().describe("outline style: seconds each letter's fill takes to appear (default 0.25, 0 = at once)."),
    tracking: z.number().optional().describe("outline style: letter tracking."),
    layerName: z.string().optional().describe("Base name of the layers (default 'Handwriting')."),
    opacity: z.number().min(0).max(100).optional()
  },
  async (params) => {
    if (params.style === "outline") {
      const leading = params.lineHeight !== undefined ? params.lineHeight * (params.size ?? 100) : undefined;
      return queueAndWait("addHandwritingOutline", {
        compName: params.compName, compIndex: params.compIndex, text: params.text, fontName: params.fontName,
        fontSize: params.size ?? 100, position: params.position, align: params.align, tracking: params.tracking,
        leading, color: params.color, fillColor: params.fillColor, fill: params.fill, fillFade: params.fillFade,
        strokeWidth: params.strokeWidth, startTime: params.startTime, duration: params.duration,
        speed: params.speed, layerName: params.layerName, opacity: params.opacity
      }, 120000);
    }
    const size = params.size ?? 60;
    const layout = layoutHandwriting({
      text: params.text, font: params.font ?? "script", size, lineHeight: params.lineHeight ?? 1.7,
      align: params.align ?? "left", letterSpacing: params.letterSpacing ?? 0, wordSpacing: params.wordSpacing ?? 0.8,
      slant: params.slant ?? 0, wobble: params.wobble ?? 0.35, seed: params.seed ?? 1
    });
    if (layout.unsupported.length) {
      return textResult({ status: "error", message: `These characters have no handwriting letter: ${layout.unsupported.map(c => JSON.stringify(c)).join(" ")}. Supported: Latin letters, digits, common punctuation and Turkish letters (ç ğ ı İ ö ş ü â î û).` }, true);
    }
    const sched = scheduleHandwriting(layout.lines, {
      startTime: params.startTime ?? 0, duration: params.duration, speed: params.speed,
      strokePause: params.strokePause ?? 0.05, letterPause: params.letterPause ?? 0.02,
      wordPause: params.wordPause ?? 0.12, linePause: params.linePause ?? 0.3
    }, size);
    const lines = layout.lines.map(l => ({
      name: l.text,
      strokes: l.strokes.map(s => ({ ch: s.ch, v: s.vertices, i: s.inTangents, o: s.outTangents, len: s.length, t0: s.start, t1: s.end }))
    }));
    const res = await queueAndWait("addHandwriting", {
      compName: params.compName, compIndex: params.compIndex, lines, position: params.position,
      blockWidth: layout.width, blockHeight: layout.height,
      color: params.color, strokeWidth: params.strokeWidth ?? Math.max(1, size * 0.07),
      layerName: params.layerName, opacity: params.opacity
    }, 120000);
    try {
      const r = JSON.parse(res.content[0].text);
      if (r.status === "success") {
        r.block = { width: Math.round(layout.width), height: Math.round(layout.height) };
        r.penSpeed = Math.round(sched.speed);
        res.content[0].text = JSON.stringify(r, null, 2);
      }
    } catch { /* keep the panel's answer */ }
    return res;
  }
);

addTool(
  "add-text-animator",
  "Add a text animator to a text layer: the properties are applied to the selected characters (words, lines), and animate turns it into an entrance or exit that sweeps through the text, e.g. properties {opacity: 0, position: [0, 40], blur: 8} with animate {direction: 'in', duration: 1}. softness 0 is a hard typewriter step; higher values fade each letter in over part of the text. order random reveals letters in random order. For full control use selector 'expression' with amountExpression (0-100 per character; textIndex, textTotal and time are available). An animator with the same name on the layer is replaced. One undo step.",
  {
    ...compTarget,
    ...layerTarget,
    name: z.string().optional().describe("Animator name (default 'Animator N'). An existing animator with this name is replaced unless replace is false."),
    properties: z.object({
      opacity: z.number().min(0).max(100).optional().describe("Opacity of the selected characters (0 = hidden)."),
      position: z.array(z.number()).min(2).max(3).optional().describe("Offset [x, y] or [x, y, z] in pixels from where the characters normally are."),
      scale: z.union([z.number(), z.array(z.number()).min(2).max(3)]).optional().describe("Scale percent, or [x, y]."),
      rotation: z.number().optional().describe("Degrees."),
      blur: z.union([z.number().min(0), z.array(z.number().min(0)).length(2)]).optional().describe("Blur in pixels, or [x, y]."),
      tracking: z.number().optional().describe("Tracking amount added between characters."),
      skew: z.number().optional(),
      fillColor: z.array(z.number().min(0).max(1)).length(3).optional().describe("[r, g, b] 0-1."),
      strokeColor: z.array(z.number().min(0).max(1)).length(3).optional(),
      strokeWidth: z.number().min(0).optional(),
      anchorPoint: z.array(z.number()).min(2).max(3).optional().describe("Character anchor offset [x, y]: scale and rotation happen around it.")
    }).strict().describe("Values for the selected characters."),
    basedOn: z.enum(["characters", "charactersExcludingSpaces", "words", "lines"]).optional().describe("What the selector steps through (default characters)."),
    selector: z.enum(["range", "expression"]).optional().describe("range (default) or expression."),
    amountExpression: z.string().optional().describe("Expression selector: amount 0-100 for each character, e.g. 'textIndex <= time * 10 ? 0 : 100'."),
    animate: z.object({
      startTime: z.number().min(0).optional().describe("Seconds (default the current time)."),
      duration: z.number().positive().describe("Seconds for the sweep through the whole text."),
      direction: z.enum(["in", "out"]).optional().describe("in (default): characters start with the properties and settle to normal. out: they go from normal to the properties."),
      order: z.enum(["forward", "backward", "random"]).optional().describe("forward (default): first to last character."),
      softness: z.number().min(0).max(100).optional().describe("0 (default): each character switches at once (typewriter). 10-100: each character changes gradually over that percent of the text, overlapping its neighbours."),
      ease: z.enum(["linear", "easeIn", "easeOut", "easeInOut"]).optional().describe("Speed of the sweep: easeOut starts fast and slows at the end, easeIn the opposite (default linear)."),
      randomSeed: z.number().int().optional().describe("For order random: another seed gives another order.")
    }).optional().describe("Keyframe the selector to sweep through the text."),
    anchorGrouping: z.enum(["character", "word", "line", "all"]).optional().describe("What scale and rotation pivot around (layer setting)."),
    groupingAlignment: z.tuple([z.number(), z.number()]).optional().describe("Pivot of each group in percent of its size, e.g. [0, -50] for the vertical middle of each letter (layer setting)."),
    replace: z.boolean().optional().describe("Replace an animator with the same name (default true).")
  },
  async (params) => queueAndWait("addTextAnimator", params, 30000)
);

addTool(
  "add-mask",
  "Add a mask to a layer, or change an existing one by maskName: rectangle (optionally rounded), ellipse, polygon (straight corners) or path (bezier, tangents relative to their vertex). Coordinates are in layer space, or comp space with space: 'comp' (converted through the layer's transform and parents). With time the path is set as a keyframe, so calling it again with another time animates the mask. Also sets mode, inverted, feather, opacity, expansion, color. One undo step; returns the mask as get-masks reads it.",
  {
    ...compTarget,
    ...layerTarget,
    maskName: z.string().optional().describe("Name for the new mask. If a mask with this name exists on the layer, it is changed instead of adding one."),
    shape: z.enum(["rectangle", "ellipse", "polygon", "path"]).optional().describe("Default: rectangle with rect, polygon with vertices, path when tangents are given."),
    rect: z.object({ x: z.number(), y: z.number(), width: z.number().positive(), height: z.number().positive() }).optional().describe("Rectangle or ellipse bounds; x, y is the top-left corner."),
    roundness: z.number().min(0).optional().describe("Rectangle corner radius in pixels."),
    vertices: z.array(point2).min(2).optional().describe("Polygon or path points [[x, y], ...]."),
    inTangents: z.array(point2).optional().describe("Path: incoming bezier handle of each vertex, relative to it."),
    outTangents: z.array(point2).optional().describe("Path: outgoing bezier handle of each vertex, relative to it."),
    closed: z.boolean().optional().describe("Closed path (default true)."),
    space: z.enum(["layer", "comp"]).optional().describe("Coordinate space of rect/vertices (default layer). comp is converted at the given time (or the current time)."),
    time: z.number().min(0).optional().describe("Set the path as a keyframe at this time (seconds)."),
    mode: z.enum(["none", "add", "subtract", "intersect", "lighten", "darken", "difference"]).optional().describe("Mask mode (new masks: add)."),
    inverted: z.boolean().optional(),
    feather: z.union([z.number().min(0), point2]).optional().describe("Feather in pixels, or [x, y]."),
    opacity: z.number().min(0).max(100).optional(),
    expansion: z.number().optional().describe("Expansion in pixels (negative shrinks)."),
    color: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1), z.number().min(0).max(1)]).optional().describe("Mask outline color in the timeline, 0-1."),
    locked: z.boolean().optional()
  },
  async (params) => queueAndWait("addMask", params, 30000)
);

addTool(
  "set-composition-properties",
  "Change composition settings: name, size, pixel aspect, frame rate, duration, background color, work area, motion blur and frame blending switches. All values are checked before anything changes; unknown options are an error. Returns the resulting settings.",
  {
    ...compTarget,
    name: z.string().min(1).optional().describe("New name of the composition."),
    width: z.number().int().min(4).max(30000).optional().describe("Width in pixels (layers are not moved)."),
    height: z.number().int().min(4).max(30000).optional().describe("Height in pixels (layers are not moved)."),
    pixelAspect: z.number().min(0.01).max(100).optional().describe("Pixel aspect ratio (1 = square)."),
    frameRate: z.number().min(1).max(999).optional().describe("Frames per second."),
    duration: z.number().positive().max(10800).optional().describe("Duration in seconds."),
    backgroundColor: z.array(z.number().min(0).max(255)).length(3).optional().describe("Background color [r, g, b], 0-1 or 0-255."),
    workAreaStart: z.number().min(0).optional().describe("Work area start in seconds. Given alone, the work area end stays where it is."),
    workAreaDuration: z.number().positive().optional().describe("Work area length in seconds."),
    workAreaEnd: z.number().positive().optional().describe("Work area end in seconds (instead of workAreaDuration)."),
    motionBlur: z.boolean().optional().describe("The comp's Enable Motion Blur switch."),
    frameBlending: z.boolean().optional().describe("The comp's Enable Frame Blending switch.")
  },
  async (params) => queueAndWait("setCompositionProperties", params)
);

addTool(
  "delete-project-items",
  "Delete compositions, folders, footage or solids from the project panel, by name or id (ids come from getProjectInfo / listCompositions). Safe by default: nothing is deleted if a name is missing or matches several items, if a folder holds items that are not on the list, or if an item is still used as a layer in a comp that stays; force: true deletes those too. Use dryRun to see what would go. All deletions are one undo step.",
  {
    names: z.array(z.string()).optional().describe("Names of the items to delete. A name must match exactly one item (narrow it with type, or use itemIds)."),
    itemIds: z.array(z.number().int().positive()).optional().describe("Project item ids to delete."),
    type: z.enum(["any", "composition", "folder", "footage", "solid"]).optional().describe("Only match names against this kind of item (default any)."),
    dryRun: z.boolean().optional().describe("Only report what would be deleted."),
    force: z.boolean().optional().describe("Also delete non-empty folders (with their contents) and items used as layers in other comps (those layers are removed).")
  },
  async (params) => queueAndWait("deleteProjectItems", params)
);

addTool(
  "add-to-render-queue",
  "Add a composition to the render queue, optionally set the output file and templates, and optionally start rendering. startRender renders inside After Effects and blocks it until it finishes; to render in the background with progress use the render tool (wholeQueue renders everything queued here).",
  {
    ...compTarget,
    outputPath: z.string().optional().describe("Full output file path, e.g. '~/Movies/MyComp.mp4'. Without it After Effects uses the last output folder, often another project's: that gives a warning, and startRender is refused when it is outside the project folder."),
    outputModuleTemplate: z.string().optional().describe("Output module template name, e.g. 'H.264 - Match Render Settings - 15 Mbps'. If invalid, the available names are returned."),
    renderSettingsTemplate: z.string().optional().describe("Render settings template name, e.g. 'Best Settings'."),
    startRender: z.boolean().default(false).describe("Start rendering immediately (default false).")
  },
  async (params) => {
    if (params.startRender) {
      const res = await queueAndWait("addToRenderQueue", params, 50000);
      if (res.content[0].text.includes("Timed out")) {
        res.content[0].text = "Render started and is still running in After Effects. Use get-results later to see when it finishes.";
        res.isError = false;
      }
      return res;
    }
    return queueAndWait("addToRenderQueue", params);
  }
);

addTool(
  "save-project",
  "Save the current After Effects project. Without a path the project must already have a file; with a path it is saved (as) to that .aep file. Before a file is overwritten, the version on disk is copied to a _backup folder next to it (<name>_YYYYMMDD_HHMMSS.aep); only the newest backups are kept.",
  {
    path: z.string().optional().describe("Optional full path ending in .aep, e.g. '~/Documents/MyProject.aep'."),
    backup: z.boolean().default(true).describe("Copy the file that gets overwritten to _backup first (default true)."),
    keepBackups: z.number().int().min(1).max(500).default(10).describe("How many backups of this project to keep in _backup; older ones are deleted (default 10).")
  },
  async (params) => queueAndWait("saveProject", params, 30000)
);

const batchableCommands = [
  "createComposition", "createTextLayer", "createShapeLayer", "createSolidLayer", "createCamera",
  "setLayerProperties", "batchSetLayerProperties", "setCompositionProperties",
  "setLayerKeyframe", "setLayerExpression", "setKeyframeEase",
  "applyEffect", "applyEffectTemplate", "listEffects", "deleteEffect",
  "duplicateLayer", "deleteLayer", "setLayerMask",
  "getProjectInfo", "listCompositions", "getLayerInfo",
  "addToRenderQueue", "saveProject", "exportFrame", "setTextStyle", "listFonts", "setTrackMatte",
  "setBlendingMode", "precomposeLayers", "setParent", "addMarker", "listMarkers", "deleteMarker",
      "addExpressionControl", "setExpression", "inspectLayers", "replaceText", "measureLayers", "deleteProjectItems", "exportContactSheet", "importFootage", "replaceFootage", "replaceLayerSource", "addItemToComp", "duplicateComposition", "getMasks", "addMask", "setKeyframes", "moveLayer", "createNull", "createPathLayer", "trimPaths", "addTextAnimator", "renderPrecheck", "listRenderTemplates"
] as const;

function expandHome(p: string): string {
  return p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p;
}

// A PNG is complete when it ends with its IEND chunk
function pngComplete(filePath: string): boolean {
  try {
    const size = fs.statSync(filePath).size;
    if (size < 20) return false;
    const fd = fs.openSync(filePath, "r");
    try {
      const tail = Buffer.alloc(12);
      fs.readSync(fd, tail, 0, 12, size - 12);
      return tail.toString("latin1", 4, 8) === "IEND";
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}

// The panel answers after the PNG is written (saveFrameToPng's wait()), so a complete PNG is accepted at
// once. Otherwise (older After Effects, other files) wait until the size stops changing.
async function waitForFile(filePath: string, timeoutMs: number): Promise<boolean> {
  const start = Date.now();
  let lastSize = -1;
  while (Date.now() - start < timeoutMs) {
    if (fs.existsSync(filePath)) {
      if (/\.png$/i.test(filePath) && pngComplete(filePath)) return true;
      const size = fs.statSync(filePath).size;
      if (size > 0 && size === lastSize) return true; // size stable: write finished
      lastSize = size;
    }
    await new Promise(r => setTimeout(r, 50));
  }
  return fs.existsSync(filePath) && fs.statSync(filePath).size > 0;
}

addTool(
  "export-frame",
  "Render one frame of a composition to a PNG file and return the image, so the result can be checked visually. Defaults to the active composition at the current time.",
  {
    ...compTarget,
    timeInSeconds: z.number().min(0).optional().describe("Time of the frame in seconds. Omit (and omit frame) for the current time indicator."),
    frame: z.number().int().min(0).optional().describe("Frame number (0-based). Used instead of timeInSeconds when given."),
    outputPath: z.string().optional().describe("Full path of the PNG to write. Default: ~/Documents/ae-mcp-bridge/frames/<comp>_<frame>.png"),
    resolution: z.enum(["auto", "full", "half", "third", "quarter", "current"]).optional().describe("Render resolution. auto (default without outputPath): the lowest that still gives maxWidth pixels, much faster for 4K previews. full (default with outputPath), half, third, quarter, or current (the comp viewer's setting)."),
    fullResolution: z.boolean().optional().describe("Old option: false is the same as resolution 'current'."),
    includeBackground: z.boolean().default(true).describe("Fill with the composition's background color (default true). Set false for a transparent PNG; After Effects never renders the background color itself."),
    maxWidth: z.number().int().min(64).max(4096).default(1280).describe("Longest side, in pixels, of the image returned in the reply (macOS resizes a copy with sips; the PNG on disk stays full size). Default 1280."),
    returnImage: z.boolean().default(true).describe("Include the image in the reply (default true). Set false to only write the file.")
  },
  async (params) => {
    const framesDir = path.join(getAETempDir(), "frames");
    const outputPath = params.outputPath
      ? expandHome(params.outputPath)
      : path.join(framesDir, `frame_${Date.now()}.png`);

    const resolution = params.resolution
      ?? (params.fullResolution === false ? "current" : (params.outputPath ? "full" : "auto"));
    const res = await queueAndWait("exportFrame", { ...params, outputPath, resolution, previewSize: params.maxWidth, floatScaleKnown: floatPngScale !== null }, 30000);
    if (res.isError || !params.returnImage) return res;

    return withImage(res, outputPath, params.maxWidth);
  }
);

// Add the PNG a command wrote to its reply, as a downscaled copy (longest side maxWidth)
// --- 32 bpc PNG fix ---
// After Effects writes frames of a 32 bpc project with every value divided by 10 (see
// mcpFloatCalibration in the panel). The panel sends a 0.5 gray calibration frame once per session;
// the measured factor is kept here and used to brighten the PNG in place (values above 1 are clipped).
let floatPngScale: number | null = null;

type DecodedPng = { width: number; height: number; channels: number; depth: number; data: Buffer; stride: number };
function decodePng(file: string): DecodedPng {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("Not a PNG file");
  let pos = 8, width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const idat: Buffer[] = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString("ascii", pos + 4, pos + 8);
    const chunk = buf.subarray(pos + 8, pos + 8 + len);
    if (type === "IHDR") {
      width = chunk.readUInt32BE(0); height = chunk.readUInt32BE(4);
      depth = chunk[8]; colorType = chunk[9]; interlace = chunk[12];
    } else if (type === "IDAT") {
      idat.push(chunk);
    } else if (type === "IEND") {
      break;
    }
    pos += 12 + len;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
  if (!channels || (depth !== 8 && depth !== 16) || interlace) throw new Error(`Unsupported PNG (color type ${colorType}, depth ${depth}, interlace ${interlace})`);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const bpp = channels * depth / 8, stride = width * bpp;
  const data = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = data.subarray(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = v & 255;
    }
    prev = out;
  }
  return { width, height, channels, depth, data, stride };
}

function pngSample(png: DecodedPng, x: number, y: number, ch: number): number {
  const i = y * png.stride + (x * png.channels + ch) * (png.depth / 8);
  return png.depth === 16 ? png.data.readUInt16BE(i) / 65535 : png.data[i] / 255;
}

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function pngChunk(type: string, body: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length, 0); head.write(type, 4, "ascii");
  let crc = -1;
  for (const byte of Buffer.concat([head.subarray(4), body])) crc = CRC_TABLE[(crc ^ byte) & 255] ^ (crc >>> 8);
  const tail = Buffer.alloc(4); tail.writeInt32BE(~crc, 0);
  return Buffer.concat([head, body, tail]);
}

// Multiply the color channels by scale and write the file back as an 8-bit PNG.
function brightenPng(file: string, scale: number): { clippedPercent: number } {
  const png = decodePng(file);
  const outCh = png.channels === 2 || png.channels === 4 ? 4 : 3;
  const rowLen = png.width * outCh + 1;
  const raw = Buffer.alloc(rowLen * png.height);
  let clipped = 0;
  for (let y = 0; y < png.height; y++) {
    raw[y * rowLen] = 0;
    for (let x = 0; x < png.width; x++) {
      const o = y * rowLen + 1 + x * outCh;
      const gray = png.channels <= 2;
      let over = false;
      for (let c = 0; c < 3; c++) {
        const v = pngSample(png, x, y, gray ? 0 : c) * scale;
        if (v > 1.0005) over = true;
        raw[o + c] = Math.max(0, Math.min(255, Math.round(v * 255)));
      }
      if (over) clipped++;
      if (outCh === 4) raw[o + 3] = Math.round(pngSample(png, x, y, png.channels - 1) * 255);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(png.width, 0); ihdr.writeUInt32BE(png.height, 4);
  ihdr[8] = 8; ihdr[9] = outCh === 4 ? 6 : 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const out = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0))
  ]);
  fs.writeFileSync(file, out);
  return { clippedPercent: Math.round(clipped / (png.width * png.height) * 1000) / 10 };
}

// Apply the 32 bpc fix to an exported frame. Returns a note for the reply, or null.
function fixFloatFrame(result: any, filePath: string): string | null {
  const ff = result && result.floatFix;
  if (!ff || ff.bitsPerChannel !== 32) return null;
  if (ff.calibrationFile && fs.existsSync(ff.calibrationFile)) {
    try {
      const cal = decodePng(ff.calibrationFile);
      const measured = pngSample(cal, cal.width >> 1, cal.height >> 1, 0);
      if (measured > 0) floatPngScale = (ff.calibrationValue || 0.5) / measured;
    } catch (e) {
      console.error("[ae-mcp] 32 bpc calibration could not be read:", e);
    }
    try { fs.unlinkSync(ff.calibrationFile); } catch { /* ignore */ }
  }
  if (floatPngScale === null) {
    return "32 bpc project: After Effects may write this frame too dark, and the brightness check failed, so it was not corrected. Use render for an exact image.";
  }
  if (Math.abs(floatPngScale - 1) < 0.02) return null;
  const { clippedPercent } = brightenPng(filePath, floatPngScale);
  return `32 bpc project: After Effects writes 32 bpc frames ${floatPngScale.toFixed(2)}x too dark; the PNG was corrected to normal brightness (8-bit).` +
    (clippedPercent > 0 ? ` ${clippedPercent}% of pixels are brighter than white (overbright) and were clipped.` : "");
}

async function withImage(res: Awaited<ReturnType<typeof queueAndWait>>, outputPath: string, maxWidth: number) {
  let filePath = outputPath;
  try {
    filePath = JSON.parse(res.content[0].text).file || outputPath;
  } catch { /* keep default */ }

  if (!(await waitForFile(filePath, 10000))) {
    return {
      content: [{ type: "text" as const, text: res.content[0].text + `\n\nAfter Effects reported success but the file did not appear at ${filePath}.` }],
      isError: true
    };
  }

  // 32 bpc projects: brighten the PNG that After Effects wrote too dark
  let text = res.content[0].text;
  try {
    const note = fixFloatFrame(JSON.parse(text), filePath);
    if (note) text += "\n\nNote: " + note;
  } catch (e) {
    text += `\n\nNote: 32 bpc brightness fix failed (${e}); the image may look too dark.`;
  }

  // Downscale a copy for the reply so large comps don't blow up the context
  let imagePath = filePath;
  if (process.platform === "darwin") {
    try {
      const previewPath = path.join(os.tmpdir(), `ae-mcp-preview-${Date.now()}.png`);
      execSync(`sips -Z ${maxWidth} ${JSON.stringify(filePath)} --out ${JSON.stringify(previewPath)}`, { stdio: "ignore" });
      imagePath = previewPath;
    } catch { /* fall back to the full-size file */ }
  }

  const data = fs.readFileSync(imagePath).toString("base64");
  if (imagePath !== filePath) {
    try { fs.unlinkSync(imagePath); } catch { /* ignore */ }
  }

  return {
    content: [
      { type: "text" as const, text },
      { type: "image" as const, data, mimeType: "image/png" }
    ]
  };
}

addTool(
  "export-contact-sheet",
  "Render several evenly spaced frames of a composition into one PNG grid (contact sheet) and return the image, to see a whole animation in one call. Each cell is labelled with timecode and frame number. Renders once, through a temporary comp that is removed again. Defaults to 8 frames from the first to the last frame of the active composition.",
  {
    ...compTarget,
    frames: z.number().int().min(1).max(64).optional().describe("Number of evenly spaced frames, first and last included (default 8)."),
    times: z.array(z.number().min(0)).max(64).optional().describe("Exact times in seconds instead of evenly spaced frames."),
    startTime: z.number().min(0).optional().describe("Start of the range in seconds (default 0, or the work area start)."),
    endTime: z.number().min(0).optional().describe("End of the range in seconds (default the last frame, or the work area end)."),
    useWorkArea: z.boolean().optional().describe("Take the range from the comp's work area."),
    columns: z.number().int().min(1).max(16).optional().describe("Number of columns (default: up to 4)."),
    cellWidth: z.number().int().min(64).max(1920).optional().describe("Width of each frame in the sheet in pixels (default 480)."),
    labels: z.boolean().optional().describe("Timecode and frame number under each frame (default true)."),
    includeBackground: z.boolean().optional().describe("Fill each frame with the comp's background color (default true)."),
    outputPath: z.string().optional().describe("Full path of the PNG to write. Default: ~/Documents/ae-mcp-bridge/frames/contact_<time>.png"),
    maxWidth: z.number().int().min(256).max(4096).default(1920).describe("Longest side, in pixels, of the image returned in the reply (default 1920)."),
    returnImage: z.boolean().default(true).describe("Include the image in the reply (default true).")
  },
  async (params) => {
    const outputPath = params.outputPath
      ? expandHome(params.outputPath)
      : path.join(getAETempDir(), "frames", `contact_${Date.now()}.png`);
    const res = await queueAndWait("exportContactSheet", { ...params, outputPath, floatScaleKnown: floatPngScale !== null }, 120000);
    if (res.isError || !params.returnImage) return res;
    return withImage(res, outputPath, params.maxWidth);
  }
);

// The tool whose parameters a bridge command takes
const commandTools: Record<string, string> = {
  createComposition: "create-composition", createTextLayer: "create-text-layer", createShapeLayer: "create-shape-layer",
  createSolidLayer: "create-solid-layer", createCamera: "create-camera", createNull: "create-null",
  createPathLayer: "create-path-layer", trimPaths: "trim-paths", moveLayer: "move-layer",
  setLayerProperties: "set-layer-properties", setCompositionProperties: "set-composition-properties",
  setLayerKeyframe: "setLayerKeyframe", setKeyframes: "set-keyframes", setKeyframeEase: "set-keyframe-ease",
  applyEffect: "apply-effect", applyEffectTemplate: "apply-effect-template", listEffects: "list-effects", deleteEffect: "delete-effect",
  duplicateLayer: "duplicate-layer", deleteLayer: "delete-layer", addToRenderQueue: "add-to-render-queue", saveProject: "save-project",
  exportFrame: "export-frame", exportContactSheet: "export-contact-sheet", setTextStyle: "set-text-style", listFonts: "list-fonts",
  setTrackMatte: "set-track-matte", setBlendingMode: "set-blending-mode", precomposeLayers: "precompose", setParent: "set-parent",
  addMarker: "add-marker", listMarkers: "list-markers", deleteMarker: "delete-marker", addExpressionControl: "add-expression-control",
  setExpression: "set-expression", inspectLayers: "inspect-layers", replaceText: "replace-text", measureLayers: "measure-layers",
  deleteProjectItems: "delete-project-items", importFootage: "import-footage", replaceFootage: "replace-footage",
  replaceLayerSource: "replace-layer-source", addItemToComp: "add-item-to-comp", duplicateComposition: "duplicate-composition",
  getMasks: "get-masks", addMask: "add-mask", addTextAnimator: "add-text-animator"
};

// Parameters a command takes beyond those of its tool, and those of commands without a tool
const anything = z.unknown().optional();
const extraArgs: Record<string, z.ZodRawShape> = {
  setLayerProperties: { blendMode: anything, trackMatteType: anything },
  exportFrame: { previewSize: anything },
  deleteProjectItems: { name: anything },
  duplicateComposition: { folder: anything, nestedSuffix: anything },
  getMasks: { compSpace: anything },
  getLayerInfo: compTarget,
  setLayerExpression: { ...LayerIdentifierSchema, propertyName: z.string(), expressionString: z.string() },
  batchSetLayerProperties: { ...compTarget, operations: z.array(z.record(z.string(), z.unknown())).min(1) },
  setLayerMask: {
    ...LayerIdentifierSchema, maskExpansion: anything, maskFeather: anything, maskIndex: anything, maskMode: anything,
    maskName: anything, maskOpacity: anything, maskPath: anything, maskRect: anything
  }
};

// What is wrong with the arguments of a command; they are sent on as they are
function commandProblems(command: string, args: Record<string, unknown> = {}): string[] {
  const shape = toolShapes[commandTools[command]];
  if (!shape && !extraArgs[command]) return [];
  const given = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== null && v !== undefined));
  const full = { ...shape, ...extraArgs[command] };
  const checked = z.strictObject(full).safeParse(given);
  if (checked.success) return [];
  return checked.error.issues.map(issue => {
    const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
    const known = issue.code === "unrecognized_keys" && !issue.path.length ? ` (it takes: ${Object.keys(full).join(", ")})` : "";
    return `${command}: ${where}${issue.message}${known}`;
  });
}

function batchProblems(commands: unknown): string[] {
  if (!Array.isArray(commands)) return ["batchCommands needs commands: [{command, args}, ...]"];
  return commands.flatMap((c, i) => commandProblems(c?.command, c?.args ?? {}).map(p => `step ${i + 1}, ${p}`));
}

function refused(problems: string[]) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ status: "error", message: "Nothing was run: some arguments are wrong.", problems }, null, 2) }],
    isError: true
  };
}

// Commands that are run for what they tell, so a short batch reply keeps their whole result
const readingCommands = new Set([
  "getProjectInfo", "listCompositions", "getLayerInfo", "listEffects", "listFonts", "listMarkers", "inspectLayers", "measureLayers",
  "getMasks", "exportFrame", "exportContactSheet", "replaceText", "renderPrecheck", "listRenderTemplates"
]);

// One line per step: what it made and what went wrong, without repeating every setting
function shortBatchReply(text: string, commands: { command: string; args?: Record<string, unknown> }[]): string {
  let reply: any;
  try { reply = JSON.parse(text); } catch { return text; }
  if (!Array.isArray(reply?.results)) return text;
  const lines = reply.results.map((step: any, i: number) => {
    const res = step.result ?? {};
    const args = commands[i]?.args ?? {};
    const readsStyle = step.command === "setTextStyle" && !res.changed?.length;
    if (!step.ok || readingCommands.has(step.command) || args.dryRun || readsStyle) return JSON.stringify(step);
    const short: any = { step: step.step, command: step.command, ok: true };
    const made = res.duplicate ?? res.layerInParent ?? res.layer ?? res.composition ?? res.newComp;
    if (made?.name !== undefined) short.name = made.name;
    if (made?.index !== undefined) short.index = made.index;
    const comp = res.newComp ?? (res.composition?.id !== undefined ? res.composition : undefined);
    if (comp?.id !== undefined) short.compId = comp.id;
    if (res.expressionError) short.expressionError = res.expressionError;
    if (Array.isArray(res.driven)) {
      const broken = res.driven.filter((d: any) => d.expressionError);
      if (broken.length) short.expressionErrors = broken;
    }
    for (const key of ["file", "backup", "pathProperty", "note"]) if (res[key]) short[key] = res[key];
    const warnings = res.warnings ?? res.warning;
    if (Array.isArray(warnings) ? warnings.length : warnings) short.warnings = warnings;
    return JSON.stringify(short);
  });
  const { results: _results, ...rest } = reply;
  const head = JSON.stringify(rest);
  return `${head.slice(0, -1)},"results":[\n${lines.join(",\n")}\n]}`;
}

addTool(
  "batch",
  "Run several bridge commands in one go (one undo step in After Effects). Each item uses the bridge command name and its args, e.g. {command:'setKeyframes', args:{compName:'Intro', layerName:'Title', propertyName:'Opacity', keyframes:[{frame:0,value:0},{frame:12,value:100}]}}. The args are those of the matching tool (createTextLayer = create-text-layer) and are all checked first: if one is unknown or wrong, nothing is run.",
  {
    commands: z.array(z.object({
      command: z.enum(batchableCommands).describe("Bridge command name."),
      args: z.record(z.string(), z.unknown()).optional().describe("Arguments for the command.")
    })).min(1).max(100).describe("Commands to run, in order."),
    stopOnError: z.boolean().default(true).describe("Stop at the first failing command (default true)."),
    results: z.enum(["short", "full"]).default("short").describe("short (default): one line per step with names, indices, warnings and errors; commands that read something keep their whole result. full: everything.")
  },
  async ({ results, ...params }) => {
    const problems = batchProblems(params.commands);
    if (problems.length) return refused(problems);
    const res = await queueAndWait("batchCommands", params, 60000);
    if (results === "short") res.content[0].text = shortBatchReply(res.content[0].text, params.commands);
    return res;
  }
);

// ===================== Background renders (aerender) =====================
// aerender renders the saved project file in its own process, so After Effects and this server stay
// usable. Each render keeps a log and a small JSON file in ~/Documents/ae-mcp-bridge/renders, so
// render-status also works after the server restarts.

type RenderMeta = {
  id: string;
  pid: number;
  projectFile: string;
  comp: string | null;
  wholeQueue: boolean;
  totalFrames: number | null;
  startedAt: number;
  logFile: string;
  command: string[];
  stoppedAt?: number;
  firstSample?: { at: number; frames: number };
  straightAlpha?: boolean;   // rewrite the outputs with straight alpha after aerender (render job process)
  bgColors?: Record<string, [number, number, number]>;   // comp name -> background color (the matte color)
};

// Lines the render job writes into the render log about the straight alpha step
const STRAIGHT_TAG = "MCP-STRAIGHT";

// Render job: runs aerender, then makes the outputs straight alpha. Started detached as
// `node index.js --render-job <id>`, so it finishes even if the MCP server stops.
async function runRenderJob(id: string) {
  const metaFile = path.join(rendersDir(), `${id}.json`);
  const meta = JSON.parse(fs.readFileSync(metaFile, "utf8")) as RenderMeta;
  const write = (line: string) => fs.appendFileSync(meta.logFile, `${STRAIGHT_TAG} ${line}\n`);
  const fd = fs.openSync(meta.logFile, "a");
  const code: number = await new Promise(resolve => {
    const child = spawn(meta.command[0], meta.command.slice(1), { stdio: ["ignore", fd, fd] });
    child.on("error", () => resolve(-1));
    child.on("exit", c => resolve(c ?? -1));
  });
  fs.closeSync(fd);
  if (!meta.straightAlpha) return;
  if (code !== 0) { write(`skipped: aerender ended with code ${code}`); return; }
  const log = fs.readFileSync(meta.logFile, "utf8");
  // Which comp wrote each output: its background color is the color After Effects matted with
  const outputs: { output: string; bgColor: [number, number, number] }[] = [];
  let comp: string | null = meta.comp;
  for (const line of log.split(/\r?\n/)) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(/Starting composition\s+[“"](.*)[”"]/))) comp = m[1];
    else if ((m = line.match(/^PROGRESS:\s+Output To:\s+(.+)$/))) {
      const output = m[1].trim();
      if (outputs.some(o => o.output === output)) continue;
      const bg = (comp && meta.bgColors?.[comp]) || (meta.comp && meta.bgColors?.[meta.comp]);
      if (!bg) write(`no background color known for comp '${comp}', using black`);
      outputs.push({ output, bgColor: bg || [0, 0, 0] });
    }
  }
  const result = straightenOutputs(outputs, line => write(line));
  write(`result ${JSON.stringify(result)}`);
}

function rendersDir(): string {
  const dir = path.join(getAETempDir(), "renders");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function findAerender(aeFolder?: string | null): string | null {
  const exe = process.platform === "win32" ? "aerender.exe" : "aerender";
  const candidates: string[] = [];
  if (process.env.AERENDER_PATH) candidates.push(process.env.AERENDER_PATH);
  if (aeFolder) candidates.push(path.join(aeFolder, exe), path.join(aeFolder, "Support Files", exe));
  const root = process.platform === "darwin" ? "/Applications" : "C:\\Program Files\\Adobe";
  try {
    for (const name of fs.readdirSync(root).filter(n => n.startsWith("Adobe After Effects")).sort().reverse()) {
      candidates.push(path.join(root, name, exe), path.join(root, name, "Support Files", exe));
    }
  } catch { /* no apps folder */ }
  return candidates.find(p => fs.existsSync(p)) ?? null;
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function timecodeToFrames(tc: string, fps: number): number {
  const p = tc.trim().split(/[:;]/).map(Number);
  if (p.length !== 4 || p.some(isNaN)) return NaN;
  const r = Math.round(fps);
  return ((p[0] * 60 + p[1]) * 60 + p[2]) * r + p[3];
}

// A movie that was not finished: After Effects writes H.264 as <name><uuid>.m4v (sound: .aac) and only makes the real
// file at the end. Returns what is left of this render next to the planned output.
function partialFiles(output: string, startedAt: number): string[] {
  const dir = path.dirname(output), stem = path.basename(output, path.extname(output)).normalize("NFC");
  const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.\w+$/i;
  try {
    return fs.readdirSync(dir)
      .filter(f => { const n = f.normalize("NFC"); return n.startsWith(stem) && uuid.test(n.slice(stem.length)); })
      .map(f => path.join(dir, f))
      .filter(f => { try { return fs.statSync(f).mtimeMs >= startedAt; } catch { return false; } });
  } catch { return []; }
}

function readRender(meta: RenderMeta) {
  let log = "";
  try {
    // aerender writes the UTF-8 byte C3 (first byte of ü, ö, ç, Ü, Ö, Ç...) as a quote (22). A quote
    // followed by a continuation byte is never valid UTF-8, so it can be put back safely.
    const raw = fs.readFileSync(meta.logFile);
    for (let i = 0; i + 1 < raw.length; i++) {
      if (raw[i] === 0x22 && raw[i + 1] >= 0x80 && raw[i + 1] <= 0xbf) raw[i] = 0xc3;
    }
    log = raw.toString("utf8");
  } catch { /* not written yet */ }
  const lines = log.split(/\r?\n/);
  let doneBefore = 0, current = 0, compsStarted = 0, compsFinished = 0;
  let currentComp: string | null = null;
  let spanStart = "", spanEnd = "", fps = NaN;
  const outputs: string[] = [];
  const problems: string[] = [];
  const straightLines: string[] = [];
  for (const line of lines) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(/Starting composition\s+[“"](.*)[”"]/))) { doneBefore += current; current = 0; compsStarted++; currentComp = m[1]; }
    else if (/Finished composition/.test(line)) { compsFinished++; }
    else if ((m = line.match(/^PROGRESS:\s+[\d:;]+\s+\((\d+)\):/))) { current = parseInt(m[1], 10); }
    else if ((m = line.match(/^PROGRESS:\s+Output To:\s+(.+)$/))) { outputs.push(m[1].trim()); }
    else if ((m = line.match(/^PROGRESS:\s+Start:\s+(\S+)/))) { spanStart = m[1]; }
    else if ((m = line.match(/^PROGRESS:\s+End:\s+(\S+)/))) { spanEnd = m[1]; }
    else if ((m = line.match(/^PROGRESS:\s+Frame Rate:\s+([\d.,]+)/))) { fps = parseFloat(m[1].replace(",", ".")); }
    else if (line.startsWith(STRAIGHT_TAG + " ")) { straightLines.push(line.slice(STRAIGHT_TAG.length + 1)); }
    else if (/error/i.test(line) && !/^PROGRESS:/.test(line)) { problems.push(line.trim()); }
  }
  const framesDone = doneBefore + current;
  let total = meta.totalFrames;
  if (!meta.wholeQueue && spanStart && spanEnd && !isNaN(fps)) {
    const t = timecodeToFrames(spanEnd, fps) - timecodeToFrames(spanStart, fps) + 1;
    if (t > 0) total = t;
  }
  const finished = /Total Time Elapsed/.test(log);
  const running = isAlive(meta.pid);
  let state: string;
  let straight: Record<string, unknown> | null = null;
  if (meta.straightAlpha) {
    const last = straightLines.filter(l => l.startsWith("result ")).pop();
    if (last) {
      try { straight = JSON.parse(last.slice(7)); } catch { straight = { failed: [{ file: "", reason: "unreadable result" }] }; }
    } else {
      const skip = straightLines.find(l => l.startsWith("skipped"));
      straight = skip ? { notRun: skip } : null;
    }
  }
  if (running) state = finished && meta.straightAlpha ? "converting" : framesDone > 0 ? "rendering" : "starting";
  else if (meta.stoppedAt) state = "stopped";
  else if (finished && problems.length === 0 && (!meta.wholeQueue ? compsFinished > 0 : true)) state = "done";
  else state = "failed";
  if (state === "done" && meta.straightAlpha) {
    const failed = (straight?.failed as unknown[] | undefined) ?? [];
    if (!straight || straight.notRun || failed.length) {
      state = "failed";
      problems.push("The render finished but the straight alpha step did not complete; the affected files are still premultiplied.");
    }
  }

  let endedAt = Date.now();
  if (!running) { try { endedAt = fs.statSync(meta.logFile).mtimeMs; } catch { /* keep now */ } }
  const elapsed = Math.max(0, (endedAt - meta.startedAt) / 1000);
  const status: Record<string, unknown> = {
    id: meta.id,
    state,
    comp: currentComp ?? meta.comp,
    framesDone,
    totalFrames: total,
    percent: total ? Math.min(100, Math.round((framesDone / total) * 1000) / 10) : null,
    elapsedSeconds: Math.round(elapsed),
  };
  // Remaining time from the speed since frames were first seen, so After Effects' start-up time
  // does not count (that would make early estimates far too long)
  if (state === "rendering" && framesDone > 0) {
    if (!meta.firstSample) {
      meta.firstSample = { at: Date.now(), frames: framesDone };
      try { saveRenderMeta(meta); } catch { /* estimate only */ }
    } else if (total && framesDone > meta.firstSample.frames && Date.now() - meta.firstSample.at >= 1000) {
      const perFrame = (Date.now() - meta.firstSample.at) / 1000 / (framesDone - meta.firstSample.frames);
      status.remainingSecondsEstimate = Math.round(perFrame * (total - framesDone));
    }
  }
  if (meta.wholeQueue) status.compsFinished = compsFinished;
  if (outputs.length) {
    status.outputs = outputs.map(o => {
      let size: number | null = null;
      try { size = fs.statSync(o).size; } catch { /* not there (yet), or a sequence pattern */ }
      const mb = (bytes: number) => Math.round(bytes / 10485.76) / 100;
      const partial = size === null && (state === "stopped" || state === "failed") ? partialFiles(o, meta.startedAt) : [];
      return {
        file: o, sizeMB: size === null ? null : mb(size),
        ...(partial.length ? {
          note: "This file was not made; the unfinished render is in partialFiles (H.264: raw video without sound that ffmpeg can read, most players cannot).",
          partialFiles: partial.map(f => { let b = 0; try { b = fs.statSync(f).size; } catch { /* gone */ } return { file: f, sizeMB: mb(b) }; })
        } : {})
      };
    });
    // The output module decides the format: say so when that is not the extension that was asked for
    const at = meta.command.indexOf("-output"), asked = at >= 0 ? path.extname(meta.command[at + 1] ?? "") : "";
    const got = path.extname(outputs[outputs.length - 1]);
    if (asked && got && asked.toLowerCase() !== got.toLowerCase()) {
      status.warning = `The output is ${got}, not ${asked} as asked: the output module template decides the format. For another format give outputModuleTemplate (e.g. 'High Quality with Alpha' writes .mov).`;
    }
  }
  if (meta.straightAlpha) {
    status.straightAlpha = straight ?? (state === "converting" ? { converting: straightLines.filter(l => l.startsWith("converting")).pop() ?? "starting" } : null);
  }
  if (problems.length) status.errors = problems.slice(-5);
  if (state === "failed" && !problems.length) status.logTail = lines.filter(l => l.trim()).slice(-8);
  status.logFile = meta.logFile;
  return status;
}

function loadRenders(): RenderMeta[] {
  const dir = rendersDir();
  return fs.readdirSync(dir)
    .filter(f => f.endsWith(".json"))
    .map(f => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) as RenderMeta; } catch { return null; } })
    .filter((m): m is RenderMeta => m !== null)
    .sort((a, b) => b.startedAt - a.startedAt);
}

function saveRenderMeta(meta: RenderMeta) {
  fs.writeFileSync(path.join(rendersDir(), `${meta.id}.json`), JSON.stringify(meta, null, 2));
}

async function waitForRender(meta: RenderMeta, seconds: number, untilStarted: boolean) {
  const deadline = Date.now() + seconds * 1000;
  let st = readRender(meta);
  while (Date.now() < deadline) {
    if (st.state !== "starting" && (untilStarted || st.state !== "rendering")) break;
    await new Promise(r => setTimeout(r, 500));
    st = readRender(meta);
  }
  return st;
}

// Is file inside dir? Compares real paths where they exist, ignoring case and Unicode form (macOS).
function isInside(file: string, dir: string): boolean {
  const norm = (p: string) => {
    let head = path.resolve(p);
    const tail: string[] = [];
    while (!fs.existsSync(head) && path.dirname(head) !== head) { tail.unshift(path.basename(head)); head = path.dirname(head); }
    try { head = fs.realpathSync(head); } catch { /* keep */ }
    return path.join(head, ...tail).normalize("NFC").toLowerCase();
  };
  const rel = path.relative(norm(dir), norm(file));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

// Default output when neither the call nor the render queue names one: <project folder>/render/<comp>,
// with a number added when a file of that name (any extension) exists. The output module adds the extension.
function defaultRenderOutput(projectFile: string, compName: string): string {
  const dir = path.join(path.dirname(projectFile), "render");
  const base = compName.replace(/[\/\\:*?"<>|\[\]]/g, "_").trim() || "comp";
  let taken: string[] = [];
  try { taken = fs.readdirSync(dir).map(f => path.parse(f).name.normalize("NFC").toLowerCase()); } catch { /* no folder yet */ }
  let name = base;
  for (let n = 2; taken.includes(name.normalize("NFC").toLowerCase()); n++) name = `${base}_${n}`;
  return path.join(dir, `${name}.[fileExtension]`);
}

const textResult = (obj: unknown, isError = false) => ({
  content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }],
  ...(isError ? { isError: true } : {})
});

addTool(
  "render",
  "Render a composition (or the whole render queue) in the background with aerender, so After Effects stays usable and progress can be followed with render-status. aerender renders the SAVED project file: unsaved changes are an error unless saveFirst (save now) or allowUnsaved (render the last saved version). A comp already queued in the render queue is rendered with that item's settings. Returns a render id.",
  {
    ...compTarget,
    wholeQueue: z.boolean().optional().describe("Render all queued items of the render queue as they are set up, instead of one comp."),
    outputPath: z.string().optional().describe("Output file, e.g. '~/Movies/Spot.mov'. The output module may change the extension (e.g. H.264 writes .mp4); render-status shows the real file. For image sequences use [####], e.g. '~/Renders/shot_[####].png'. Default: the queued render queue item's output if it is inside the project folder, otherwise <project folder>/render/<comp name> for a comp that is not queued."),
    allowOutsideProject: z.boolean().optional().describe("Without outputPath: allow the render queue's own output to be outside the project folder. After Effects remembers the last output folder, often another project's, so this is refused by default. Only use it when the user confirmed that location."),
    outputModuleTemplate: z.string().optional().describe("Output module template, e.g. 'H.264 - Match Render Settings - 15 Mbps' or 'High Quality with Alpha'."),
    renderSettingsTemplate: z.string().optional().describe("Render settings template, e.g. 'Best Settings' or 'Draft Settings'."),
    startFrame: z.number().int().min(0).optional().describe("First frame to render (default: the work area start)."),
    endFrame: z.number().int().min(0).optional().describe("Last frame to render, included (default: the work area end)."),
    saveFirst: z.boolean().optional().describe("Save the project first when it has unsaved changes."),
    allowUnsaved: z.boolean().optional().describe("Render the last saved version even though there are unsaved changes."),
    straightAlpha: z.boolean().optional().describe("Write straight (unmatted) alpha instead of After Effects' premultiplied alpha. After the render, each output with alpha is rewritten with ffmpeg in its own codec (ProRes 4444, QuickTime Animation, PNG, TIFF); outputs without alpha are left as they are. render-status shows 'converting' during this step. Needs ffmpeg."),
    waitSeconds: z.number().min(0).max(50).default(10).describe("Wait up to this long for the first frame (or the end of a short render) before replying (default 10).")
  },
  async (params) => {
    if (params.wholeQueue && (params.outputPath || params.outputModuleTemplate || params.renderSettingsTemplate || params.startFrame !== undefined || params.endFrame !== undefined)) {
      return textResult({ status: "error", message: "With wholeQueue the render queue's own settings are used; outputPath, templates and frames can only be given for one comp." }, true);
    }
    if (params.startFrame !== undefined && params.endFrame !== undefined && params.endFrame < params.startFrame) {
      return textResult({ status: "error", message: "endFrame is before startFrame" }, true);
    }
    if (params.straightAlpha && !findFfmpeg()) {
      return textResult({ status: "error", message: "straightAlpha needs ffmpeg and ffprobe, which were not found (looked in /opt/homebrew/bin, /usr/local/bin and PATH). Install ffmpeg or set FFMPEG_PATH." }, true);
    }
    const check = await queueAndWait("renderPrecheck", {
      compName: params.compName, compIndex: params.compIndex, wholeQueue: params.wholeQueue,
      saveFirst: params.saveFirst, allowUnsaved: params.allowUnsaved
    });
    if (check.isError) {
      // After Effects also counts UI actions (moving the time indicator, opening a comp...) as changes
      if (/unsaved changes/.test(check.content[0].text)) {
        check.content[0].text += "\n\nNote: After Effects also marks the project as changed for actions in its interface, such as moving the time indicator or opening a comp, so this can appear without real edits. If nothing important changed, allowUnsaved is safe; otherwise use saveFirst (a backup of the previous file is kept).";
      }
      return check;
    }
    let info: any;
    try { info = JSON.parse(check.content[0].text); } catch { return check; }
    if (info.status === "error") return check;

    // Where will it be written? The render queue's own output can point to another project's folder
    const projectDir = path.dirname(info.projectFile);
    let output: string | null = params.outputPath ? path.resolve(expandHome(params.outputPath)) : null;
    if (!output) {
      const planned: { comp: string; output: string | null }[] = params.wholeQueue
        ? info.queued
        : (info.renderQueueItem ? [{ comp: info.comp.name, output: info.renderQueueItem.output }] : []);
      const outside = planned.filter(q => q.output && !isInside(q.output, projectDir));
      if (outside.length && !params.allowOutsideProject) {
        return textResult({
          status: "error",
          message: "Nothing was rendered: the render queue would write outside the project folder, possibly into another project (After Effects remembers the last output folder).",
          projectFolder: projectDir,
          plannedOutputs: outside.map(q => ({ comp: q.comp, output: q.output, fileExists: fs.existsSync(q.output!) })),
          ...(params.wholeQueue ? {} : { suggestedOutputPath: path.join(projectDir, "render", outside[0].output!.includes("?") ? outside[0].comp.replace(/[\/\\:]/g, "_") + path.extname(outside[0].output!) : path.basename(outside[0].output!)) }),
          next: params.wholeQueue
            ? "Correct the outputs in the render queue, render the comps one by one with outputPath, or use allowOutsideProject: true if the user confirms these locations."
            : "Give outputPath (for example suggestedOutputPath), or use allowOutsideProject: true if the user confirms this location.",
          ...(outside.some(q => q.output!.includes("?"))
            ? { pathNote: "A '?' in the path usually means a script set it with outputModule.file, which breaks characters such as ş, ğ, ı, İ in After Effects. The render would go to a wrong folder: give outputPath." } : {}),
          ...(info.savedNow ? { note: "The project was saved." } : {})
        }, true);
      }
      if (!params.wholeQueue && !(planned.length && planned[0].output)) output = defaultRenderOutput(info.projectFile, info.comp.name);
    }

    const aerender = findAerender(info.aeFolder);
    if (!aerender) {
      return textResult({ status: "error", message: "aerender was not found next to After Effects. Set AERENDER_PATH to its full path." }, true);
    }

    const args = ["-project", info.projectFile];
    if (!params.wholeQueue) {
      args.push("-comp", info.comp.name);
      if (output) {
        fs.mkdirSync(path.dirname(output), { recursive: true }); // aerender does not create folders
        args.push("-output", output);
      }
      if (params.renderSettingsTemplate) args.push("-RStemplate", params.renderSettingsTemplate);
      if (params.outputModuleTemplate) args.push("-OMtemplate", params.outputModuleTemplate);
      if (params.startFrame !== undefined) args.push("-s", String(params.startFrame));
      if (params.endFrame !== undefined) args.push("-e", String(params.endFrame));
    }
    args.push("-sound", "OFF");

    let totalFrames: number | null = info.totalFrames ?? null;
    if (params.startFrame !== undefined && params.endFrame !== undefined) totalFrames = params.endFrame - params.startFrame + 1;

    const id = `render_${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}_${Math.random().toString(36).slice(2, 6)}`;
    const logFile = path.join(rendersDir(), `${id}.log`);
    const meta: RenderMeta = {
      id, pid: 0, projectFile: info.projectFile,
      comp: params.wholeQueue ? null : info.comp.name, wholeQueue: !!params.wholeQueue,
      totalFrames, startedAt: Date.now(), logFile, command: [aerender, ...args],
      ...(params.straightAlpha ? {
        straightAlpha: true,
        bgColors: Object.fromEntries(params.wholeQueue
          ? (info.queued || []).map((q: any) => [q.comp, q.bgColor])
          : [[info.comp.name, info.comp.bgColor]])
      } : {})
    };
    saveRenderMeta(meta);   // the render job reads it
    const fd = fs.openSync(logFile, "a");
    let child;
    try {
      // With straightAlpha a job process runs aerender and then the conversion; both are in its process group
      child = params.straightAlpha
        ? spawn(process.execPath, [fileURLToPath(import.meta.url), "--render-job", id], { detached: true, stdio: ["ignore", fd, fd] })
        : spawn(aerender, args, { detached: true, stdio: ["ignore", fd, fd] });
    } finally {
      fs.closeSync(fd);
    }
    if (!child.pid) {
      return textResult({ status: "error", message: `Could not start ${params.straightAlpha ? "the render job" : aerender}` }, true);
    }
    child.unref();
    meta.pid = child.pid;
    saveRenderMeta(meta);

    const st = await waitForRender(meta, params.waitSeconds, true);
    const reply: Record<string, unknown> = { status: st.state === "failed" ? "error" : "success", render: st };
    // A wrong template name: list the ones that exist
    if (st.state === "failed" && JSON.stringify(st.errors ?? []).match(/template/i)) {
      const tpl = await queueAndWait("listRenderTemplates", {});
      try {
        const t = JSON.parse(tpl.content[0].text);
        if (t.status === "success") {
          const visible = (names: string[]) => (names || []).filter(n => !n.startsWith("_HIDDEN"));
          reply.availableRenderSettingsTemplates = visible(t.renderSettingsTemplates);
          reply.availableOutputModuleTemplates = visible(t.outputModuleTemplates);
          if (t.note) reply.templateNote = t.note;
        }
      } catch { /* leave it out */ }
    }
    if (info.savedNow) reply.note = "The project was saved before rendering" + (info.backup ? ` (previous version backed up to ${info.backup}).` : ".");
    if (info.unsavedChanges === true) reply.warning = "The project has unsaved changes; the last saved version is being rendered.";
    if (info.unsavedChanges === null) reply.warning = "Could not tell whether the project has unsaved changes; the saved file is what gets rendered.";
    if (info.renderQueueItem) reply.renderQueueItem = info.renderQueueItem;
    if (st.state === "starting" || st.state === "rendering") reply.next = `Use render-status with id '${id}' to follow it.`;
    return textResult(reply, st.state === "failed");
  }
);

addTool(
  "render-status",
  "Progress of background renders started with render: state (starting, rendering, done, failed, stopped), frames done of total, percent, elapsed and estimated remaining seconds, output files and errors. Without id it lists the latest renders.",
  {
    id: z.string().optional().describe("Render id from render. Omit to list the latest renders."),
    waitSeconds: z.number().min(0).max(50).default(0).describe("With an id: wait up to this long for the render to finish before replying."),
    limit: z.number().int().min(1).max(50).default(5).describe("Without id: how many of the latest renders to list (default 5).")
  },
  async (params) => {
    const all = loadRenders();
    if (!params.id) {
      return textResult({ renders: all.slice(0, params.limit).map(readRender) });
    }
    const meta = all.find(m => m.id === params.id);
    if (!meta) return textResult({ status: "error", message: `No render with id '${params.id}'` }, true);
    const st = params.waitSeconds > 0 ? await waitForRender(meta, params.waitSeconds, false) : readRender(meta);
    return textResult(st);
  }
);

addTool(
  "stop-render",
  "Stop a background render started with render. What was rendered so far stays on disk (a movie file may be incomplete).",
  { id: z.string().describe("Render id from render.") },
  async (params) => {
    const meta = loadRenders().find(m => m.id === params.id);
    if (!meta) return textResult({ status: "error", message: `No render with id '${params.id}'` }, true);
    if (!isAlive(meta.pid)) return textResult({ status: "success", message: "The render is not running", render: readRender(meta) });
    meta.stoppedAt = Date.now();
    saveRenderMeta(meta);
    // aerender runs in its own process group: stop the whole group (aerender and the render engine it started)
    try { process.kill(process.platform === "win32" ? meta.pid : -meta.pid, "SIGTERM"); } catch { try { process.kill(meta.pid, "SIGTERM"); } catch { /* gone */ } }
    for (let i = 0; i < 20 && isAlive(meta.pid); i++) await new Promise(r => setTimeout(r, 250));
    if (isAlive(meta.pid)) { try { process.kill(process.platform === "win32" ? meta.pid : -meta.pid, "SIGKILL"); } catch { /* gone */ } }
    return textResult({ status: "success", message: "Render stopped", render: readRender(meta) });
  }
);

// ===================== End added tools =====================

// Start the MCP server
async function main() {
  if (process.argv[2] === "--render-job" && process.argv[3]) {
    await runRenderJob(process.argv[3]);
    process.exit(0);
  }
  console.error("After Effects MCP Server starting...");
  console.error(`Scripts directory: ${SCRIPTS_DIR}`);
  console.error(`Temp directory: ${TEMP_DIR}`);
  
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("After Effects MCP Server running...");
}

main().catch(error => {
  console.error("Fatal error:", error);
  process.exit(1);
});

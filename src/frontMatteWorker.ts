import { parentPort, workerData } from "worker_threads";
import { runPart, stopDecoders } from "./frontMatte";

process.on("exit", stopDecoders);
runPart(workerData).then(stats => parentPort!.postMessage({ stats }), e => parentPort!.postMessage({ error: String(e?.message ?? e) }));

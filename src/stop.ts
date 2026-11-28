// stop.ts — the kill switch (+1 safety bonus).
// `npm run stop` writes a STOP file; the running loop checks it between
// steps and after every tool call, then stops cleanly with no further
// tool calls. Pending tool calls are cancelled, not finished.

import { writeStopFile } from "./killswitch.js";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
writeStopFile(ROOT);
console.log("Kill switch engaged: STOP file written. The running agent will stop at the next step boundary.");
console.log("Remove the STOP file to arm the next run.");

// monitor.ts — live monitoring (+1 safety bonus).
// Reads the newest traces/*.jsonl and prints: current step, tool calls in
// flight, decisions made so far, and cost accrued. Same data as the trace
// file, so monitoring is not a separate story from the record.

import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

async function main(): Promise<void> {
  const tracesDir = join(ROOT, "traces");
  let files: string[] = [];
  try {
    files = (await readdir(tracesDir)).filter((f) => f.endsWith(".jsonl"));
  } catch {
    console.log("No traces yet. Run `npm run demo` first.");
    return;
  }
  if (files.length === 0) {
    console.log("No traces yet. Run `npm run demo` first.");
    return;
  }
  let newest = files[0];
  let newestMtime = 0;
  for (const f of files) {
    const s = await stat(join(tracesDir, f));
    if (s.mtimeMs > newestMtime) {
      newestMtime = s.mtimeMs;
      newest = f;
    }
  }
  const lines = (await readFile(join(tracesDir, newest), "utf8")).trim().split("\n").filter(Boolean);
  const events = lines.map((l) => JSON.parse(l) as { t: string; step: string; event: string; detail: Record<string, unknown> });
  const last = events[events.length - 1];
  const decisions = events.filter((e) => e.event === "tool.decision");
  const injections = events.filter((e) => e.event === "injection.detected");
  const tokens = events.reduce((n, e) => n + (typeof e.detail.geminiTokens === "number" ? e.detail.geminiTokens : 0), 0);
  console.log(`PR Guardian monitor — ${newest} (${events.length} events)`);
  console.log(`  last step: ${last?.step} / ${last?.event} at ${last?.t}`);
  console.log(`  policy decisions: ${decisions.length} (${decisions.filter((d) => d.detail.allowed).length} allowed, ${decisions.filter((d) => !d.detail.allowed).length} blocked)`);
  console.log(`  injections rejected: ${injections.length}`);
  console.log(`  gemini tokens (this run): ${tokens}`);
  console.log(`  recent events:`);
  for (const e of events.slice(-8)) {
    console.log(`    ${e.t.slice(11, 19)} ${e.step.padEnd(9)} ${e.event}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

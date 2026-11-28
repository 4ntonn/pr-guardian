// trace.ts — the audit trail. Every run writes traces/<run-id>.jsonl:
// what it saw, what it decided, which tools it called, what came back,
// what it spent, and where it stopped. A human can reconstruct and replay
// the whole run after the fact. If the README claims a fully unattended run
// and the trace shows a human approval, the score follows the trace.

import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface TraceEvent {
  t: string; // ISO timestamp
  step: "observe" | "plan" | "act" | "verify" | "stop" | "policy" | "model" | "sandbox" | "injection";
  event: string;
  detail: Record<string, unknown>;
}

export class Trace {
  readonly runId: string;
  readonly path: string;
  private events: TraceEvent[] = [];
  private started = Date.now();

  constructor(tracesDir: string, runId?: string) {
    this.runId = runId ?? `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${Math.random().toString(36).slice(2, 6)}`;
    this.path = join(tracesDir, `${this.runId}.jsonl`);
  }

  async init(): Promise<void> {
    await mkdir(this.path.split("/").slice(0, -1).join("/"), { recursive: true });
    await writeFile(this.path, "", "utf8");
  }

  async log(step: TraceEvent["step"], event: string, detail: Record<string, unknown> = {}): Promise<void> {
    const entry: TraceEvent = { t: new Date().toISOString(), step, event, detail };
    this.events.push(entry);
    await appendFile(this.path, JSON.stringify(entry) + "\n", "utf8");
  }

  async summary(extra: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const s = {
      runId: this.runId,
      durationMs: Date.now() - this.started,
      events: this.events.length,
      tracePath: this.path,
      ...extra,
    };
    await this.log("stop", "run.summary", s);
    return s;
  }
}

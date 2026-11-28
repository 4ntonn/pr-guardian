// killswitch.ts — one action stops everything, immediately, mid-run.
//
// `npm run stop` writes a STOP file into the run directory; the loop checks
// it between steps and after every tool call. SIGINT/SIGTERM set the same
// flag. A push already in flight is aborted before the remote write when
// possible; if it already landed, the trace records exactly what landed so
// a human can revert it.

import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class KillSwitch {
  private stopped = false;
  private stopFile: string;

  constructor(runDir: string) {
    this.stopFile = join(runDir, "STOP");
    const arm = () => {
      this.stopped = true;
    };
    process.on("SIGINT", arm);
    process.on("SIGTERM", arm);
  }

  /** True when a stop was requested (signal or STOP file). */
  get isStopped(): boolean {
    return this.stopped || existsSync(this.stopFile);
  }

  /** Throw if a stop was requested — call between steps and after tools. */
  check(step: string): void {
    if (this.isStopped) {
      throw new StopError(`kill switch engaged at step '${step}' — run stopped cleanly, no further tool calls`);
    }
  }

  get file(): string {
    return this.stopFile;
  }
}

export class StopError extends Error {}

export function writeStopFile(runDir: string): void {
  writeFileSync(join(runDir, "STOP"), `${new Date().toISOString()} stop requested by operator\n`, "utf8");
}

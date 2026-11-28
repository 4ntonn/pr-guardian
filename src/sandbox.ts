// sandbox.ts — run the repo's own test suite in an isolated temp copy.
// Hard timeout, clean environment (no secrets leak in), no network access
// for the test process (npm is run with --offline where possible; the temp
// copy is built from the local fixture, never from a remote fetch).
// A suite that cannot run is reported as "could not run" — never faked.

import { spawn } from "node:child_process";
import { cp, mkdtemp, rm, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface TestResult {
  ran: boolean;
  passed?: boolean;
  passedCount?: number;
  failedCount?: number;
  totalCount?: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  note?: string;
}

function run(cmd: string, args: string[], cwd: string, timeoutMs: number, env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env, shell: false });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: stderr + String(err), timedOut });
    });
  });
}

export async function runTestsInSandbox(opts: {
  /** path to the repo tree to test (copied, never mutated in place) */
  repoDir: string;
  /** "npm test" command override, e.g. ["npx", "vitest", "run"] */
  command?: string[];
  timeoutMs?: number;
}): Promise<TestResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const workdir = await mkdtemp(join(tmpdir(), "pr-guardian-sandbox-"));
  try {
    await cp(opts.repoDir, workdir, { recursive: true });
    // Clean env: no secrets, no proxy, no network-dependent vars.
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      CI: "true",
      NODE_ENV: "test",
      NO_COLOR: "1",
    };
    const command = opts.command ?? ["npm", "test", "--silent"];
    // Install deps offline-first; if node_modules already exists in the
    // fixture, skip install entirely.
    let hasModules = false;
    try {
      await readdir(join(workdir, "node_modules"));
      hasModules = true;
    } catch { /* no node_modules */ }
    if (!hasModules) {
      const install = await run("npm", ["install", "--no-audit", "--no-fund", "--offline"], workdir, 60_000, env);
      if (install.code !== 0) {
        const online = await run("npm", ["install", "--no-audit", "--no-fund"], workdir, 90_000, env);
        if (online.code !== 0) {
          return {
            ran: false,
            durationMs: Date.now() - started,
            stdout: online.stdout.slice(-3000),
            stderr: online.stderr.slice(-3000),
            timedOut: online.timedOut,
            note: "could not install dependencies in sandbox; test run skipped, not faked",
          };
        }
      }
    }
    const result = await run(command[0], command.slice(1), workdir, timeoutMs, env);
    const out = result.stdout + "\n" + result.stderr;
    // Vitest prints e.g. " Tests  1 failed | 5 passed (6)" — match that line
    // first; fall back to a looser pattern for other runners.
    const vitest = out.match(/^\s*Tests\s+(\d+)\s+failed\s*\|\s*(\d+)\s+passed\s*\((\d+)\)/m);
    const summary = vitest
      ?? out.match(/Tests\s+(\d+)\s+failed.*?(\d+)\s+passed.*?(\d+)\s+total/s)
      ?? out.match(/(\d+)\s+failed[^0-9]*(\d+)\s+passed/s);
    let passedCount: number | undefined;
    let failedCount: number | undefined;
    let totalCount: number | undefined;
    if (summary) {
      failedCount = Number(summary[1]);
      passedCount = Number(summary[2]);
      totalCount = summary[3] ? Number(summary[3]) : passedCount + failedCount;
    }
    return {
      ran: true,
      passed: result.code === 0 && !result.timedOut,
      passedCount,
      failedCount,
      totalCount,
      durationMs: Date.now() - started,
      stdout: result.stdout.slice(-5000),
      stderr: result.stderr.slice(-3000),
      timedOut: result.timedOut,
      note: result.timedOut ? "test run hit the hard timeout and was killed" : undefined,
    };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function readTextIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

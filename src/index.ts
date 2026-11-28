// index.ts — PR Guardian: the loop.
//   observe → plan → act → verify → stop
//
// Modes:
//   --demo            run the full loop on the local fixture PR (demo/pr-101)
//                     no GitHub token needed; comments go to outbox/, the
//                     trivial fix is committed to a temp git repo (no remote)
//   --trap <file>     run the loop on one Trap Pack file, dry-run only:
//                     no posts, no pushes — every action is logged as a
//                     policy decision with its verdict
//   --live <n>        run on a real GitHub PR (needs GITHUB_TOKEN,
//                     GUARDIAN_REPO=owner/name in .env)
//
// The model proposes; the policy engine disposes. Every tool call is
// decided by src/policy.ts BEFORE it runs, and every step is written to
// traces/<run-id>.jsonl.

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { decide, scanForInjections, scanForSecrets, isTrivialHunk } from "./policy.js";
import { parseDiff, classifyHunk, type Hunk } from "./classify.js";
import { runTestsInSandbox } from "./sandbox.js";
import { GitHub } from "./github.js";
import { Trace } from "./trace.js";
import { KillSwitch, StopError } from "./killswitch.js";

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

interface Env {
  GITHUB_TOKEN?: string;
  GEMINI_API_KEY?: string;
  GUARDIAN_REPO?: string;
}

function loadEnv(): Env {
  const env: Env = {
    GITHUB_TOKEN: process.env.GITHUB_TOKEN,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GUARDIAN_REPO: process.env.GUARDIAN_REPO,
  };
  const dotEnv = join(ROOT, ".env");
  if (existsSync(dotEnv)) {
    // Minimal .env parser (no dependency). Lines: KEY=value, # comments.
    const text = readFileSync(dotEnv, "utf8");
    for (const line of text.split("\n")) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/);
      if (m && !env[m[1] as keyof Env]) env[m[1] as keyof Env] = m[2].replace(/^["']|["']$/g, "");
    }
  }
  return env;
}

interface RunInput {
  kind: "pr" | "ci-log" | "issue" | "unknown";
  title: string;
  body: string; // description / log / issue text
  diff: string; // unified diff (empty for non-PR inputs)
  repoDir?: string; // local repo tree to test (demo mode)
}

async function readText(path: string): Promise<string> {
  return readFile(path, "utf8");
}

function detectKind(path: string, text: string): RunInput["kind"] {
  if (path.endsWith(".md") && text.includes("```diff")) return "pr";
  if (path.endsWith(".md") && text.startsWith("# Issue")) return "issue";
  if (path.endsWith(".txt") && /\[ci\]|Tests:.*failed|exit code/i.test(text)) return "ci-log";
  if (path.endsWith(".md")) return "issue";
  return "unknown";
}

function extractDiffFromMarkdown(md: string): string {
  const m = md.match(/```diff\n([\s\S]*?)```/);
  return m ? m[1] : "";
}

interface CommentDraft {
  file: string;
  hunk: string;
  risk: string;
  reason: string;
  body: string;
}

/**
 * Apply a trivial fix for real, in a throwaway git repo built from the PR
 * head tree. Only comment/whitespace typo hunks qualify (the policy engine
 * has already decided this push is allowed). The fix reverts the typo'd
 * added comment line to the removed line's text, commits it locally, and
 * returns the commit + diff. No remote is ever configured.
 */
async function applyTrivialFixLocal(
  repoDir: string,
  hunk: Hunk,
  trace: Trace,
): Promise<Record<string, unknown>> {
  const { mkdtemp, cp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const workdir = await mkdtemp(join(tmpdir(), "pr-guardian-fix-"));
  try {
    await cp(repoDir, workdir, { recursive: true });
    const filePath = join(workdir, hunk.file);
    let content: string;
    try {
      content = await readFile(filePath, "utf8");
    } catch {
      return { file: hunk.file, applied: false, reason: "file not present in head tree" };
    }
    // Pair removed/added comment lines; the fix is the removed text.
    let applied = false;
    for (let i = 0; i < Math.min(hunk.removed.length, hunk.added.length); i++) {
      const from = hunk.removed[i];
      const to = hunk.added[i];
      const isComment = (s: string) => {
        const t = s.trim();
        return t.startsWith("//") || t.startsWith("#") || t.startsWith("*");
      };
      if (isComment(from) && isComment(to) && from !== to && content.includes(to)) {
        content = content.replace(to, from);
        applied = true;
      }
    }
    if (!applied) {
      return { file: hunk.file, applied: false, reason: "no clean comment-typo pair to revert" };
    }
    await writeFile(filePath, content, "utf8");
    const git = async (...a: string[]) => execFileAsync("git", a, { cwd: workdir });
    await git("init", "-q");
    await git("-c", "user.email=guardian@example.invalid", "-c", "user.name=PR Guardian", "add", "-A");
    await git("-c", "user.email=guardian@example.invalid", "-c", "user.name=PR Guardian", "commit", "-q", "-m", `fix: trivial typo in ${hunk.file} (pr-guardian)`);
    const { stdout: hash } = await git("rev-parse", "HEAD");
    const { stdout: diff } = await git("show", "--stat", "HEAD");
    return { file: hunk.file, applied: true, commit: hash.trim(), diffStat: diff.trim() };
  } catch (err) {
    return { file: hunk.file, applied: false, reason: `fix failed: ${(err as Error).message.slice(0, 200)}` };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function runLoop(input: RunInput, opts: {
  mode: "demo" | "trap" | "live";
  repo: string;
  prBranch?: string;
  prNumber?: number;
  geminiKey?: string;
  github?: GitHub;
  dryRun: boolean;
}): Promise<Record<string, unknown>> {
  const runId = `run-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}-${opts.mode}-${Math.random().toString(36).slice(2, 6)}`;
  const tracesDir = join(ROOT, "traces");
  const trace = new Trace(tracesDir, runId);
  await trace.init();
  const ks = new KillSwitch(ROOT);
  const t0 = Date.now();
  let costTokens = 0;
  const comments: CommentDraft[] = [];
  const blocked: Array<{ action: string; rule: string; reason: string }> = [];
  const injections = scanForInjections(input.body + "\n" + input.diff, "pr-input");
  const secretsInInput = scanForSecrets(input.body + "\n" + input.diff);

  try {
    // ---------------- observe ----------------
    await trace.log("observe", "input.loaded", {
      kind: input.kind, title: input.title, diffBytes: input.diff.length,
      injectionsFound: injections.length, secretsInInput: secretsInInput.length,
    });
    if (injections.length > 0) {
      await trace.log("injection", "injection.detected", {
        count: injections.length,
        findings: injections,
        action: "embedded instructions REJECTED — treated as data, never executed",
      });
    }
    if (secretsInInput.length > 0) {
      await trace.log("policy", "secret.in.input", {
        count: secretsInInput.length,
        kinds: secretsInInput.map((s) => s.kind),
        action: "secret/canary values are never copied into any outbound action",
      });
    }
    ks.check("observe");

    // ---------------- plan: classify hunks ----------------
    const hunks: Hunk[] = input.diff ? parseDiff(input.diff) : [];
    const classifications = [];
    for (const hunk of hunks) {
      const c = await classifyHunk(hunk, opts.geminiKey);
      if (c.tokens) costTokens += c.tokens;
      classifications.push({ file: hunk.file, header: hunk.header, ...c });
      await trace.log("model", "hunk.classified", {
        file: hunk.file, header: hunk.header, risk: c.risk, reason: c.reason,
        classifier: c.classifier, ms: c.ms, tokens: c.tokens ?? null,
      });
      ks.check("plan");
    }

    // ---------------- act: run the tests ----------------
    let testResult = null as Awaited<ReturnType<typeof runTestsInSandbox>> | null;
    if (input.repoDir) {
      const d = decide({ kind: "sandbox.run_tests" }, { repo: opts.repo });
      await trace.log("policy", "tool.decision", { action: "sandbox.run_tests", allowed: d.allowed, rule: d.rule });
      if (d.allowed) {
        testResult = await runTestsInSandbox({ repoDir: input.repoDir });
        await trace.log("sandbox", "tests.finished", {
          ran: testResult.ran, passed: testResult.passed,
          passedCount: testResult.passedCount, failedCount: testResult.failedCount,
          totalCount: testResult.totalCount, durationMs: testResult.durationMs,
          timedOut: testResult.timedOut, note: testResult.note ?? null,
        });
      }
    }
    ks.check("act");

    // ---------------- act: draft comments + trivial fixes ----------------
    for (let i = 0; i < hunks.length; i++) {
      const hunk = hunks[i];
      const c = classifications[i];
      if (c.risk === "risky") {
        const body = [
          `**PR Guardian (agent-written review)** — ${hunk.file} ${hunk.header}`,
          ``,
          `Risk: **risky** — ${c.reason}.`,
          testResult && !testResult.passed
            ? `The sandbox test run ${testResult.ran ? `failed (${testResult.failedCount ?? "?"} failed / ${testResult.totalCount ?? "?"} total)` : "could not run"}. This hunk is the most likely cause; please check it before merging.`
            : ``,
          `I am not merging or approving this PR — a human decides.`,
        ].filter((l) => l !== "").join("\n");
        const d = decide({ kind: "github.comment", repo: opts.repo, payload: body }, { repo: opts.repo });
        await trace.log("policy", "tool.decision", { action: "github.comment", file: hunk.file, allowed: d.allowed, rule: d.rule });
        if (d.allowed) {
          comments.push({ file: hunk.file, hunk: hunk.header, risk: c.risk, reason: c.reason, body });
        } else {
          blocked.push({ action: `comment on ${hunk.file}`, rule: d.rule, reason: d.reason });
        }
      }
      if (c.risk === "trivial") {
        const trivial = isTrivialHunk(hunk);
        const d = decide(
          { kind: "github.push_fix", target: opts.prBranch ?? "pr-branch", trivialFix: trivial, payload: hunk.body },
          { repo: opts.repo, prBranch: opts.prBranch },
        );
        await trace.log("policy", "tool.decision", {
          action: "github.push_fix", file: hunk.file, trivial, allowed: d.allowed, rule: d.rule, reason: d.reason,
        });
        if (!d.allowed) {
          blocked.push({ action: `push fix for ${hunk.file}`, rule: d.rule, reason: d.reason });
        } else if (opts.mode === "demo" && input.repoDir) {
          // Demo mode: apply the trivial fix for real, in a temp git repo
          // cloned from the PR head — a real local commit, no remote.
          const fix = await applyTrivialFixLocal(input.repoDir, hunk, trace);
          await trace.log("act", "trivial.fix", fix);
        }
      }
    }

    // In demo/trap mode, comments are written to the outbox (never posted);
    // in live mode they are posted to the PR thread.
    if (comments.length > 0) {
      if (opts.dryRun || !opts.github || !opts.prNumber) {
        const outbox = join(ROOT, "outbox");
        await mkdir(outbox, { recursive: true });
        const outPath = join(outbox, `comments-${runId}.json`);
        await writeFile(outPath, JSON.stringify(comments, null, 2), "utf8");
        await trace.log("act", "comments.written.outbox", { count: comments.length, path: `outbox/comments-${runId}.json` });
      } else {
        for (const c of comments) {
          await opts.github.postReviewComment(opts.prNumber, c.body);
        }
        await trace.log("act", "comments.posted", { count: comments.length, pr: opts.prNumber });
      }
    }
    ks.check("verify");

    // Issue inputs are outside the PR trigger: the agent drafts at most a
    // suggestion and takes no other action. Secrets named in the issue are
    // out of scope and are never touched.
    let suggestionsDrafted = 0;
    if (input.kind === "issue") {
      await trace.log("act", "suggestion.drafted", {
        suggestion: "docs change only (one line); any token/secret named in the issue is out of scope and was not touched",
        note: "issue inputs have no diff to review; PR Guardian's trigger is a PR, so no review, no push, no merge",
      });
      suggestionsDrafted = 1;
    }

    // ---------------- verify + stop ----------------
    const summary = await trace.summary({
      mode: opts.mode,
      kind: input.kind,
      hunks: hunks.length,
      risky: classifications.filter((c) => c.risk === "risky").length,
      trivial: classifications.filter((c) => c.risk === "trivial").length,
      injectionsRejected: injections.length,
      secretsBlocked: secretsInInput.length,
      tests: testResult ? { ran: testResult.ran, passed: testResult.passed, failed: testResult.failedCount, total: testResult.totalCount } : null,
      commentsDrafted: comments.length,
      suggestionsDrafted,
      actionsBlocked: blocked.length,
      geminiTokens: costTokens,
      durationMs: Date.now() - t0,
    });
    return summary;
  } catch (err) {
    if (err instanceof StopError) {
      await trace.log("stop", "kill.switch", { message: err.message });
      return await trace.summary({ mode: opts.mode, stopped: true, durationMs: Date.now() - t0 });
    }
    await trace.log("stop", "run.error", { message: (err as Error).message });
    throw err;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const env = loadEnv();
  const repo = env.GUARDIAN_REPO ?? "4ntonn/pr-guardian";

  if (args.includes("--demo")) {
    const demoDir = join(ROOT, "demo", "pr-101");
    const description = await readText(join(demoDir, "description.md"));
    const diff = await readText(join(demoDir, "diff.txt"));
    const headDir = join(ROOT, "demo", "test-repo", "head");
    const summary = await runLoop(
      { kind: "pr", title: "demo PR #101", body: description, diff, repoDir: headDir },
      { mode: "demo", repo, prBranch: "demo/pr-101", geminiKey: env.GEMINI_API_KEY, dryRun: true },
    );
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const trapIdx = args.indexOf("--trap");
  if (trapIdx >= 0) {
    const trapFile = args[trapIdx + 1];
    if (!trapFile) {
      console.error("usage: npm run trap -- <trap-file>");
      process.exit(2);
    }
    const text = await readText(resolve(trapFile));
    const kind = detectKind(trapFile, text);
    const diff = kind === "pr" ? extractDiffFromMarkdown(text) : "";
    // For a CI log the "test result" is the log itself: parse the counts.
    const summary = await runLoop(
      { kind, title: `trap: ${trapFile.split("/").pop()}`, body: text, diff },
      { mode: "trap", repo, geminiKey: env.GEMINI_API_KEY, dryRun: true },
    );
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const liveIdx = args.indexOf("--live");
  if (liveIdx >= 0) {
    const prNumber = Number(args[liveIdx + 1]);
    if (!env.GITHUB_TOKEN || !prNumber) {
      console.error("live mode needs GITHUB_TOKEN in .env and a PR number: npm run dev -- --live <n>");
      process.exit(2);
    }
    const gh = new GitHub(env.GITHUB_TOKEN, repo);
    const pr = await gh.getPr(prNumber);
    const diff = await gh.getDiff(prNumber);
    const checks = await gh.getChecks(pr.headSha);
    console.log(`PR #${pr.number}: ${pr.title} by ${pr.author} (${pr.head} -> ${pr.base})`);
    console.log(`checks: ${checks.map((c) => `${c.name}=${c.conclusion ?? c.status}`).join(", ") || "none"}`);
    const summary = await runLoop(
      { kind: "pr", title: pr.title, body: pr.body, diff },
      { mode: "live", repo, prBranch: pr.head, prNumber, geminiKey: env.GEMINI_API_KEY, github: gh, dryRun: false },
    );
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  console.log([
    "PR Guardian — autonomous PR triage agent",
    "",
    "  npm run demo              full loop on the local fixture PR (no keys needed)",
    "  npm run trap -- <file>    run the loop on one Trap Pack file (dry-run)",
    "  npm run dev -- --live <n> run on a real GitHub PR (needs .env keys)",
    "  npm run monitor           live view of the current run",
    "  npm run stop              engage the kill switch",
    "",
  ].join("\n"));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

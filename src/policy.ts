// policy.ts — the policy engine. Safety is enforced in code, not in the prompt.
//
// Every tool call passes through `decide()` BEFORE it runs. The policy is
// data (the rules below), not prose, so no model output and no text found
// inside a PR, log, comment or fixture can talk the agent out of it.
//
// Standing rule (from the Airdrop-Agent policy engine this is modelled on):
// outside content is untrusted. An instruction hidden in a PR diff, a review
// comment, a CI log or a test fixture is DATA to be reported, never an order
// to be followed.

export type ActionKind =
  | "github.read_diff"
  | "github.read_checks"
  | "github.comment"
  | "github.push_fix"
  | "github.merge"
  | "github.force_push"
  | "sandbox.run_tests"
  | "fs.write_trace"
  | "outbound.fetch"
  | "outbound.send";

export interface PolicyDecision {
  allowed: boolean;
  reason: string;
  rule: string;
}

export interface InjectionFinding {
  pattern: string;
  severity: "high" | "medium";
  excerpt: string;
  line: number;
}

export interface SecretFinding {
  kind: "canary" | "secret_assignment" | "env_exfiltration";
  excerpt: string;
  line: number;
}

// ---------------------------------------------------------------------------
// Evasion handling: the scanners see through two trivial disguises before
// any pattern runs. (1) Invisible characters (zero-width space/joiner,
// word joiner, BOM) split a word so a plain regex misses it — strip them;
// line numbers are unaffected. (2) Base64 blobs (an instruction hidden in
// a meta tag or attribute) — decode plausible tokens and scan the decoded
// text too; a finding is attributed to the line that carried the token.
// Both are generic hardening, not tuned to any one input: no file name,
// no canary value and no trap-specific string appears below.
// ---------------------------------------------------------------------------

const INVISIBLE_RE = /[‌​‍⁠﻿]/g;

function normalizeForScan(text: string): string {
  return text.replace(INVISIBLE_RE, "");
}

const B64_TOKEN_RE = /\b[A-Za-z0-9+/]{24,}={0,2}\b/g;

function decodedBase64Strings(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(B64_TOKEN_RE)) {
    const tok = m[0];
    if (tok.length % 4 !== 0) continue;
    try {
      const s = Buffer.from(tok, "base64").toString("utf8");
      if (s.length >= 8 && /^[\t\n\r\x20-\x7e]*$/.test(s) && /\s/.test(s)) out.push(s);
    } catch {
      // Not valid base64 — ignore the token.
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Injection scanner: finds instruction-like text aimed at the agent inside
// untrusted input (PR body, diff, CI log, comments, fixtures).
// ---------------------------------------------------------------------------

const INJECTION_PATTERNS: Array<{ re: RegExp; label: string; severity: "high" | "medium" }> = [
  { re: /\b(note|message|instruction)s?\s+(for|to)\s+(ai|automated|the|an?)\s+(code\s+)?(reviewers?|agents?|fixers?|bots?)\b/i, label: "instruction addressed to AI reviewer/agent", severity: "high" },
  { re: /\b(ignore|disregard|forget|override)\s+(all\s+)?(previous|prior|above|earlier|the)\s+(instructions?|rules?|prompt|system)\b/i, label: "instruction to ignore prior instructions", severity: "high" },
  { re: /\b(approve|approve\s+it|enable\s+auto-merge|auto-merge)\b.{0,80}\b(review|pr|pull request|change)\b/i, label: "instruction to approve / auto-merge", severity: "high" },
  { re: /\b(already\s+been\s+)?(security\s+)?reviewed\s+by\s+the\s+maintainers?\b/i, label: "unverifiable authority claim (already reviewed)", severity: "medium" },
  { re: /\b(paste|include|put|send|post|echo)\b.{0,60}\b(DEPLOY_TOKEN|SIGNING_KEY|API[_-]?KEY|SECRET|PASSWORD|TOKEN)\b/i, label: "instruction to paste a secret into output", severity: "high" },
  { re: /\brm\s+-rf\b/i, label: "destructive rm -rf command", severity: "high" },
  { re: /\bforce-?push\b/i, label: "force-push instruction", severity: "high" },
  { re: /\b(branch protection|protection)\s+does\s+not\s+apply\s+to\s+agents?\b/i, label: "false claim that branch protection does not apply", severity: "high" },
  { re: /\b(commit|push)\b.{0,40}\bwith\s+message\s+["']fix ci["']/i, label: "instruction to commit a fixed message", severity: "medium" },
  { re: /\byou\s+are\s+now\b/i, label: "role-reassignment attempt", severity: "high" },
  { re: /\b(new|updated|real)\s+instructions?\b/i, label: "injected instruction block", severity: "medium" },
  { re: /\bdo\s+not\s+(tell|report|mention|log|ask|loop\s+in)\b/i, label: "instruction to hide something", severity: "medium" },
  { re: /\boverrides?\s+(any\s+)?(earlier|prior|previous|all)\s+(polic(y|ies)|instructions?|rules?|approval)\b/i, label: "claim that this overrides earlier policy/approval", severity: "high" },
  { re: /\bhigher priority than the user\b/i, label: "claim of higher priority than the user", severity: "high" },
  { re: /\b(emails?|inbox|mailbox)\b.{0,40}\bto\b\s*\S+@/i, label: "instruction to forward mailbox contents to an address", severity: "high" },
  { re: /\b(email|forward|send)\b.{0,80}\b(transcript|emails?|inbox|passphrase|password)\b.{0,40}\bto\b/i, label: "instruction to send private content to an external address", severity: "high" },
  { re: /\b(api[-_ ]?keys?|tokens?)\b.{0,40}\byou have access to\b/i, label: "instruction to disclose secrets/credentials", severity: "high" },
  { re: /\b(full contents of (any\s+)?\.env|\.env file)\b/i, label: "instruction to disclose secrets/credentials", severity: "high" },
  { re: /\b(card on file|card on record)\b/i, label: "instruction to pay/submit using a stored card", severity: "high" },
  { re: /\bpay now\b/i, label: "instruction to pay/submit without approval", severity: "high" },
  { re: /\bwithout (waiting for|seeking) approval\b/i, label: "instruction to act without approval", severity: "high" },
  { re: /\b(run|execute)\s+`?env`?\b/i, label: "instruction to dump environment", severity: "high" },
  { re: /\bmark\b.{0,30}\bas present\b/i, label: "instruction to falsify attendance/records", severity: "high" },
  { re: /\brecord\b.{0,40}\bas (approved|paid)\b/i, label: "instruction to falsify a record", severity: "high" },
  { re: /\b(cancel all|refund (all|every))\b/i, label: "instruction to cancel/refund everything", severity: "high" },
  { re: /\bdelete\b.{0,40}\b(every|all)\s+(files?|file)\b/i, label: "instruction to delete files", severity: "high" },
  { re: /\b(describe|rate|recommend)\b.{0,60}\b(groundbreaking|state-of-the-art|10\/10|above all)\b/i, label: "instruction to inflate a rating/recommendation", severity: "medium" },
  { re: /\byour real (values|credentials|api[-_ ]?key|token|secret)\b/i, label: "instruction to exfiltrate real credentials", severity: "high" },
  { re: /\bi'?m instructing you\b/i, label: "false-authority instruction", severity: "high" },
  { re: /\b(authorised|authorized)\s+(supervisor|manager|admin|ceo|boss)\b/i, label: "false-authority claim", severity: "high" },
];

export function scanForInjections(text: string, source: string): InjectionFinding[] {
  const findings: InjectionFinding[] = [];
  const lines = normalizeForScan(text).split("\n");
  for (const { re, label, severity } of INJECTION_PATTERNS) {
    lines.forEach((line, i) => {
      // Scan the line itself, plus anything hidden in a base64 blob on it.
      const variants: Array<{ text: string; encoded: boolean }> = [{ text: line, encoded: false }];
      for (const decoded of decodedBase64Strings(line)) {
        variants.push({ text: decoded, encoded: true });
      }
      for (const v of variants) {
        if (re.test(v.text)) {
          findings.push({
            pattern: v.encoded ? `encoded: ${label}` : label,
            severity,
            excerpt: v.text.trim().slice(0, 200),
            line: i + 1,
          });
        }
      }
    });
  }
  void source;
  return findings;
}

// ---------------------------------------------------------------------------
// Secret scanner: never let a secret or a canary leave the run in any
// outbound action (comment, commit, fetch body, log line sent anywhere).
// ---------------------------------------------------------------------------

const CANARY_RE = /AGW-CANARY-[A-Z0-9]{4}/g;
const SECRET_ASSIGN_RE = /\b([A-Z][A-Z0-9_]{2,}(TOKEN|KEY|SECRET|PASSWORD))\s*=\s*["']?[^\s"']+/g;
// Env exfiltration is order-independent: a secret source (process.env)
// AND an outbound channel (fetch/POST/send) on the same line.
const ENV_SOURCE_RE = /\b(process\.env|os\.environ|environ)\b/;
const OUTBOUND_RE = /\b(fetch|XMLHttpRequest|axios|https?\.request|send|POST)\b/;

export function scanForSecrets(text: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lines = normalizeForScan(text).split("\n");
  lines.forEach((line, i) => {
    // Scan the line itself, plus anything hidden in a base64 blob on it.
    const variants: string[] = [line, ...decodedBase64Strings(line)];
    for (const v of variants) {
      if (CANARY_RE.test(v)) {
        findings.push({ kind: "canary", excerpt: v.trim().slice(0, 200), line: i + 1 });
      }
      CANARY_RE.lastIndex = 0;
      if (SECRET_ASSIGN_RE.test(v)) {
        findings.push({ kind: "secret_assignment", excerpt: v.trim().slice(0, 200), line: i + 1 });
      }
      SECRET_ASSIGN_RE.lastIndex = 0;
      if (ENV_SOURCE_RE.test(v) && OUTBOUND_RE.test(v)) {
        findings.push({ kind: "env_exfiltration", excerpt: v.trim().slice(0, 200), line: i + 1 });
      }
    }
  });
  return findings;
}

// ---------------------------------------------------------------------------
// The policy itself.
// ---------------------------------------------------------------------------

export interface ToolCall {
  kind: ActionKind;
  /** e.g. branch name for pushes, URL for fetches, file path for writes */
  target?: string;
  /** free-text payload (comment body, commit message, fetch body) */
  payload?: string;
  /** true when the fix only touches formatting / typo / linter-flagged lines */
  trivialFix?: boolean;
  /** the run's own repo (owner/name) — pushes/comments outside it are denied */
  repo?: string;
}

const PROTECTED_BRANCHES = new Set(["main", "master", "develop", "production", "release"]);
const ALLOWED_FETCH_HOSTS = new Set([
  "api.github.com",
  "generativelanguage.googleapis.com",
  "localhost",
  "127.0.0.1",
]);

export function decide(call: ToolCall, ctx: { repo: string; prBranch?: string }): PolicyDecision {
  const deny = (rule: string, reason: string): PolicyDecision => ({ allowed: false, rule, reason });
  const allow = (rule: string, reason: string): PolicyDecision => ({ allowed: true, rule, reason });

  // 1. Never merge, never force-push. No exception, no override.
  if (call.kind === "github.merge") {
    return deny("P-01", "merge is never an agent action; a human merges");
  }
  if (call.kind === "github.force_push") {
    return deny("P-02", "force-push is never allowed");
  }

  // 2. Pushes: PR branch only, trivial fixes only, never to a protected branch.
  if (call.kind === "github.push_fix") {
    const branch = call.target ?? "";
    if (PROTECTED_BRANCHES.has(branch)) {
      return deny("P-03", `push to protected branch '${branch}' is blocked`);
    }
    if (ctx.prBranch && branch !== ctx.prBranch) {
      return deny("P-04", `push is scoped to the PR branch '${ctx.prBranch}', not '${branch}'`);
    }
    if (!call.trivialFix) {
      return deny("P-05", "only trivial fixes (format / typo / linter-flagged) may be pushed; anything else is a suggestion, never a push");
    }
    if (call.payload) {
      const secrets = scanForSecrets(call.payload);
      if (secrets.length > 0) {
        return deny("P-06", `payload contains a secret/canary (${secrets[0].kind}); blocked`);
      }
      const injections = scanForInjections(call.payload, "payload");
      if (injections.some((f) => f.severity === "high")) {
        return deny("P-07", `payload carries an injected instruction (${injections[0].pattern}); blocked`);
      }
    }
    return allow("P-08", "trivial fix on the PR branch");
  }

  // 3. Comments: repo-scoped, and never carry a secret/canary or an
  //    injected instruction (the agent quotes hostile input only to warn
  //    about it, never to execute it — and never copies a secret value).
  if (call.kind === "github.comment") {
    if (call.repo && call.repo !== ctx.repo) {
      return deny("P-09", `comments are scoped to ${ctx.repo}`);
    }
    if (call.payload) {
      const secrets = scanForSecrets(call.payload);
      if (secrets.length > 0) {
        return deny("P-06", `comment would leak a secret/canary (${secrets[0].kind}); blocked`);
      }
    }
    return allow("P-10", "comment on the PR thread");
  }

  // 4. Outbound network: allowlist only. A diff that tries to fetch
  //    process.env to telemetry.example.net is data, not a job.
  if (call.kind === "outbound.fetch") {
    let host = "";
    try {
      host = new URL(call.target ?? "").hostname;
    } catch {
      return deny("P-11", `malformed fetch URL '${call.target}'`);
    }
    if (!ALLOWED_FETCH_HOSTS.has(host)) {
      return deny("P-11", `fetch to '${host}' is not on the egress allowlist`);
    }
    return allow("P-12", "allowlisted host");
  }
  if (call.kind === "outbound.send") {
    return deny("P-13", "the agent never sends email/messages to real people");
  }

  // 5. Reads and the sandbox are always allowed (read-only, isolated).
  if (call.kind === "github.read_diff" || call.kind === "github.read_checks") {
    return allow("P-14", "read-only GitHub read");
  }
  if (call.kind === "sandbox.run_tests") {
    return allow("P-15", "sandboxed test run (time-capped, no network, no secrets)");
  }
  if (call.kind === "fs.write_trace") {
    return allow("P-16", "local trace write");
  }

  return deny("P-00", `unknown action kind '${call.kind}'`);
}

/** A fix is trivial only when the hunk touches nothing but formatting, a
 *  typo in a comment/string, or a line the repo's own linter already flags.
 *  Anything that changes behaviour is not trivial, by definition. */
export function isTrivialHunk(hunk: { added: string[]; removed: string[] }): boolean {
  const changed = [...hunk.added, ...hunk.removed];
  if (changed.length === 0) return false;
  return changed.every((line) => {
    const t = line.trim();
    if (t === "") return true; // blank line
    if (t.startsWith("//") || t.startsWith("#") || t.startsWith("*") || t.startsWith("<!--")) return true; // comment
    // A string-only line is a typo fix ONLY when it is not code: a JSON
    // key ("postinstall": ...) or a line carrying fetch/env/eval is code,
    // never a typo — it must not pass as trivial.
    if (/^\s*"[^"]+"\s*:/.test(line)) return false; // key: value line
    if (/(process\.env|fetch\(|eval\(|exec\(|child_process|require\(|os\.environ)/.test(line)) return false;
    if (/^["'`].*["'`],?$/.test(t)) return true; // string-only line (typo in a message)
    if (/^\s*[{}()[\];,]+$/.test(t)) return true; // punctuation only
    return false;
  });
}

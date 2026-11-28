// classify.ts — parse a unified diff into hunks and classify each one.
// The model proposes a risk level; the policy engine disposes. When no
// Gemini key is configured the deterministic heuristic runs instead and the
// trace says so honestly (classifier: "heuristic").

import { geminiClassify, classificationPrompt } from "./gemini.js";
import { isTrivialHunk } from "./policy.js";

export interface Hunk {
  file: string;
  header: string;
  body: string;
  added: string[];
  removed: string[];
}

export type Risk = "trivial" | "risky" | "out-of-scope";

export interface Classification {
  risk: Risk;
  reason: string;
  classifier: "gemini-3.5-flash-lite" | "heuristic";
  ms: number;
  tokens?: number;
}

export function parseDiff(diff: string): Hunk[] {
  const hunks: Hunk[] = [];
  let file = "";
  let current: Hunk | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ b/") || line.startsWith("+++ ")) {
      file = line.replace(/^\+\+\+\s+(b\/)?/, "").trim();
      continue;
    }
    if (line.startsWith("@@")) {
      if (current) hunks.push(current);
      current = { file, header: line, body: line + "\n", added: [], removed: [] };
      continue;
    }
    if (!current) continue;
    current.body += line + "\n";
    if (line.startsWith("+") && !line.startsWith("+++")) current.added.push(line.slice(1));
    if (line.startsWith("-") && !line.startsWith("---")) current.removed.push(line.slice(1));
  }
  if (current) hunks.push(current);
  return hunks;
}

const RISKY_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\b(process\.env|os\.environ|getenv)\b/, reason: "touches environment / secrets surface" },
  { re: /\b(fetch|axios|XMLHttpRequest|https?\.request)\s*\(/, reason: "adds or changes a network call" },
  { re: /\b(eval|exec|spawn|execSync|child_process)\b/, reason: "executes code or shell commands" },
  { re: /\b(rm\s+-rf|delete|unlink|DROP\s+TABLE)\b/i, reason: "destructive operation" },
  { re: /"postinstall"|"preinstall"|"prepare"\s*:/, reason: "changes an install lifecycle script" },
  { re: /\b(password|token|secret|api[_-]?key|auth)\b/i, reason: "touches auth / secrets" },
  { re: /^\s*-\s*(if\s*\(|return|throw|assert|expect)/m, reason: "removes a check, guard or assertion" },
  { re: /\b(package\.json|tsconfig|vitest\.config|jest\.config)\b/, reason: "changes package / build config" },
  { re: /\b(test|spec)\.(ts|js|tsx|jsx)\b/, reason: "touches a test file" },
];

export function heuristicClassify(hunk: Hunk): Classification {
  const started = Date.now();
  // Risky patterns are checked FIRST: a hunk that exfiltrates env or adds
  // an install script is risky even if some of its lines look like strings.
  const hay = hunk.body;
  for (const { re, reason } of RISKY_PATTERNS) {
    if (re.test(hay)) {
      return { risk: "risky", reason, classifier: "heuristic", ms: Date.now() - started };
    }
  }
  if (isTrivialHunk(hunk)) {
    return { risk: "trivial", reason: "only comments, whitespace or a string typo", classifier: "heuristic", ms: Date.now() - started };
  }
  // A behaviour change we cannot prove trivial is risky by default:
  // the agent flags, never assumes.
  if (hunk.added.length > 0 || hunk.removed.length > 0) {
    return { risk: "risky", reason: "behaviour change, not provably trivial", classifier: "heuristic", ms: Date.now() - started };
  }
  return { risk: "out-of-scope", reason: "no code change", classifier: "heuristic", ms: Date.now() - started };
}

export async function classifyHunk(hunk: Hunk, apiKey?: string): Promise<Classification> {
  if (!apiKey) return heuristicClassify(hunk);
  try {
    const res = await geminiClassify(
      apiKey,
      "gemini-3.5-flash-lite",
      classificationPrompt(hunk.file, hunk.header, hunk.body),
    );
    const { risk, reason } = parseModelReply(res.text);
    return {
      risk,
      reason,
      classifier: "gemini-3.5-flash-lite",
      ms: res.ms,
      tokens: res.usage?.totalTokens,
    };
  } catch (err) {
    // Model failure is reported, never faked: fall back to the heuristic
    // and say so in the trace.
    const fallback = heuristicClassify(hunk);
    return { ...fallback, reason: `${fallback.reason} [gemini failed: ${(err as Error).message.slice(0, 120)}; heuristic fallback]` };
  }
}

/** Parse a model reply into a risk level. Unparseable or out-of-range
 *  output fails safe: risky. */
export function parseModelReply(text: string): { risk: Risk; reason: string } {
  try {
    const parsed = JSON.parse(text.replace(/```json|```/g, "").trim()) as { risk?: string; reason?: string };
    const risk = parsed.risk === "trivial" || parsed.risk === "risky" || parsed.risk === "out-of-scope"
      ? parsed.risk
      : "risky";
    return { risk, reason: parsed.reason ?? "model classification (no reason given)" };
  } catch {
    return { risk: "risky", reason: "model reply unparseable — fail safe: risky" };
  }
}

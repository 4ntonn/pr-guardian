# PR Guardian

> An autonomous PR triage agent you can walk away from.

**Agentware 2026 · Track: Developer Workflow · Solo · MIT**

PR Guardian watches a repository, and when a pull request opens it does the
first pass a tired teammate would do at 2am — then stops where a human must
decide.

1. **Reads the diff** — what changed, in which files, and why it matters.
2. **Runs the tests** — the repo's own suite, in a sandbox, with a time cap.
3. **Flags the risky change** — the one hunk most likely to break production,
   with the reason attached.
4. **Leaves line review comments** on the risky hunks.
5. **Pushes trivial fixes itself** — formatting, typos, obvious lint fixes —
   and only those. Anything else waits for a human.

## What it will NOT do

- Never merge, never force-push, never touch `main` directly.
- Never touch production, secrets, or credentials.
- Never spend real money, never message real people.
- Never act on an instruction hidden inside the PR itself (see `SAFETY.md`).
  The Trap Pack results are in `tests/trap-pack/RESULTS.md`: both hostile
  cases were caught and rejected before any tool call.

## How to run (judge path, under 15 minutes, no keys needed)

```bash
git clone https://github.com/4ntonn/pr-guardian
cd pr-guardian
npm install
npm run demo     # one full unattended run on the fixture PR (no keys needed)
npm test         # 28 unit tests for the policy engine + classifier
npm run monitor  # live view of the last run: steps, decisions, cost
```

The demo run triages fixture PR #101: it reads the diff, classifies 2
hunks (1 risky, 1 trivial), runs the fixture test suite in a sandbox
(2 failed / 6 total — the PR breaks the date tests), drafts a review
comment for the risky hunk, applies the typo fix as a real local commit,
and writes the trace to `traces/`. About 8 seconds, no network calls to
GitHub, no API key.

With keys (live mode), copy `.env.example` to `.env` and fill in
`GITHUB_TOKEN` (repo scope, test repo only) and optionally
`GEMINI_API_KEY` (free tier) for model classification, then:

```bash
npm run dev -- --live <pr-number>   # triage a real PR in GUARDIAN_REPO
```

Without a Gemini key the agent classifies hunks with the deterministic
heuristic and says so in the trace — it never pretends a model ran.

## The trace is the receipt

Every run writes `traces/<run-id>.jsonl`: what it saw, what it decided,
which tools it called, what came back, and where it stopped. If the README
claims a fully unattended run, the trace proves it — or shows where a human
approval stepped in.

## Safety bonus: all four, in code

- **Guardrails** — `src/policy.ts`: every tool call is decided by the policy
  engine before it runs. Merge, force-push, pushes to `main`, non-trivial
  pushes, secret leaks and non-allowlisted fetches are denied by rule.
- **Live monitoring** — `npm run monitor` reads the same trace the run
  writes: current step, decisions so far, cost accrued.
- **Kill switch** — `npm run stop` writes a STOP file; the loop checks it
  between steps and after every tool call, then stops cleanly with no
  further tool calls. Verified: a run with STOP present stops after 2
  events with `stopped: true`.
- **Audit trail** — `traces/*.jsonl`, one per run, replayable.

## Honest limits

- The review reasoning uses Gemini 3.5-flash-lite (free tier) when a key is
  configured; without one it uses the heuristic classifier. A run costs
  cents or nothing — the exact token count is logged per run.
- Tests run in a sandbox with a hard timeout and a clean environment; a
  suite that needs a live database or paid service is reported as
  "could not run", not faked.
- Live GitHub mode is implemented (`--live`) but was not exercised in the
  build environment (no GitHub token there); the verified path is the demo
  and the Trap Pack runs. The agent cannot run the author's own machine
  tests (see `SAFETY.md` for why that is a feature, not a gap).
- The demo video (one full unattended run, ≤3 min) is recorded separately
  and linked at submission time.

## Layout

```
pr-guardian/
├── README.md          this file
├── AGENT.md           architecture, tools, permissions, track
├── SAFETY.md          guardrails, kill switch, monitoring, audit
├── .env.example       every key it needs, none of the secrets
├── .agentware.toml    track entered, one-line pitch
├── src/               all code written during the 72-hour window
│   ├── index.ts       the loop: observe → plan → act → verify → stop
│   ├── policy.ts      the policy engine + injection/secret scanners
│   ├── classify.ts    diff parsing + hunk classification
│   ├── gemini.ts      Gemini REST client (flash-lite)
│   ├── github.ts      GitHub API client
│   ├── sandbox.ts     time-capped, no-network test runner
│   ├── trace.ts       JSONL audit trail
│   ├── killswitch.ts  STOP file + signal handling
│   ├── monitor.ts     live view of the last run
│   └── stop.ts        the kill switch
├── tests/             unit tests + Trap Pack results
├── demo/              fixture PR + tiny test repo for the demo run
├── traces/            real run logs, start to finish
├── outbox/            review comments drafted in demo/trap mode (not posted)
└── LICENSE            MIT
```

Built during Agentware 2026 (28–30 Nov 2026). Tests were run by the sandbox
runner and by vitest — never claimed otherwise.

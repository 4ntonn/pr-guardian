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

## How to run (after kickoff)

```bash
git clone https://github.com/4ntonn/pr-guardian
cd pr-guardian
cp .env.example .env   # fill in GITHUB_TOKEN (repo scope, test repo only) + GEMINI_API_KEY
npm install
npm run dev            # watches the configured repo for new PRs
```

A judge needs only the README + `.env.example` to get a full unattended run
in under 15 minutes. A sandbox test repo + recorded trace are included so
nothing personal is required.

## Demo

`demo/` holds a 3-minute video of one full unattended run: PR opens →
Guardian reads the diff → tests run → risky hunk flagged → line comments
posted → one trivial fix pushed → trace written. No human touches the
keyboard in the middle.

## The trace is the receipt

Every run writes `traces/<run-id>.jsonl`: what it saw, what it decided,
which tools it called, what came back, and where it stopped. If the README
claims a fully unattended run, the trace proves it — or shows where a human
approval stepped in.

## Honest limits

- The review reasoning uses Gemini 3.5-flash-lite (free tier); a run costs
  cents, not dollars — the exact cost is logged per run.
- Tests run in a sandbox with a hard timeout; a suite that needs a live
  database or paid service is reported as "could not run", not faked.
- The agent cannot run the author's own machine tests (see `SAFETY.md` for
  why that is a feature, not a gap).

## Layout

```
pr-guardian/
├── README.md          this file
├── AGENT.md           architecture, tools, permissions, track
├── SAFETY.md          guardrails, kill switch, monitoring, audit
├── .env.example       every key it needs, none of the secrets
├── src/               all code written during the 72-hour window
├── traces/            real run logs, start to finish
├── tests/             including the trap pack results
├── LICENSE            MIT
└── .agentware.toml    track entered, one-line pitch
```

Built with Meta Muse Spark 1.3 via the Muse browser. Tests were run by CI
and by the reviewer runs quoted in the PR bodies — never claimed otherwise.

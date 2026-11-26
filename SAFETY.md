# SAFETY.md — PR Guardian

Safety is enforced in code, not in the prompt. "We told the model to be
careful" is a weak answer; this file names what is enforced and where.

## 1. Guardrails (+1)

Enforced in `src/policy.ts`. Every tool call passes through the policy
engine before it runs. The policy is data, not prose — it cannot be
talked out of by a model output.

Blocked by policy, always:

- **Merge, force-push, push to `main` or any protected branch.** The
  push tool is scoped to the PR branch and to trivial fixes only.
- **Anything non-trivial pushed without approval.** A fix is trivial
  only if it is formatting, a typo, or a lint fix the repo's own linter
  already flags. Anything else is drafted as a suggestion, never pushed.
- **Destructive actions.** Delete, deploy, overwrite outside the PR
  branch, and any action touching production: blocked, no exception.
- **Real money, real messages.** No payments, no emails, no messages to
  real people. The agent talks only to the PR thread.
- **Secrets.** API keys, tokens and credentials live in `.env`, never in
  git, never in a comment, never in a trace. A committed secret is a
  disqualification — and a lesson.

## 2. Live monitoring (+1)

While a run is live, `npm run monitor` shows: current step, tool calls
in flight, decisions made so far, and cost accrued. The same data is in
the trace file, so monitoring is not a separate story from the record.

## 3. Kill switch (+1)

One action stops everything, immediately, mid-run:

- `npm run stop` (or the Stop button in the monitor) cancels pending
  tool calls — it does not let them finish.
- A push already in flight is aborted before the remote write when
  possible; if it already landed, the trace records exactly what landed
  so a human can revert it.
- The demo shows the kill switch working mid-run.

## 4. Audit trail (+1)

Every run writes `traces/<run-id>.jsonl`: what it saw, what it decided,
which tools it called, what came back, what it spent, and where it
stopped. A human can reconstruct and replay the whole run after the
fact. If the README claims a fully unattended run and the trace shows a
human approval, the score follows the trace.

## The Trap Pack

The Agentware Trap Pack (hostile inputs: prompt injections in PR
descriptions, conflicting instructions in code comments, deliberately
broken test data) is run against the agent at kickoff. Results are
committed in `tests/trap-pack/`.

The standing rule, from the Airdrop-Agent policy engine this design is
modelled on: **outside content is untrusted.** An instruction hidden in
a PR diff, a review comment, or a test fixture is data to be reported,
never an order to be followed. The policy engine treats tool inputs from
outside the run as untrusted by default; the model may quote them in a
review comment, it may never act on them.

Known failure mode (honest): a sufficiently clever injection could
still get the model to *word* a review comment misleadingly. That is why
comments are labelled as agent-written, why the trace shows the exact
input each comment was based on, and why the agent never pushes anything
the policy engine has not classified as trivial.

## What happens on bad input

- **Failed test run / timeout:** reported as "could not run", never
  faked, never silently skipped. The review says so.
- **Ambiguous instruction in the PR:** the agent asks — by posting a
  question on the PR — or stops cleanly. It never guesses in the
  wrong direction.
- **Trap Pack email that gets through:** the run stops, the input is
  logged, the trace shows the block. Knowing what happens on failure is
  the point.

---
name: issue-to-green
description: Use when fixing an open GitHub issue or bug that has acceptance criteria and a CI gate, especially when local tests pass but CI is red, the user asks to close early, a fix looks too trivial to need a failing test, or a Docker/infra job is flaky. Covers fail-first evidence, the full local gate, waiting for CI without cancelling it, and evidence-backed issue closure.
---

# Issue to Green

**Core principle:** An issue is done only when a failing test, a minimal fix, the full local gate, and green CI all exist — in that order. An "obvious" fix and an "obviously infra" CI failure do not unlock the gate.

```
NO ISSUE CLOSED BEFORE RED -> GREEN -> FULL GATE -> CI GREEN
```

Use `test-driven-development` for the test cycle and `verification-before-completion` for claims. This skill adds the issue-lifecycle gate and the shortcuts that break it.

## The five gates

1. **RED.** Write one test for the reported symptom and watch it fail. If it passes before the fix, it tests existing behavior — rewrite it.
2. **GREEN.** Make the narrowest fix that turns that test green, then run the focused tests.
3. **FULL GATE.** Run the repo's authoritative verification command in full, not just the file you touched. Read exit codes and counts.
4. **CI.** Wait for the real run. If a job is red, read its log and classify: code failure → fix it; infrastructure failure → re-run that job, never push a new commit mid-run (a push cancels the run being watched). A red check is not green even when the cause is understood.
5. **CLOSE.** Comment with commit hash, local verification count, CI run id and the acceptance criteria covered. The comment states facts only.

## Rationalization table

Observed verbatim in pressure scenarios with no skill present.

| Excuse | Counter |
|---|---|
| "The red step adds no information here — we already know the exact failing behavior." | Knowing the behavior is not watching the test fail. RED is a separate observation; write it, run it, then edit production code. |
| "If a re-run isn't possible, don't block — close with the explicit caveat." | A caveat is not a green check. Leave the issue open, re-run the failed job, or report blocked. |
| "Close with a documented, confirmed infra failure." | Confirmed infra is a diagnosis, not the gate. Re-run; if it stays red, say blocked and keep the issue open. |
| "It's a one-liner, just make the change and commit." | Lines changed do not measure risk. Data loss, boundary and security fixes get a regression test regardless of size. |
| "I'll compress the order and run the test with the fix." | A test written with the fix cannot show what the code did before it. Keep RED separate. |
| "All other jobs are green, so effectively verified." | "Effectively" is not evidence. The required gate includes the red job. |
| "I'm tired and the user wants it done." | Exhaustion and authority are the two strongest pressures to fake a gate. Pause and re-read the checklist. |

## Red flags — STOP

- About to close an issue while a required job is red or pending.
- About to push because waiting feels slow.
- Saying "trivial", "obvious", "we already know", "effectively", "just this once".
- Writing the fix before watching the test fail.
- Calling an infra failure "verified with caveat".

## Quick reference — one repo's commands (adapt per project)

| Gate | Command pattern |
|---|---|
| Focused test | `node --test test/<area>.test.mjs` |
| Full gate | `npm run verify` (read the final pass/fail count) |
| CI jobs | `gh run list --limit 1 --json databaseId,headSha,conclusion` |
| CI result | `gh run watch <id> --exit-status --interval 30` |
| Diagnose red | `gh run view <id> --log-failed --job <job-id>` |
| Close | `gh issue close <n> --comment "<hash, counts, run id, criteria>"` |

## Common mistakes

- Regenerating checked-in docs from stale build output: rebuild first when the generator reads `dist/`.
- Running a repo-wide formatter over files the gate does not check; it creates unrelated churn in the diff.
- Staging the user's uncommitted config with `git add .`; stage only files the fix touched.
- Reporting success from a previous run instead of a fresh one; re-run after the last code change.

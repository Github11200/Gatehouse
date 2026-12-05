# Harness

Project instructions in `CLAUDE.md` and `AGENTS.md` designate Claude Code (Opus), with the pstack and ECC plugins, as the lead setup. The build handoff in `PROGRESS.md` records pi as the main implementation builder; Claude handled spec-guard and the orders/concurrency worker. This distinguishes the prescribed lead setup from the recorded implementation work.

Subagents ran through the herdr app with `hc run`: pi used gpt-6.2-sol for complex work and gpt-6.1-terra for simpler work; opencode used gpt-6.2-sol for black-box QA; GitHub Copilot produced the independent security review in `SECURITY-REVIEW.md`; Claude produced the spec checklist in `ACCEPTANCE.md` and worked on orders/concurrency.

```text
SPEC.md -> ACCEPTANCE.md -> lead scaffold, schema and shared helpers
        -> one worker per disjoint file set -> lead reviews diffs
        -> QA verification + independent security review at milestones
```

`PROGRESS.md` is the handoff log for worker ownership, reviews and verification.

## Harness files

- `CLAUDE.md`, `AGENTS.md` — project instructions.
- `.claude/` — Claude Code agents, commands and skills.
- `.opencode/`, `opencode.json` — opencode agents, commands, skills and configuration.
- `prompts/` — kickoff, break-it and midway-change prompts; `prompts/briefs/` holds the worker briefs.
- `harness-tests/smoke-checklist.md` — harness smoke checklist.
- `PROGRESS.md` — handoff log.
- `ACCEPTANCE.md` — testable spec checklist.
- `SECURITY-REVIEW.md` — independent security review.
- `DECISIONS.md` — choices where the spec is silent.

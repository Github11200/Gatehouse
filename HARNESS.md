# Harness

This file covers the agent setup used to build and test Gatehouse, and where each harness file lives. The app is described in [README.md](README.md).

## Agent setup

| Part | What it did |
|---|---|
| Claude Code (lead) | Main session. Read the spec, set the architecture, wrote shared helpers, reviewed every worker diff, merged fixes, ran the final gates. |
| pstack `poteto-mode` | Task router. Restates the goal, picks a playbook, and routes steps to specialist skills (`interrogate`, `thermo-nuclear-review`, `verify`, `tdd`, `spec-guard`). Started first, as `CLAUDE.md` requires. |
| ECC plugin | Planning (`/ecc:plan`), `/security-scan` and AgentShield (`npx ecc-agentshield scan`). |
| herdr-app and `hc` | Ran every subagent in its own terminal: `hc run` to start one, `hc send` / `hc wait` / `hc read` to steer and collect it, `hc kill` / `hc rm` to remove it when done. |
| Subagents | Claude Sonnet and Opus (spec-guard, orders and concurrency, reviews), pi (main implementation builder), opencode (black-box QA), GitHub Copilot (independent security review, fix waves, live checks). `docs/PROGRESS.md` records which tool and model owned each task. |

Three roles, from `CLAUDE.md`:

| Role | Owns | Definition |
|---|---|---|
| Builder | Implementation, slice by slice, test first, spec values in `src/config.ts` | `.claude/agents/builder.md` |
| Spec-guard | `docs/ACCEPTANCE.md` and the final "does it do what the spec says" gate | `.claude/agents/spec-guard.md`, skill `spec-guard` |
| Break-it | Adversarial QA and security pass. Always a fresh agent, never the one that wrote the code. | `.claude/agents/break-it-tester.md`, `prompts/break-it.md` |

Each worker got a brief with a small, exact scope: a disjoint set of files to build, or one test or scanner to run. The lead merged nothing it had not reviewed.

![Agent harness: spec-guard, lead, parallel builders, review, break-it and fix agents](docs/agent-harness.svg)

<details>
<summary>Text version</summary>

```text
docs/SPEC.md + Addendum A + Addendum B
  -> spec-guard: docs/ACCEPTANCE.md (testable checklist)
  -> lead: scaffold, schema, shared helpers, config
  -> builders in parallel, one per disjoint file set (briefs in prompts/briefs/)
  -> lead reviews diffs, runs the suite
  -> break-it, security review, scanners
  -> one fix agent per finding, then the full suite again
```

</details>

## Final test pipeline (2026-12-05)

The last run before submission added no features. Each phase ran as `hc` subagents with written briefs. Each agent wrote a report, and the lead fixed every confirmed finding (critical, high, medium and low), each with a regression test.

![Final test pipeline: phases 0 to 6](docs/test-pipeline.svg)

<details>
<summary>Text version</summary>

```text
phase 0  clean clone + working-tree diff -> docker compose up (12.0 s to health)
         -> verify skill + walkthrough.sh (main 154/154, expiry 11/11, webhook 21/21)
         -> restart keeps data, down -v empties it
   |
phase 1  npm run typecheck (clean) + npx vitest run (48 files, 628 tests)
         + live suites: e2e 43/43, live-concurrency 15/15, fuzz 1/1
   |
phase 2  8 edge-case agents in parallel, one test file each:
         auth, precedence, teams, money, promo, seats, transfers, io
   |
phase 3  scanners, one agent each, read-only: Semgrep, CodeQL, OSV-Scanner,
         gitleaks + TruffleHog, Trivy, live (ZAP, Nuclei, SecLists)
   |
phase 4  live Addendum B races over HTTP (promo cap, same-user promo, same key,
         overlapping seats, transfer vs check-in / refund / transfer)
   |
phase 5  review: interrogate adversaries (money + seats, access + transfers)
         and thermo-nuclear reviews (security, code quality); lead fixes
         every confirmed finding with a regression test
   |
phase 6  cleanup and docs: README.md, HARNESS.md, DECISIONS.md,
         docs/ACCEPTANCE.md, docs/PROGRESS.md, docs/SECURITY_FINDINGS.md
```

</details>

Results and fixes are in `docs/SECURITY_FINDINGS.md` and the final section of `docs/PROGRESS.md`.

## Where the harness files live

| Path | What it is |
|---|---|
| `CLAUDE.md` | Project instructions for Claude Code: start order, build loop, roles, security, definition of done |
| `AGENTS.md` | Identical copy of `CLAUDE.md` for agents that read `AGENTS.md` (pi, opencode, Copilot) |
| `.claude/agents/` | Claude Code subagent definitions: `builder`, `spec-guard`, `break-it-tester` |
| `.claude/commands/` | Slash commands: `kickoff`, `midway-change`, `break-it` |
| `.claude/skills/` | Project skills: pstack skills, `spec-guard`, `break-it`, `build-secure-app`, and `verify` |
| `.claude/skills/verify/` | Project verification skill: `SKILL.md` (launch, drive, evidence, cleanup), `walkthrough.sh` (curl + jq walkthrough of the live API), `features/` (per-feature notes) |
| `.agents/skills/` | The same pstack skills for agents that read `.agents/` (pi, opencode) |
| `skills-lock.json` | Pinned source commit and hash of each installed pstack skill |
| `.opencode/` | opencode agents, commands and skills (mirrors `.claude/`) |
| `opencode.json` | opencode config: model and `AGENTS.md` as instructions |
| `prompts/kickoff.md` | Kickoff prompt: `poteto-mode`, then `/ecc:plan`, then `docs/ACCEPTANCE.md` |
| `prompts/midway-change.md` | Procedure for the midway spec change |
| `prompts/break-it.md` | Break-it checklist for the 6 pm freeze |
| `prompts/briefs/` | Worker briefs from the build; `prompts/briefs/fixes/` holds one brief per fix agent |
| `harness-tests/smoke-checklist.md` | The 45-minute smoke checklist |
| `test/perf/` | Load test: `load.ts`, `seed.sql`, `README.md` with method and results |
| `docs/PROGRESS.md` | Handoff log: subagent ownership, timeline, verification |
| `docs/ACCEPTANCE.md` | Spec checklist with evidence per item |
| `DECISIONS.md` | Calls made where the spec is silent |
| `docs/SECURITY_FINDINGS.md` | Scanner and review results, fixed and open items |

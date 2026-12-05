# Antler x Medina — Harness Hackathon

Solo, 10:00am–7:00pm, Saturday 5 December 2026, 214 King St W, Toronto.
Everyone builds the same app from the same spec, revealed at kickoff. Then we try to break what you built. Midway, expect an unexpected change to the spec.
Several Antler portfolio companies are hiring in the room — they are watching for people who can actually ship with AI.

This file is the project instructions. Per Jinay's global `AGENTS.md`, this project file and what he asks for in chat take priority over the global one.

## Start — do this first, in this order

1. `/poteto-mode <paste the spec>` — pstack is the task router. It restates the goal, picks a playbook, and routes steps to specialist skills. It does not auto-invoke, so this file tells you to run it.
2. `/ecc:plan "<paste the spec>"` — ECC restates the plan and waits for approval before touching code. Then TDD: failing test first, then implementation.
3. Spec-guard turns the spec into `docs/ACCEPTANCE.md` — a checklist of testable behaviours, must-have / nice-to-have / out of scope. Nothing is done until that checklist is green.

## The loop — keep going until the acceptance checklist is green

```
build one slice -> test it -> break-it subagent (fresh, herdr) -> fix top 3 only
  -> re-test -> commit every 45 min -> next slice
```

- Build the smallest vertical slice first: one happy path, end to end, with a test.
- Only then add features, one at a time, with a test for each.
- Cap each fix loop at 3 retries, then escalate to Jinay with the exact failure and what you tried. Do not loop forever.
- Keep running notes: the exact commands to install, run, and use the app. If a judge cannot run it in 2 minutes, it does not count.
- Every 45 minutes: run the full test suite, commit, and check the app still runs from a clean start.

## Midway spec change — Sonnet job, not Opus

1. Spec-guard updates `docs/ACCEPTANCE.md` and re-prioritises: what is now must-have, what is cut.
2. Update the single config / constants file first.
3. Grep for the old value everywhere — no silent leftovers.
4. Re-run the full suite before building anything new on top of it.
5. If a feature now conflicts with the change, cut the feature, not the change.

## Roles — only 3

- **Builder / Engineer** — main agent, Opus high. Owns implementation, slice by slice, tests first, config in one place.
- **Spec-guard / PM-lite** — owns `docs/ACCEPTANCE.md` and the final gate: does the app actually do what the spec says?
- **Break-it / QA + Security** — a fresh subagent, never the agent that wrote the code. Runs the tests, tries input/security/state attacks, reports pass/fail with evidence.

## Security — behind the scenes

- ECC `/security-scan` after every big change, and AgentShield (`npx ecc-agentshield scan`) before the 6pm freeze. AgentShield scans config/prompts/hooks/secrets — it does not pen-test the running app, so the break-it checklist is still a separate adversarial pass.
- At 6pm: pstack `/interrogate` (three models try to break the diff) + `/thermo-nuclear-review`, then ECC `/security-scan`.
- All user input is untrusted until validated. See `.claude/skills/break-it/SKILL.md`.
- Never open, print or edit secrets files (`.env`, `secrets.h`, credential configs) unless asked. Do not send secrets to free models.

## Rules for the agent

- Be concise. Lead with the answer. Use a table for comparisons and an ASCII diagram for pipelines or data flow.
- Look for existing code and scripts first, and reuse them. Keep it simple and readable.
- No extra scripts, docs, reports or wrapper functions unless asked. Change only what the task needs. Delete temporary files you created.
- Commit or push only when asked.
- Never hardcode spec values that could change midway. Put them in one config / constants file.
- Keep modules small and single-purpose: routes, logic, storage, and UI separated, so a midway change touches one file, not ten.
- Prefer boring, well-tested code over clever code. No new framework at kickoff.
- Do not add a dependency without a reason written in one line. Each dependency is a breakage risk.
- If a test fails, fix the code or the test — never delete a failing test to make the suite green.
- Before saying a feature is done, run it yourself: `npm test` / `pytest`, then the app, then the happy path by hand. Use `/create-verification-skill` so you can run the real app and prove your own work.
- UI: keep it minimal — no boxes inside boxes, no filler badges or labels, no "demo" wording. Consistent spacing, fonts and button styles. Check phone, tablet and desktop sizes.
- Subagents: "spawn a subagent" means the herdr skill (`~/.agents/skills/herdr/SKILL.md`) — use herdr-app and `hc`, never the herdr TUI. Give each one a small, exact scope, use cheaper models for simple work, and remove finished ones you started. In Claude Code, a break-it subagent is `hc run --bg --name breakit --cwd <repo> claude "…"`, or `opencode` (launch, `hc wait`, then `hc send` — opencode takes no prompt as an argument).

## Definition of done, per feature

- [ ] Happy path works from a clean run
- [ ] One test for the happy path, one for the main edge case
- [ ] Invalid input is rejected with a clear error, not a crash
- [ ] Run notes updated if the command changed
- [ ] Acceptance checklist item ticked, with evidence

## At 6:00pm — freeze

- Stop adding features. Run the break-it checklist in `prompts/break-it.md`.
- Fix only crashes, security holes, and broken happy paths.
- Rehearse a 60-second walkthrough: what it does, one hard thing you handled, one thing you would do next.

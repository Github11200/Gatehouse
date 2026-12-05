---
name: build-secure-app
description: Build a secure, adaptable app fast for a solo hackathon. Use when a spec lands at kickoff, when starting a new feature, or when a midway spec change arrives.
---

# Build skill — ship a secure, adaptable app fast

Start with `/poteto-mode`, then `/ecc:plan`. Work in this order, and do not skip a step.

## 1. Spec first (15 minutes, no code)
- Rewrite the spec as a checklist of testable behaviours in `docs/ACCEPTANCE.md`.
- Mark each one: must-have, nice-to-have, out of scope.
- Note every ambiguous rule and pick the simplest reading — write the choice down, so you can change it in one place later.

## 2. Skeleton (30 minutes)
- Project layout, one config file for all spec values, one place for validation.
- One route / screen, one data model, one happy-path test, all green.
- README with install, run, and walkthrough commands.

## 3. Features, one at a time
For each feature:
- Write the test first, in plain words: input, expected output, edge case.
- Implement the smallest thing that passes.
- Validate at the boundary: reject bad input early, with a clear message.
- Commit with a message that says what changed and why.

## 4. Midway change drill
When the change is announced:
- Update the config / constants file first.
- Grep for the old value everywhere — no silent leftovers.
- Re-run the full suite before building anything new on top of it.
- If a feature now conflicts with the change, cut the feature, not the change.

## 5. Hiring signal
Judges and hiring reps remember: a clean README, a run that works first try, tests that actually run, and a calm answer to "what would you do next?"
Keep a short NOTES.md: decisions you made, trade-offs, and what you would do with another hour.

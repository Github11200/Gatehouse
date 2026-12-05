---
name: break-it
description: Adversarially test your own app before judges do. Use at 6pm, after every big change, or when asked to try to break the app, find security holes, or check edge cases.
---

# Break-it skill — run this on your own app before the judges do

The second half of this hackathon is adversarial: they will try to break what you built. Run every check below, fix what fails, and keep a note of what you fixed — that is a good story for the hiring reps.

Use pstack `/interrogate` and `/thermo-nuclear-review` at 6pm, then ECC `/security-scan`. ECC AgentShield scans config, not the running app — this checklist is the running-app pass.

## Input & validation
- [ ] Empty strings, very long strings (10k+ chars), unicode, emoji, and nulls in every text field
- [ ] Numbers: 0, negative, huge, decimal where an integer is expected, NaN
- [ ] Dates in the past, far future, and invalid formats
- [ ] Duplicate submissions / double-clicks — is the second one rejected or safely idempotent?
- [ ] Missing required fields — clear error, no crash, no partial save

## Security
- [ ] HTML / script tags in text fields — are they escaped on display, never executed?
- [ ] SQL / NoSQL injection strings in search and login fields (`' OR 1=1 --`, `$where`, etc.)
- [ ] Path traversal in any file or id parameter (`../`, absolute paths)
- [ ] Auth: can you reach a protected route / action without logging in? Can user A see or edit user B's data by changing an id?
- [ ] Secrets: no API keys, tokens, or passwords in code, git history, or the UI

## State & concurrency
- [ ] Refresh mid-flow — does the app recover, or lose everything?
- [ ] Two tabs / two rapid actions — does state corrupt or double-charge / double-create?
- [ ] Back button, reload, and offline-then-online — graceful, not a blank screen

## The midway change
- [ ] Change one spec value (a limit, a label, a rule) in your config file only — does the app follow it everywhere?
- [ ] Rename a field — how many files change? If it is more than two, your modules are too coupled.

## Walkthrough-proofing
- [ ] Clean install + clean run, from the README commands only
- [ ] No console errors on the happy path
- [ ] Works with the sample data in the spec, not just your test data

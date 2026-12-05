# Break-it prompt — run at 6pm, and after every big change

Spawn a fresh break-it-tester subagent via herdr — never the builder. Use the break-it skill.

Try to break the app, report pass / fail with the exact input and behaviour, rank the breaks worst first, then fix only the top three, with a test for each fix.

At 6pm, also run pstack `/interrogate` and `/thermo-nuclear-review`, then ECC `/security-scan` and `npx ecc-agentshield scan`.

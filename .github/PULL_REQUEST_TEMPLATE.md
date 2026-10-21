## What phase does this implement?

Link to the specific `docs/PLAN.md` phase: {{PHASE_LINK_OR_NUMBER}}

## Which SPEC.md requirement(s) does this satisfy?

{{REQUIREMENT_REFS}}

## Verification

- [ ] Ran the phase's verification command locally and it passed: `{{COMMAND}}`
- [ ] All CI gates green (build, typecheck, lint, SAST, dependency scan, secret scan, tests)
- [ ] `code-reviewer` subagent run against this diff, verdict: {{PASS | NEEDS CHANGES, resolved}}
- [ ] `security-reviewer` subagent run if this touches auth/data-access/dependencies/external input, verdict: {{N/A | PASS}}

## Out of scope / follow-ups

<!-- Anything noticed but deliberately not addressed here, keeps this PR scoped
to its phase instead of growing to cover unrelated improvements. -->

-

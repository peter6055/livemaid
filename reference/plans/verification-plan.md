# How to Write a Verification Plan (Testplan)

A verification plan defines **what** must be verified, not how to verify it. Write it before
implementing, or alongside the fix, and use it as the checklist that decides whether the work is
done. Structure adapted from the OpenHW CORE-V verification-plan guidance, translated to this
repository's toolchain.

## Rules

- State behaviors and their observable outcomes. Do not describe implementation steps.
- Every scenario needs a pass/fail criterion that a command, spec, or screenshot can settle.
- Cover the negative and edge paths, not just the happy path.
- Name the spec file that automates each scenario, or mark it `manual`.
- Keep the plan in the issue or PR description (or `implementation_plan.md`); link it from the issue.

## Structure

### 1. Scope

- **Feature / fix:** what is being verified, with the issue or PR link.
- **Out of scope:** adjacent behavior this work deliberately does not touch.

### 2. Test layers

| Layer           | Tool                            | Location                     | Command                    |
| --------------- | ------------------------------- | ---------------------------- | -------------------------- |
| Unit            | Vitest                          | `tests/unit/**/*.test.ts(x)` | `npm run test`             |
| Component / UI  | Vitest + jsdom                  | `tests/unit/**/*.test.tsx`   | `npm run test`             |
| E2E             | Playwright                      | `tests/e2e/**/*.spec.ts`     | `npm run test:e2e`         |
| E2E (auth mode) | Playwright + MongoDB            | `tests/e2e/auth/**`          | `npm run test:e2e:auth`    |
| Manual browser  | Playwright script or agent tool | —                            | screenshots per checkpoint |

### 3. Scenarios (BDD)

| ID    | Requirement    | Given           | When                 | Then                 | Layer | Spec              |
| ----- | -------------- | --------------- | -------------------- | -------------------- | ----- | ----------------- |
| VP-01 | _one behavior_ | _initial state_ | _single user action_ | _observable outcome_ | unit  | `tests/unit/`     |
| VP-02 | _edge case_    | _initial state_ | _single user action_ | _observable outcome_ | e2e   | `tests/e2e/auth/` |

One behavior per scenario. Split a `When` that performs two actions.

### 4. Checklist for this editor

Include the rows that apply to the change:

- **Invalid Mermaid syntax** preserves the last valid canvas render and surfaces the error in code.
- **Undo/redo** restores canvas edits made through the shared code-change path.
- **Zoom/pan during interaction** does not jump overlay geometry or deselect.
- **Overlay interactions** stop pointer propagation (no pan/zoom/deselect underneath).
- **Auth off vs on**: the flow works in standalone mode, and in workspace mode obeys workspace
  scoping and role rules.
- **MongoDB unavailable**: preference routes report 503 instead of throwing; diagrams still load.
- **Demo mode**: read-only, no writes persisted.

### 5. Evidence

A plan is only satisfied when each row has evidence:

- The command and the tail of its output (e.g. `npx vitest run` → `68 files / 783 tests passed`).
- **Proof of detection** for bug fixes: run the new test against the unfixed code and show it fails,
  then show it passing after the fix.
- Screenshots at each meaningful checkpoint for UI flows (see [`../standards/testing.md`](../standards/testing.md)).

### 6. Regression

List the existing features at risk and their BDD scenarios as described in
[`regression-plan.md`](./regression-plan.md).

### 7. Completion criteria

- [ ] Every scenario has a recorded pass/fail result.
- [ ] Automated specs exist for each non-manual row.
- [ ] `npm run prepush` passes.
- [ ] Screenshots attached for UI changes.

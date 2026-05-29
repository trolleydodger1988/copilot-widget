# Chain autonomy implementation plan

## Goal

Make the local `CHAIN` workflow more AFK and reliable by reducing manual seed commands, persisting safe resume state, hardening review-stage baton passing, and carrying the baton through final PR publication.

## Current blocker

- A `done` review verdict currently stops after the final review handoff, so the last push/PR step is still manual and can break the baton flow.

## First slice

1. Fix reviewer-stage access to `chain_transition`.
2. Add a local per-issue chain ledger so the extension can persist branch, stage, chunk, review round, depth, max commits, latest handoff, handoff `HEAD`, and last verdict.
3. Let `CHAIN issue=<n>` hydrate missing metadata from that ledger while keeping explicit prompt metadata as the source of truth when provided.
4. Add safety guards so stale or completed ledger state does not silently resume on the wrong branch.

## Second slice

1. Add a dedicated `release` stage and `chain-release` agent for unattended final wrap-up.
2. Keep the final review handoff as the baton into release instead of asking the reviewer to create the PR.
3. Mark the ledger `release_pending` until the extension can verify an open PR for the branch.
4. Allow a short `CHAIN issue=<n>` command to resume a failed or interrupted release session safely.

## Design notes

- The handoff markdown remains the human-readable baton-pass artifact.
- The ledger is machine state for resume/bootstrap only.
- Explicit `CHAIN key=value` metadata must override ledger values.
- Ledger hydration should be skipped when the current branch does not match the recorded branch.
- Completed chains should not auto-resume without an explicit reset/fresh signal.
- Final chain completion should mean "open PR verified," not merely "reviewer said done."

## Immediate validation

1. Reproduce the `reviewer` + `chain_transition` problem with a focused Copilot smoke test.
2. Patch the reviewer path and confirm the tool becomes callable.
3. Validate extension syntax with `node --check`.
4. Run a focused chain smoke using the new shorthand bootstrap once the ledger exists.

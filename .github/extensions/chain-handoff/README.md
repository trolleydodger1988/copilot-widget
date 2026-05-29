# chain-handoff

Local Copilot CLI extension for staged, baton-pass workflows across fresh sessions.

This extension is designed for **local-only chained sessions** where a coding agent works one commit-sized chunk, creates a handoff, and then a fresh Copilot session picks up from that handoff. It currently supports a three-stage flow:

1. `implement` -> run with `coder`
2. `review` -> run with `reviewer`
3. `release` -> run with `chain-release` after the reviewer records `done`

It also exposes a worktree-aware launch surface for the native CLI `Agent`:

- `/chain` slash command for human-driven launches
- `chain_launch` tool for agent-driven orchestration, including `/fleet`
- `/chain-status` slash command for human-driven monitoring
- `chain_status` tool for agent-driven monitoring and control-plane summaries

## What it does

When a prompt contains `CHAIN`, the extension:

1. Parses chain metadata from the prompt
2. Hydrates missing chain metadata from a shared local per-issue ledger when a prior handoff already exists
3. Injects hidden context so the agent knows its stage, chunk, and budget
4. Watches for a real commit during implement sessions
5. Requests a handoff file on the normal idle path after the chunk is complete
6. Keeps baton-pass progress moving once a real commit or review verdict exists, even if attached shell background tasks from the current session are still present
7. Launches a fresh `copilot --yolo` session for the next stage in Windows Terminal when `wt.exe` is available; issue-backed chains target a dedicated per-issue window so the first launch opens a new window and later handoffs open new tabs there, otherwise a new PowerShell window
8. Injects the authoritative handoff into the next agent's startup context
9. When a reviewer records `done`, keeps the final review handoff as the baton and launches a dedicated release session to push the branch and create or update the PR

When `/chain` or `chain_launch` is used, the extension additionally:

1. Resolves the GitHub issue title and chain defaults
2. Creates or resumes a dedicated git worktree for that issue
3. Uses one worktree per issue chain, reusing it across `implement`, `review`, and `release`
4. Launches the stage-appropriate Copilot session in that issue chain's Windows Terminal window from the worktree; the first launch creates the window and later resumes or handoffs add tabs there
5. Returns structured launch status including issue, branch, worktree path, stage, and launch outcome

When `/chain-status` or `chain_status` is used, the extension additionally:

1. Reads the shared local CHAIN ledger for one or more issues
2. Normalizes lifecycle-aware status across `launch`, `active`, `waiting`, `blocked`, `stopped`, `release_pending`, and `complete`
3. Enriches entries with lightweight live checks like worktree existence and authoritative handoff presence
4. Checks for an open PR only when the recorded branch/status context makes that relevant
5. Returns either the default attention view, specific issues, or the full ledger surface

The extension also marks the injected handoff as **CURRENT** or **STALE/CAUTION** based on:

- handoff source `HEAD` vs current `HEAD`
- whether the working tree is already dirty at startup

It also persists local machine state in the shared repo-root `.github\agents\handoffs\CHAIN-LEDGER.json` so worktrees for the same repository can resume from the last authoritative handoff without retyping the full `CHAIN` directive.

## Files this workflow relies on

- `extension.mjs` - thin bootstrap that starts the chain-handoff extension runtime
- `src/entrypoint.mjs` - runtime wiring for tools, hooks, event listeners, and process handlers
- `src/chain-launch.mjs` - issue parsing, worktree provisioning, and external session launch orchestration
- `src/status.mjs` - shared status aggregation, default attention filtering, and live enrichment checks
- `.github\skills\handoff\SKILL.md` - instructions for generating handoff files
- `.github\skills\handoff\templates\HANDOFF.md` - handoff template
- `.github\agents\chain-orchestrator.agent.md` - dedicated control-plane profile for planning, launching, resuming, and monitoring CHAIN work
- `.github\agents\handoffs\HANDOFF-YYYY-MM-DD_HH-MM.md` - generated baton-pass handoffs

## Launching issue chains

Use `/chain` when you want the extension to set up the branch, worktree, and fresh Copilot session for one or more GitHub issues.

Examples:

```text
/chain issue 897
/chain issues 34, 65, 43
```

The default behavior is:

- branch naming: `issue/<number>-<slug>`
- worktree root: a sibling `<repo>.worktrees` directory next to the shared repository root
- runtime hydration: on create/resume, CHAIN attempts to reuse shared local runtime artifacts by provisioning `.env` and `.venv` from the shared repository root into the issue worktree (link-first with a safe `.env` file-copy fallback when needed)
- stage entrypoint: `implement` with `coder`, unless a resumable chain already exists in the ledger
- terminal routing: issue-backed launches target a named Windows Terminal window per repo + issue, so the first launch opens a new window and later handoffs or resumes reuse that same window as new tabs
- resume semantics: if an active chain already exists for an issue, CHAIN reuses its worktree and resumes the recorded stage instead of starting over

The `chain_launch` tool exposes the same behavior to agent sessions. This is the preferred path for orchestrator-style native `Agent` sessions and `/fleet` runs, because it gives the agent a governed way to create or resume issue chains without manually using raw git worktree commands.

## Operator relaunch recovery

By default, CHAIN suppresses a new launch for any issue that already has a recent `launch` ledger entry (within the 2-minute in-flight window). This prevents duplicate sessions from being spawned during the normal handoff cycle.

When a launch appears stuck — for example, a Windows Terminal window did not appear, or the existing window is buried behind other windows — operators can override this behavior explicitly.

### Force-relaunch

Use `--force-relaunch` to bypass the in-flight suppression and trigger a new launch even if a recent launch entry exists:

```text
/chain issue 897 --force-relaunch
/chain issues 84 99 --force-relaunch --max-commits 10
```

As a tool argument:

```json
{ "issues": [897], "force_relaunch": true }
```

### Relaunch modes

Use `--relaunch-mode` (or `relaunch_mode` in the tool) to control how the session window is opened:

| Mode | Behavior |
|---|---|
| `default` | Appends a new tab to the named per-issue Windows Terminal window (standard behavior) |
| `focus` | Sends a `focus-tab` command to the named window to surface it without opening a new tab (best-effort, non-fatal) |
| `new_window` | Opens a fresh Windows Terminal window instead of reusing the named target |

Examples:

```text
/chain issue 897 --relaunch-mode focus
/chain issue 897 --force-relaunch --relaunch-mode new_window
```

As tool arguments:

```json
{ "issues": [897], "relaunch_mode": "focus" }
{ "issues": [897], "force_relaunch": true, "relaunch_mode": "new_window" }
```

**Recovery recipe — window appears stuck or missing:**

1. Check `/chain-status issue 897` to confirm the ledger shows `launch` status.
2. If the in-flight window has expired (> 2 minutes), a plain `/chain issue 897` will retry automatically.
3. If the window is still within the in-flight window and appears stuck, use `--force-relaunch` to bypass suppression.
4. If the window opened but is buried, use `--relaunch-mode focus` to surface it.
5. If focus fails and you want a guaranteed fresh window, combine both: `/chain issue 897 --force-relaunch --relaunch-mode new_window`.

## Monitoring issue chains

Use `/chain-status` when you want the extension to summarize the current CHAIN state for specific issues or for the default set that still needs attention.

Examples:

```text
/chain-status
/chain-status issue 897
/chain-status issues 34 65 43 --json
/chain-status --all
```

The default no-arg view is intentionally narrow. It shows chains that still need operator attention and do **not** already have an open PR, including:

- `blocked` chains
- `release_pending` chains
- `stopped` chains without an open PR

It does **not** include healthy `launch`, `active`, or `waiting` chains unless you request them explicitly by issue number or with `--all`.

The `chain_status` tool exposes the same status surface to agent sessions. This is the preferred path for control-plane agents because it gives them a structured view of the current chain state, blocker reasons, handoff health, worktree health, and conditional PR context without scraping raw files.

### Lifecycle statuses

| Status | Meaning |
|---|---|
| `launch` | CHAIN prepared or started the next session launch, but the launched session has not yet re-persisted itself as active |
| `active` | A CHAIN session is currently running for the recorded stage |
| `waiting` | CHAIN is in an expected pause, such as waiting for a handoff or the next session to launch |
| `blocked` | CHAIN hit an actionable anomaly or failure, such as a missing handoff, missing worktree, launch failure, or missing review verdict |
| `stopped` | CHAIN stopped intentionally and needs operator judgment before more work continues |
| `release_pending` | Release work ended locally, but CHAIN has not yet verified an open PR for the branch |
| `complete` | CHAIN verified an open PR for the branch |

### Current limitations

- The monitor surface is **local and ledger-backed**, not a remote service. It can only describe chains from the shared local ledger visible on the current machine.
- Live enrichment is intentionally lightweight. It checks local worktree/handoff presence and conditionally checks open PR state, but it does not stream remote session heartbeats.
- `waiting` means an expected pause, not a failure. Use the recorded reason code/message to distinguish handoff waits from launch-state waits.
- A chain can look `blocked` in the monitor if someone manually moved or deleted a recorded worktree or handoff file outside of CHAIN.

## Dedicated control-plane agent

This repository also ships a user-invocable `.github\agents\chain-orchestrator.agent.md` profile. Use it when you want a CHAIN-specific operator that:

- plans first
- prefers CHAIN worktrees first over in-chat implementation
- uses `chain_status` to inspect progress and blockers
- uses `chain_launch` to create or resume issue chains
- stays in the control plane instead of directly editing source files

## High-level workflow

### Implement stage

1. Start a session with `CHAIN ... stage=implement`
2. `coder` works one coherent chunk
3. `coder` creates a real commit
4. extension asks for a handoff
5. handoff file is written
6. once the authoritative handoff is ready, the extension queues `reviewer` in a new tab in the same issue window

### Review stage

1. `reviewer` starts in a fresh session, opened as a new tab in the same issue window
2. extension injects the exact handoff file as hidden startup context
3. `reviewer` reviews the last coding chunk
4. `reviewer` records a verdict with `chain_transition`
5. if the review goes idle without a recorded verdict, CHAIN sends a one-shot reminder to record it before ending the session
6. after `chain_transition` succeeds, the extension requests the review handoff on the normal idle path instead of forcing it immediately inside the tool handler
7. once the review handoff is ready, the extension queues the next `coder` session for `approved` / `changes_requested`, or the `chain-release` session once the final `done` handoff is ready, each as a new tab in that same issue window

### Release stage

1. `chain-release` starts in a fresh session after a `done` review verdict, opened as a new tab in the same issue window
2. extension injects the final review handoff as hidden startup context
3. `chain-release` pushes the branch and creates or updates the PR against `pr_base`
4. extension marks the chain complete only after it can verify an open PR for the branch
5. if the release session ends without a verified PR, the ledger remains resumable as `release_pending`

### Review outcomes

| Verdict | Result |
|---|---|
| `approved` | Move to the **next chunk** |
| `changes_requested` | Return to `coder` for the **same chunk** and increment `review_round` |
| `done` | Write the final reviewer handoff, then hand final branch wrap-up to `chain-release` |

## Starting a chain

Use a structured `CHAIN` prompt. Example:

```text
CHAIN issue=123 stage=implement chunk=1 depth=0 max=5 implement_agent=coder review_agent=reviewer Fix the next slice of this issue.
```

Minimum useful form:

```text
CHAIN stage=implement chunk=1 depth=0 max=3 Add the next commit-sized chunk.
```

If the issue already has a recorded handoff in the local ledger, this shorter form now works too:

```text
CHAIN issue=123 Continue the next step for this issue.
```

The extension will fill missing metadata like `stage`, `chunk`, `review_round`, `depth`, `handoff`, and `handoff_head` from the local ledger when it is safe to do so.

If you want to ignore saved chain state and start fresh, add:

```text
CHAIN issue=123 reset=true stage=implement chunk=1 depth=0 ...
```

## Supported CHAIN metadata

| Field | Meaning |
|---|---|
| `issue` | GitHub issue number |
| `chain` | Stable chain ID across spawned sessions |
| `stage` | `implement`, `review`, or `release` |
| `chunk` | Current chunk number |
| `review_round` | Review retry count for the current chunk |
| `depth` | Count of successful coding chunks already completed |
| `max` | Maximum number of coding chunks before the chain stops |
| `implement_agent` | Agent profile for coding sessions |
| `review_agent` | Agent profile for review sessions |
| `release_agent` | Agent profile for the final release session |
| `pr_base` | Base branch for final `done`-stage PR wrap-up; defaults to `main` |
| `handoff` | Path to the authoritative handoff file for the next session |
| `handoff_head` | `HEAD` SHA associated with that handoff |
| `reset` / `fresh` / `restart` | Ignore saved ledger state and use only the explicit prompt metadata |

If `issue=<n>` is present and `max` is omitted, the extension can derive commit budget metadata from the issue body or labels, such as:

- `<!-- chain-meta ... -->`
- `chain-max-4`

When a saved ledger entry exists for the same issue and branch, explicit prompt metadata still wins. The ledger only fills in missing fields.

## Reviewer verdict tool

Reviewer sessions must call the local `chain_transition` tool.

### Parameters

| Parameter | Required | Notes |
|---|---|---|
| `verdict` | yes | `approved`, `changes_requested`, or `done` |
| `summary` | yes | One-line summary of the review result |
| `next_agent` | no | Override the next coding agent when routing back to implementation |

### Examples

Approved:

```json
{
  "verdict": "approved",
  "summary": "No blocking issues found in chunk 2."
}
```

Changes requested:

```json
{
  "verdict": "changes_requested",
  "summary": "Cache invalidation is missing for the new mutation path."
}
```

Done:

```json
{
  "verdict": "done",
  "summary": "The issue is complete and the final review passed."
}
```

## What the next session receives

The spawned session receives:

1. a startup prompt containing the next `CHAIN` directive
2. the exact handoff path and source `HEAD`
3. hidden startup context injected by `onSessionStart`

That hidden context includes:

- the authoritative handoff path
- intended stage and chunk
- handoff source `HEAD`
- current startup `HEAD`
- whether the working tree is clean or dirty
- the full handoff markdown body

This means the next agent does **not** have to guess which handoff file matters.

## Stop conditions

The chain stops when any of the following is true:

- implement session ends without a new commit
- no fresh handoff file exists
- shutdown reason is not chain-safe (`abort`, `error`, `timeout`)
- issue is closed
- commit budget is reached
- release session verifies an open PR for the branch
- reviewer exits without calling `chain_transition`
- release session ends without a verified PR (the ledger remains resumable as `release_pending`)

## Handoff expectations

The handoff skill/template should include:

- branch
- PR
- linked issues
- chain metadata
- open items / concerns

Review handoffs should clearly describe whether the verdict was `approved`, `changes_requested`, or `done`.

## Practical usage pattern

1. Start with `stage=implement`
2. Let `coder` make one chunk and commit it
3. Let the extension open the next session after the handoff is created
4. Let `reviewer` inspect the chunk
5. Ensure `reviewer` calls `chain_transition`
6. Let the extension open the next coding session after the review handoff is created
7. When review records `done`, let `chain-release` finish the PR wrap-up
8. Repeat until the release stage verifies an open PR or a blocking error stops the chain

## Manual smoke walk (implement -> review -> release)

Use this when validating the full baton path end-to-end in a live local session.

1. Start an implement session with `CHAIN issue=<n> stage=implement chunk=1 depth=0 max=3 ...`
2. Make one real commit and allow CHAIN to request a handoff
3. Write the implement handoff and verify CHAIN queues a reviewer session
4. In reviewer, call `chain_transition` with `approved` or `changes_requested` and verify routing back to `coder`
5. In reviewer, call `chain_transition` with `done` and verify CHAIN queues `chain-release`
6. In release, push/create/update the PR and end the session
7. Confirm CHAIN marks the ledger `complete` once an open PR is verified for the branch

Local verification shortcuts:

- Entry/runtime smoke assertions: `node --test .github/extensions/chain-handoff/tests/entrypoint.test.mjs .github/extensions/chain-handoff/tests/flow-smoke.test.mjs`
- Full extension suite: `node --test (Get-ChildItem .github/extensions/chain-handoff/tests/*.test.mjs | Select-Object -ExpandProperty FullName)`

## Troubleshooting

### No next session opened

Common reasons:

- no new commit was created in implement stage
- no handoff file was created
- the Windows Terminal / PowerShell launcher failed
- reviewer forgot to call `chain_transition`
- reviewer recorded a verdict but the session exited before the review handoff was written
- release completed locally but CHAIN could not verify an open PR, so the ledger stayed `release_pending`

### Wrong handoff seems to be used

The extension prefers the exact handoff passed in startup metadata and marks it as current or stale in injected context. Older `HANDOFF-*.md` files should be ignored unless explicitly requested by the user.

### A short `CHAIN issue=<n>` command resumed the wrong thing

The local ledger is branch-sensitive and only hydrates active chain states. If you want to bypass saved state entirely, use `reset=true` (or `fresh=true` / `restart=true`) and pass the explicit metadata you want.

### This repo does not show the files in git status

That is expected in this checkout. `.github\extensions\`, `.github\skills\handoff\`, and `.github\agents\` are currently ignored, so this workflow stays local.

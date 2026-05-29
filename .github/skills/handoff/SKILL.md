---
name: handoff
description: "Catalog session work into a self-contained handoff document for cross-session review. Use when an agent finishes work and needs to pass context to a agent in a separate session. Trigger phrases: handoff, create handoff, write handoff, wrap up, done working."
argument-hint: "Optional: base commit SHA or branch to diff against (for committed work), or a description of what was done. Leave blank to auto-detect."
user-invocable: true
disable-model-invocation: false
---

# Handoff

## Purpose

Produce a single, self-contained handoff document that gives a fresh reviewer agent everything they need to understand what was done, why, and how to validate it — with zero access to the original conversation.

## When to Use

Invoke `/handoff` when:
- An implementation or bug-fix session is complete
- You want a second agent in a new session to perform a code review
- You need to transfer context across conversation boundaries

## Output

Creates `.github/agents/handoffs/HANDOFF-<YYYY-MM-DD_HH-MM>.md`.

The file is designed to be dropped verbatim into a reviewer agent's context. The reviewer can start fresh by saying:
> "Read `handoffs/<filename>` and perform a code review."

Every handoff must include a populated `GitHub Context` section covering the current branch, the active PR (if any), active and or linked issues (if any), and any discovered chain metadata such as commit budget or chain ID.

---

## Procedure

### 1. Collect Git State

Run the following to enumerate what changed:

```powershell
git --no-pager branch --show-current
git --no-pager diff --stat HEAD
git --no-pager diff --name-only HEAD
git --no-pager status --short
git --no-pager log --oneline -10
```

#### If the working tree is clean (all work was committed)

`git diff HEAD` will return nothing. In that case, locate the session boundary:

1. Read `git log --oneline -10` to identify the earliest commit that belongs to this session.
2. Note its parent SHA (the commit just before session work started).
3. Use that SHA as the diff base:

```powershell
# Replace <base-sha> with the commit just before session work started
git --no-pager diff --stat <base-sha>
git --no-pager diff --name-only <base-sha>
git --no-pager log --oneline <base-sha>..HEAD
```

If the user passed a SHA or branch name as the skill argument, use that directly as `<base-sha>`.

If you cannot determine the boundary from context, ask the user: "All changes appear to be committed. What's the base commit or branch I should diff against?"

### 2. Collect GitHub Context

Always capture the GitHub issue / PR context for the handoff, even if the answer is "None."

1. Determine the current branch from `git --no-pager branch --show-current`.
2. Attempt to read the PR associated with the current branch:

```powershell
gh pr view --json number,title,url,state,headRefName,baseRefName,closingIssuesReferences
```

3. If a PR exists, record it in the handoff and fetch each linked issue from `closingIssuesReferences`:

```powershell
gh issue view <number> --json number,title,url,state,labels,body
```

4. If the user explicitly supplied an issue number, or the session clearly references an issue even without an open PR, fetch that issue too and include it in the handoff.
5. If the current session is part of a chain workflow, record the chain metadata in the handoff's `GitHub Context` section, including stage (`implement` or `review`), chunk number, review round, commit depth, and any discovered chain budget metadata from prompt context, issue body `<!-- chain-meta ... -->` blocks, or labels such as `chain-max-4`.
6. If `gh` cannot find a PR or issue, write `None` in the relevant field instead of omitting it.

### 3. Read Every Changed File

Read each changed file in full. Do not skim. Understand what each change does and why before writing the handoff.

### 4. Run Validation

Run the appropriate suite(s) for the surfaces that changed:

- **Python / backend**: `pytest` (targeted if the full suite is slow)
- **Frontend**: `npm run test` then `npm run build` inside `web/`

Capture pass/fail counts and the full output of any failures.

### 5. Write the Handoff Document

Create `.github/agents/handoffs/HANDOFF-<YYYY-MM-DD_HH-MM>.md` using the template at [./templates/HANDOFF.md](./templates/HANDOFF.md).

Fill every section. Do not omit sections because they seem short — a reviewer with no conversation history needs the full picture.

### 6. Report to User

Confirm the file path and tell the user exactly what to say in their next session, e.g.:

> "Start a new chat, load the `reviewer` agent, and say: 'Read `.github/agents/handoffs/HANDOFF-2026-05-05_14-30.md` and perform a code review.'"

---

## Constraints

- Only report changes confirmed by `git diff` and direct file reads
- Do not truncate the changed-files list, even if it's long.
- If tests fail, report failures honestly in the handoff. Do not hide them.
- The handoff document must be fully self-contained. The reviewer has zero context from this conversation.
- Always fill the `GitHub Context` section. If there is no PR or linked issue, write `None`.
- Do not commit or push the handoff file — leave it as an unstaged working file.

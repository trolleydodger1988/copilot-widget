---
name: codebase-navigation
description: 'Token-efficient codebase navigation strategy. Use when exploring unfamiliar code, finding where a symbol is defined or used, tracing call paths, understanding module structure, or any task requiring codebase orientation. Trigger phrases: navigate codebase, find symbol, trace call, explore code, where is this defined, find usages, how does X work.'
argument-hint: What symbol, module, or concept are you trying to locate?
---

# Codebase Navigation

Token-efficient strategy for exploring this codebase. Always prefer the shortest path to understanding — avoid broad file sweeps unless a targeted first pass leaves a real gap.

## Decision Tree

```
Do you know the exact symbol name?
│
├── YES → Use `vscode_listCodeUsages` immediately
│         → Jump to Step 2
│
└── NO  → Use semantic_search with intent-based query
          → Identify the likely file or class from results
          → Jump to Step 2
```

## Step-by-Step Procedure

### Step 1 — Locate the Symbol

**If symbol name is unknown:**
- Run `semantic_search` with a natural-language description of what you're looking for
  - e.g., `"function that spawns a sub-agent and returns job ID"`
- Pick the best match from results — look for registry or entry point files first
- Identify the exact symbol name before proceeding

**If symbol name is known:**
- Skip straight to Step 2

### Step 2 — Find All References

- Call `vscode_listCodeUsages` with the exact symbol name and a line from any file where it appears
- This returns definitions, usages, and implementations across the entire workspace without reading files

### Step 3 — Read Only What Matters

Read files in this priority order — stop when you have enough context:

1. **Entry point / registry** — how the symbol is registered or exported
2. **Definition** — the class or function body itself
3. **Direct tests** — to understand expected behavior and edge cases
4. **One call site** — if the definition alone doesn't clarify usage

Use `read_file` with a targeted line range rather than reading entire files.

### Step 4 — Validate Understanding

Before acting, confirm:
- [ ] You know where the symbol is defined
- [ ] You understand what calls it and what it calls
- [ ] You've identified any tests covering it
- [ ] You haven't read more than ~3-5 files for a typical lookup

## Key Files in This Repo

| Area | Entry Point |
|------|-------------|
| Tool system | `tools/registry.py` → `tools/base.py` |
| Agent session | `agent/session.py` |
| Orchestration | `agent/orchestrator.py` |
| Specialists | `agent/specialists.py` |
| Prompts | `agent/prompts.py` |
| Web API | `webapi/app.py` |
| Frontend routes | `web/src/` |

## Anti-Patterns to Avoid

- **Broad file sweeps**: Don't `list_dir` everything or read entire modules hoping to stumble on the answer
- **Sequential small reads**: Don't `read_file` 10 times in 20-line chunks — read a meaningful range at once
- **Re-searching known symbols**: Once a symbol is identified, use `vscode_listCodeUsages` — don't re-run `semantic_search`
- **Skipping tests**: Tests are often the fastest path to understanding expected behavior

# Handoff — <task summary in one line>

**Date:** YYYY-MM-DD  
**Session goal:** <one sentence: what was being built, fixed, or changed>

---

## GitHub Context

- **Branch:** `<branch-name>`
- **Pull request:** `#123 - Title (OPEN) - https://github.com/...` or `None`
- **Linked issues:** `#45 - Title (OPEN) - https://github.com/... {Description} ` or `None`
- **Chain metadata:** `chain=<id>; stage=<implement|review>; chunk=<n>; review_round=<n>; depth=<n>; max_commits=<n>; source=<prompt|issue metadata|unknown>` or `None`

---

## What Changed

| File | Change Type | Summary |
|------|-------------|---------|
| `path/to/file.py` | Modified | Added X to support Y |
| `path/to/new_file.ts` | Created | New component for Z |
| `path/to/old_file.css` | Deleted | Replaced by Tailwind classes |

### Narrative Summary

<2–5 sentences covering the most important changes and the reasoning behind them. What problem was being solved? What approach was taken and why?>

---

## Decisions Made

- **Decision:** <what was chosen and why; note any alternatives that were considered and rejected>
- **Decision:** ...

---

## Test Status

| Suite | Result | Details |
|-------|--------|---------|
| Python (`pytest`) | ✅ X passed / ❌ X failed | — |
| Frontend (`npm run test`) | ✅ X passed / ❌ X failed | — |
| Frontend build (`npm run build`) | ✅ passing / ❌ failing | — |

### Failure Output (if any)

```
<paste full test failure output here>
```

---

## Open Items / Concerns

- [ ] <thing left incomplete, known issue, or edge case not yet handled>
- [ ] ...

If nothing is open: "None — implementation is considered complete pending review."

---

## How to Review

### Entry Points

Start reading here to understand the core changes:
- `<key file>` — <why this is the best starting point>
- `<supporting file>` — <what it adds>

### Validation Commands

```powershell
# Python tests
pytest tests/

# Frontend tests + build
Set-Location web
npm run test
npm run build
```

### Specific Things to Look For

- <edge case, security concern, or behavioral nuance the reviewer should probe>
- <SSE/contract boundary, null path, or state transition worth stress-testing>
- ...

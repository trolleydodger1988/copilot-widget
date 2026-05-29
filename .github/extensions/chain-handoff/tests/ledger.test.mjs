import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HANDOFF_DIRECTORY } from "../src/constants.mjs";
import {
    buildLedgerEntry,
    buildRecoveredLedgerEntryFromHandoff,
    getChainLedgerPath,
    hydrateMetadataFromLedger,
    parseHandoffChainContext,
    persistChainLedger,
    recoverChainLedgerEntryFromWorktree,
} from "../src/ledger.mjs";
import { createState } from "../src/state.mjs";

async function createWorkspace() {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-ledger-test-"));
    const handoffDir = path.join(cwd, HANDOFF_DIRECTORY);
    await mkdir(handoffDir, { recursive: true });
    const handoffPath = path.join(handoffDir, "HANDOFF-2026-05-18_10-00.md");
    await writeFile(handoffPath, "handoff\n", "utf8");
    return { cwd, handoffPath };
}

function createLedgerState(cwd, handoffPath, overrides = {}) {
    const state = createState("session-1", cwd);
    Object.assign(state, {
        issueNumber: "84",
        chainId: "chain-84",
        branchName: "feature/chain",
        stage: "review",
        chunkNumber: 2,
        reviewRound: 1,
        currentDepth: 3,
        maxCommits: 5,
        implementAgent: "coder",
        reviewAgent: "reviewer",
        releaseAgent: "chain-release",
        prBaseBranch: "main",
        handoffFilePath: handoffPath,
        handoffHeadSha: "deadbeef",
        issueState: "OPEN",
        issueTitle: "Issue title",
        currentHeadSha: "abc123",
    });
    return Object.assign(state, overrides);
}

async function seedLedger(cwd, issueNumber, entry) {
    await mkdir(path.dirname(getChainLedgerPath(cwd)), { recursive: true });
    await writeFile(
        getChainLedgerPath(cwd),
        `${JSON.stringify({ version: 1, issues: { [issueNumber]: entry } }, null, 2)}\n`,
        "utf8",
    );
}

test("persistChainLedger writes the normalized issue entry to disk", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        const state = createLedgerState(cwd, handoffPath);
        state.sharedRepoRoot = path.join(cwd, "shared-root");

        await persistChainLedger(state, {
            status: "release_pending",
            lastVerdict: "approved",
        });

        const ledger = JSON.parse(await readFile(getChainLedgerPath(state), "utf8"));
        const entry = ledger.issues["84"];

        assert.equal(ledger.version, 1);
        assert.equal(entry.issueNumber, "84");
        assert.equal(entry.chainId, "chain-84");
        assert.equal(entry.status, "release_pending");
        assert.equal(entry.stage, "review");
        assert.equal(entry.chunkNumber, 2);
        assert.equal(entry.reviewRound, 1);
        assert.equal(entry.currentDepth, 3);
        assert.equal(entry.maxCommits, 5);
        assert.equal(entry.handoffPath, path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md"));
        assert.equal(entry.handoffHeadSha, "deadbeef");
        assert.equal(entry.worktreePath, cwd);
        assert.equal(entry.lastVerdict, "approved");
        assert.ok(entry.updatedAt);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("buildLedgerEntry honors explicit null overrides for clearable fields", () => {
    const state = createLedgerState(
        "C:\\repo",
        "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md",
        {
            handoffFilePath: "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_10-01.md",
            pendingLedgerState: { pendingAgent: "reviewer-pro" },
            spawnAgent: "reviewer-pro",
        },
    );

    const entry = buildLedgerEntry(
        state,
        {
            handoffPath: null,
            pendingAgent: null,
            reasonCode: null,
            pullRequest: null,
        },
        {
            status: "waiting",
            handoffPath: path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_09-59.md"),
            pendingAgent: "reviewer-old",
            reasonCode: "previous_reason",
            pullRequest: {
                number: 84,
                url: "https://example.test/pr/84",
            },
        },
    );

    assert.equal(entry.handoffPath, null);
    assert.equal(entry.pendingAgent, null);
    assert.equal(entry.reasonCode, null);
    assert.equal(entry.pullRequest, null);
});

test("hydrateMetadataFromLedger preserves explicit prompt metadata over ledger values", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            chainId: "chain-84",
            branchName: "feature/chain",
            status: "in_progress",
            stage: "review",
            chunkNumber: 2,
            reviewRound: 1,
            currentDepth: 3,
            maxCommits: 5,
            implementAgent: "ledger-coder",
            reviewAgent: "ledger-reviewer",
            releaseAgent: "ledger-release",
            prBaseBranch: "release/2026",
            handoffPath: path.join(".github", "agents", "handoffs", path.basename(handoffPath)),
            handoffHeadSha: "deadbeef",
        });
        const state = createLedgerState(cwd, handoffPath);

        const metadata = await hydrateMetadataFromLedger(state, {
            issue: "84",
            stage: "implement",
            chunk: "9",
            review_round: "7",
            max: "11",
        });

        assert.equal(metadata.issue, "84");
        assert.equal(metadata.stage, "implement");
        assert.equal(metadata.chunk, "9");
        assert.equal(metadata.review_round, "7");
        assert.equal(metadata.max, "11");
        assert.equal(metadata.chain, "chain-84");
        assert.equal(metadata.implement_agent, "ledger-coder");
        assert.equal(metadata.review_agent, "ledger-reviewer");
        assert.equal(metadata.release_agent, "ledger-release");
        assert.equal(metadata.pr_base, "release/2026");
        assert.equal(metadata.handoff, path.join(".github", "agents", "handoffs", path.basename(handoffPath)));
        assert.equal(metadata.handoff_head, "deadbeef");
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger skips hydration when reset-like flags are present", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            branchName: "feature/chain",
            status: "in_progress",
            handoffPath: path.join(".github", "agents", "handoffs", path.basename(handoffPath)),
        });
        const state = createLedgerState(cwd, handoffPath);
        const metadata = { issue: "84", reset: "true" };

        const hydrated = await hydrateMetadataFromLedger(state, metadata);

        assert.deepEqual(hydrated, metadata);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger skips hydration when the branch no longer matches", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            branchName: "feature/chain",
            status: "in_progress",
            handoffPath: path.join(".github", "agents", "handoffs", path.basename(handoffPath)),
        });
        const state = createLedgerState(cwd, handoffPath, { branchName: "other-branch" });
        const metadata = { issue: "84" };

        const hydrated = await hydrateMetadataFromLedger(state, metadata);

        assert.deepEqual(hydrated, metadata);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger skips hydration when the referenced handoff file is missing", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            branchName: "feature/chain",
            status: "in_progress",
            handoffPath: path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_11-00.md"),
        });
        const state = createLedgerState(cwd, handoffPath);
        const metadata = { issue: "84" };

        const hydrated = await hydrateMetadataFromLedger(state, metadata);

        assert.deepEqual(hydrated, metadata);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger skips non-hydratable terminal ledger statuses", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            branchName: "feature/chain",
            status: "complete",
            handoffPath: path.join(".github", "agents", "handoffs", path.basename(handoffPath)),
        });
        const state = createLedgerState(cwd, handoffPath);
        const metadata = { issue: "84" };

        const hydrated = await hydrateMetadataFromLedger(state, metadata);

        assert.deepEqual(hydrated, metadata);
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger resolves shared-ledger handoffs from the persisted worktree path", async () => {
    const sharedRoot = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-ledger-shared-test-"));
    const worktreePath = path.join(`${sharedRoot}.worktrees`, "issue-84-fix-login-race");
    const handoffRelativePath = path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md");
    try {
        await mkdir(path.join(worktreePath, HANDOFF_DIRECTORY), { recursive: true });
        await writeFile(path.join(worktreePath, handoffRelativePath), "handoff\n", "utf8");
        await seedLedger(sharedRoot, "84", {
            issueNumber: "84",
            branchName: "issue/84-fix-login-race",
            status: "in_progress",
            stage: "review",
            chunkNumber: 2,
            reviewRound: 1,
            currentDepth: 3,
            handoffPath: handoffRelativePath,
            handoffHeadSha: "deadbeef",
            worktreePath,
        });

        const state = createState("control-session", sharedRoot);
        state.sharedRepoRoot = sharedRoot;

        const hydrated = await hydrateMetadataFromLedger(state, { issue: "84" });

        assert.equal(hydrated.issue, "84");
        assert.equal(hydrated.stage, "review");
        assert.equal(hydrated.chunk, "2");
        assert.equal(hydrated.review_round, "1");
        assert.equal(hydrated.depth, "3");
        assert.equal(hydrated.handoff, handoffRelativePath);
        assert.equal(hydrated.handoff_head, "deadbeef");
        assert.equal(hydrated.worktree_path, worktreePath);
    } finally {
        await rm(sharedRoot, { recursive: true, force: true });
        await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger infers the next implement chunk for stopped approved review chains", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            branchName: "feature/chain",
            status: "stopped",
            stage: "review",
            chunkNumber: 2,
            reviewRound: 1,
            currentDepth: 5,
            maxCommits: 5,
            implementAgent: "ledger-coder",
            reviewAgent: "ledger-reviewer",
            releaseAgent: "ledger-release",
            prBaseBranch: "release/2026",
            handoffPath: path.join(".github", "agents", "handoffs", path.basename(handoffPath)),
            handoffHeadSha: "deadbeef",
            lastVerdict: "approved",
            stopReason: "Commit budget reached (5/5).",
        });
        const state = createLedgerState(cwd, handoffPath);

        const hydrated = await hydrateMetadataFromLedger(state, { issue: "84" });

        assert.equal(hydrated.issue, "84");
        assert.equal(hydrated.stage, "implement");
        assert.equal(hydrated.chunk, "3");
        assert.equal(hydrated.review_round, "0");
        assert.equal(hydrated.depth, "5");
        assert.equal(hydrated.max, "5");
        assert.equal(hydrated.implement_agent, "ledger-coder");
        assert.equal(hydrated.review_agent, "ledger-reviewer");
        assert.equal(hydrated.release_agent, "ledger-release");
        assert.equal(hydrated.pr_base, "release/2026");
        assert.equal(hydrated.handoff, path.join(".github", "agents", "handoffs", path.basename(handoffPath)));
        assert.equal(hydrated.handoff_head, "deadbeef");
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("hydrateMetadataFromLedger increments the review round for stopped changes-requested review chains", async () => {
    const { cwd, handoffPath } = await createWorkspace();
    try {
        await seedLedger(cwd, "84", {
            issueNumber: "84",
            branchName: "feature/chain",
            status: "stopped",
            stage: "review",
            chunkNumber: 2,
            reviewRound: 1,
            currentDepth: 5,
            maxCommits: 5,
            handoffPath: path.join(".github", "agents", "handoffs", path.basename(handoffPath)),
            handoffHeadSha: "deadbeef",
            lastVerdict: "changes_requested",
            stopReason: "Commit budget reached (5/5).",
        });
        const state = createLedgerState(cwd, handoffPath);

        const hydrated = await hydrateMetadataFromLedger(state, { issue: "84" });

        assert.equal(hydrated.issue, "84");
        assert.equal(hydrated.stage, "implement");
        assert.equal(hydrated.chunk, "2");
        assert.equal(hydrated.review_round, "2");
        assert.equal(hydrated.depth, "5");
        assert.equal(hydrated.handoff, path.join(".github", "agents", "handoffs", path.basename(handoffPath)));
        assert.equal(hydrated.handoff_head, "deadbeef");
    } finally {
        await rm(cwd, { recursive: true, force: true });
    }
});

test("parseHandoffChainContext extracts structured branch, verdict, and commit fields", () => {
    const parsed = parseHandoffChainContext([
        "# Handoff — Issue #84 chunk 2 review approved",
        "",
        "## GitHub Context",
        "",
        "- **Branch:** `issue/84-fix-login-race`",
        "- **Chain metadata:** `chain=None; stage=review; chunk=2; review_round=3; depth=6; max_commits=6; commit_budget=6; verdict=approved; source=prompt/authoritative chain state`",
        "- **Reviewed commit:** `deadbeef`",
        "- **Input handoff:** `.github/agents/handoffs/HANDOFF-2026-05-19_23-40.md`",
    ].join("\n"));

    assert.equal(parsed.branchName, "issue/84-fix-login-race");
    assert.deepEqual(parsed.chainMetadata, {
        stage: "review",
        chunk: "2",
        review_round: "3",
        depth: "6",
        max_commits: "6",
        commit_budget: "6",
        verdict: "approved",
        source: "prompt/authoritative chain state",
    });
    assert.equal(parsed.reviewedCommit, "deadbeef");
    assert.equal(parsed.inputHandoff, ".github/agents/handoffs/HANDOFF-2026-05-19_23-40.md");
});

test("buildRecoveredLedgerEntryFromHandoff advances implement handoffs into the next review state", () => {
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const handoffPath = path.join(worktreePath, HANDOFF_DIRECTORY, "HANDOFF-2026-05-20_10-17.md");
    const recovered = buildRecoveredLedgerEntryFromHandoff(
        "84",
        worktreePath,
        handoffPath,
        [
            "# Handoff - Issue #84 chunk 3 implementation complete",
            "",
            "## GitHub Context",
            "",
            "- **Branch:** `issue/84-fix-login-race`",
            "- **Chain metadata:** `chain=None; stage=implement; chunk=3; review_round=0; depth=6; max_commits=10; commit_budget=10; source=prompt/authoritative chain state`",
            "- **Implemented commit:** `5754c66000c4dbbabb73563842cd23df60d6a312`",
        ].join("\n"),
        {
            reviewAgent: "reviewer-pro",
            prBaseBranch: "main",
        },
    );

    assert.equal(recovered.error, null);
    assert.deepEqual(recovered.entry, {
        issueNumber: "84",
        chainId: null,
        branchName: "issue/84-fix-login-race",
        status: "waiting",
        stage: "review",
        chunkNumber: 3,
        reviewRound: 0,
        currentDepth: 7,
        maxCommits: 10,
        implementAgent: null,
        reviewAgent: "reviewer-pro",
        releaseAgent: null,
        prBaseBranch: "main",
        handoffPath: path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-20_10-17.md"),
        handoffHeadSha: "5754c66000c4dbbabb73563842cd23df60d6a312",
        lastVerdict: null,
        worktreePath,
        stopReason: null,
    });
});

test("recoverChainLedgerEntryFromWorktree reconstructs the next implement session from review handoffs", async () => {
    const state = createState("control-session", "C:\\repo");
    state.sharedRepoRoot = "C:\\repo";
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const handoffPath = path.join(worktreePath, HANDOFF_DIRECTORY, "HANDOFF-2026-05-19_23-48.md");

    const result = await recoverChainLedgerEntryFromWorktree(state, "84", {
        listGitWorktreesImpl: async () => [
            {
                worktreePath,
                branchName: "issue/84-fix-login-race",
                headSha: "cafebabe",
            },
        ],
        findNewestHandoffSinceImpl: async () => ({
            path: handoffPath,
            mtimeMs: 123,
        }),
        readFileImpl: async () => [
            "# Handoff — Issue #84 chunk 2 review approved",
            "",
            "## GitHub Context",
            "",
            "- **Branch:** `issue/84-fix-login-race`",
            "- **Chain metadata:** `chain=None; stage=review; chunk=2; review_round=3; depth=6; max_commits=6; commit_budget=6; verdict=approved; source=prompt/authoritative chain state`",
            "- **Reviewed commit:** `e0b610dd89af42dda2fbf8e11e245e90240cceee`",
        ].join("\n"),
    });

    assert.equal(result.error, null);
    assert.deepEqual(result.entry, {
        issueNumber: "84",
        chainId: null,
        branchName: "issue/84-fix-login-race",
        status: "waiting",
        stage: "implement",
        chunkNumber: 3,
        reviewRound: 0,
        currentDepth: 6,
        maxCommits: 6,
        implementAgent: null,
        reviewAgent: null,
        releaseAgent: null,
        prBaseBranch: null,
        handoffPath: path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-19_23-48.md"),
        handoffHeadSha: "e0b610dd89af42dda2fbf8e11e245e90240cceee",
        lastVerdict: "approved",
        worktreePath,
        stopReason: null,
    });
});

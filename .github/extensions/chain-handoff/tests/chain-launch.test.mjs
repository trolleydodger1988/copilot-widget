import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
    ensureIssueWorktree,
    formatChainLaunchToolResult,
    launchIssueChain,
    parseChainLaunchArgs,
    parseIssueNumbers,
} from "../src/chain-launch.mjs";
import { createState } from "../src/state.mjs";

function createControlState() {
    const state = createState("control-session", "C:\\repo");
    state.sharedRepoRoot = "C:\\repo";
    state.worktreePath = "C:\\repo";
    state.branchName = "main";
    state.currentHeadSha = "control-head";
    state.startHeadSha = "control-head";
    return state;
}

function initializeGitStateStubFactory() {
    return async (state) => {
        state.sharedRepoRoot ??= "C:\\repo";
        state.worktreePath ??= state.cwd;
        state.branchName ??= state.cwd === "C:\\repo" ? "main" : "issue/84-fix-login-race";
        state.currentHeadSha ??= "abc123";
        state.startHeadSha ??= state.currentHeadSha;
    };
}

function stripDynamicLifecycleFields(overrides) {
    const { timestamps, ...rest } = overrides;
    return rest;
}

test("parseIssueNumbers normalizes string and array inputs", () => {
    assert.deepEqual(parseIssueNumbers("issue 84, 99 and 84 again"), ["84", "99"]);
    assert.deepEqual(parseIssueNumbers([84, "issue-99", "84"]), ["84", "99"]);
});

test("parseChainLaunchArgs extracts issue numbers and max-commit overrides", () => {
    assert.deepEqual(parseChainLaunchArgs("issue 84 99 --max-commits 10"), {
        issueNumbers: ["84", "99"],
        maxCommits: 10,
        forceRelaunch: false,
        relaunchMode: "default",
    });
    assert.deepEqual(parseChainLaunchArgs("84 --max=7"), {
        issueNumbers: ["84"],
        maxCommits: 7,
        forceRelaunch: false,
        relaunchMode: "default",
    });
    assert.deepEqual(
        parseChainLaunchArgs({
            issues: [84, "99"],
            max_commits: 12,
        }),
        {
            issueNumbers: ["84", "99"],
            maxCommits: 12,
            forceRelaunch: false,
            relaunchMode: "default",
        },
    );
});

test("parseChainLaunchArgs parses --force-relaunch and --relaunch-mode flags", () => {
    assert.deepEqual(parseChainLaunchArgs("84 --force-relaunch --relaunch-mode=new_window"), {
        issueNumbers: ["84"],
        maxCommits: null,
        forceRelaunch: true,
        relaunchMode: "new_window",
    });
    assert.deepEqual(parseChainLaunchArgs("84 --relaunch-mode focus"), {
        issueNumbers: ["84"],
        maxCommits: null,
        forceRelaunch: false,
        relaunchMode: "focus",
    });
    assert.deepEqual(parseChainLaunchArgs("84 --force-relaunch --relaunch-mode invalid"), {
        issueNumbers: ["84"],
        maxCommits: null,
        forceRelaunch: true,
        relaunchMode: "default",
    });
    assert.deepEqual(
        parseChainLaunchArgs({
            issues: [84],
            force_relaunch: true,
            relaunch_mode: "new_window",
        }),
        {
            issueNumbers: ["84"],
            maxCommits: null,
            forceRelaunch: true,
            relaunchMode: "new_window",
        },
    );
    assert.deepEqual(
        parseChainLaunchArgs({
            issues: [84],
            relaunch_mode: "focus",
        }),
        {
            issueNumbers: ["84"],
            maxCommits: null,
            forceRelaunch: false,
            relaunchMode: "focus",
        },
    );
    assert.deepEqual(
        parseChainLaunchArgs({
            issues: [84],
            force_relaunch: "false",
            relaunch_mode: "new_window",
        }),
        {
            issueNumbers: ["84"],
            maxCommits: null,
            forceRelaunch: false,
            relaunchMode: "new_window",
        },
    );
});

test("launchIssueChain creates a fresh worktree launch for a new issue", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const launchCalls = [];
    const runtimeCalls = [];

    const result = await launchIssueChain(controlState, 84, {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "<!-- chain-meta\nmax: 5\n -->",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({ version: 1, issues: {} }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            created: true,
            resumed: false,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => metadata,
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        prepareWorktreeRuntimeImpl: async (_state, worktreePath, options) => {
            runtimeCalls.push({
                worktreePath,
                sharedRepoRoot: options.sharedRepoRoot,
            });
            return {
                ok: true,
                artifacts: [],
                warnings: [],
            };
        },
        buildChainStartPromptImpl: () => "fresh launch prompt",
        buildSpawnPromptImpl: () => {
            throw new Error("buildSpawnPrompt should not be used for a fresh chain launch");
        },
        launchNextSessionImpl: (state) => {
            launchCalls.push({
                spawnAgent: state.spawnAgent,
                spawnPrompt: state.spawnPrompt,
                stage: state.stage,
            });
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(controlState.orchestratorMode, true);
    assert.equal(result.ok, true);
    assert.equal(result.resumed, false);
    assert.equal(result.promptKind, "fresh");
    assert.equal(result.stage, "implement");
    assert.equal(result.agent, "coder");
    assert.equal(result.branchName, "issue/84-fix-login-race");
    assert.equal(result.worktreePath, "C:\\repo.worktrees\\issue-84-fix-login-race");
    assert.equal(result.launchMethod, "wt.exe");
    assert.deepEqual(runtimeCalls, [
        {
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            sharedRepoRoot: "C:\\repo",
        },
    ]);
    assert.deepEqual(launchCalls, [
        {
            spawnAgent: "coder",
            spawnPrompt: "fresh launch prompt",
            stage: "implement",
        },
    ]);
    assert.equal(persistCalls.length, 2);
    assert.deepEqual(stripDynamicLifecycleFields(persistCalls[0]), {
        status: "launch",
        stage: "implement",
        chunkNumber: 1,
        reviewRound: 0,
        currentDepth: 0,
        lastVerdict: null,
        pendingAgent: null,
        branchName: "issue/84-fix-login-race",
        worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
        prBaseBranch: "main",
        issueTitle: "Fix login race",
        issueState: "OPEN",
        issueUrl: "https://example.test/issues/84",
        reasonCode: "launch_prepared",
        reasonMessage: "Prepared a implement session launch with coder.",
    });
    assert.ok(persistCalls[0].timestamps.launchPreparedAt);
    assert.deepEqual(stripDynamicLifecycleFields(persistCalls[1]), {
        status: "launch",
        stage: "implement",
        chunkNumber: 1,
        reviewRound: 0,
        currentDepth: 0,
        lastVerdict: null,
        pendingAgent: "coder",
        branchName: "issue/84-fix-login-race",
        worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
        reasonCode: "launch_started",
        reasonMessage: "Launched a implement session with coder via wt.exe.",
        launchMethod: "wt.exe",
    });
    assert.ok(persistCalls[1].timestamps.launchStartedAt);
});

test("launchIssueChain reports failure when launch visibility is not verified", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const unverifiedError =
        "Launch command returned via wt.exe, but CHAIN could not verify a new Copilot terminal session. No launched pwsh process with the expected command line was detected.";

    const result = await launchIssueChain(controlState, 84, {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({ version: 1, issues: {} }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            created: true,
            resumed: false,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => metadata,
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        prepareWorktreeRuntimeImpl: async () => ({
            ok: true,
            artifacts: [],
            warnings: [],
        }),
        buildChainStartPromptImpl: () => "fresh launch prompt",
        launchNextSessionImpl: () => ({
            ok: false,
            error: unverifiedError,
            launchMethod: "wt.exe",
        }),
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(result.error, unverifiedError);
    assert.equal(result.launchMethod, "wt.exe");
    assert.equal(persistCalls.length, 2);
    assert.equal(persistCalls[0].reasonCode, "launch_prepared");
    assert.equal(persistCalls[1].status, "blocked");
    assert.equal(persistCalls[1].reasonCode, "launch_failed");
    assert.equal(persistCalls[1].reasonMessage, unverifiedError);
    assert.equal(persistCalls[1].launchMethod, "wt.exe");
});

test("launchIssueChain resumes a review-stage chain when ledger state exists", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const launchCalls = [];
    const runtimeCalls = [];
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const handoffPath = path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md");

    const result = await launchIssueChain(controlState, "84", {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "in_progress",
                    stage: "review",
                    chunkNumber: 2,
                    reviewRound: 1,
                    currentDepth: 3,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    handoffPath,
                    handoffHeadSha: "deadbeef",
                },
            },
        }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath,
            created: false,
            resumed: true,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => ({
            ...metadata,
            chain: "chain-84",
            stage: "review",
            chunk: "2",
            review_round: "1",
            depth: "3",
            max: "5",
            implement_agent: "coder",
            review_agent: "reviewer-pro",
            release_agent: "chain-release",
            handoff: handoffPath,
            handoff_head: "deadbeef",
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        prepareWorktreeRuntimeImpl: async (_state, resolvedWorktreePath, options) => {
            runtimeCalls.push({
                worktreePath: resolvedWorktreePath,
                sharedRepoRoot: options.sharedRepoRoot,
            });
            return {
                ok: true,
                artifacts: [],
                warnings: [],
            };
        },
        buildChainStartPromptImpl: () => {
            throw new Error("buildChainStartPrompt should not be used for a resumed review chain");
        },
        buildSpawnPromptImpl: () => "resume prompt",
        launchNextSessionImpl: (state) => {
            launchCalls.push({
                spawnAgent: state.spawnAgent,
                spawnPrompt: state.spawnPrompt,
                handoffFilePath: state.handoffFilePath,
                stage: state.stage,
            });
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.resumed, true);
    assert.equal(result.promptKind, "resume");
    assert.equal(result.stage, "review");
    assert.equal(result.agent, "reviewer-pro");
    assert.deepEqual(runtimeCalls, [
        {
            worktreePath,
            sharedRepoRoot: "C:\\repo",
        },
    ]);
    assert.deepEqual(launchCalls, [
        {
            spawnAgent: "reviewer-pro",
            spawnPrompt: "resume prompt",
            handoffFilePath: path.resolve(worktreePath, handoffPath),
            stage: "review",
        },
    ]);
    assert.equal(persistCalls.length, 2);
    assert.equal(persistCalls[0].reasonCode, "launch_prepared");
    assert.equal(persistCalls[0].stage, "review");
    assert.equal(persistCalls[1].reasonCode, "launch_started");
    assert.equal(persistCalls[1].pendingAgent, "reviewer-pro");
});

test("launchIssueChain suppresses duplicate relaunch while a recent launch is still in flight", async () => {
    const controlState = createControlState();
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const recentLaunchStartedAt = "2026-05-21T22:44:30.000Z";
    const nowMs = Date.parse("2026-05-21T22:45:00.000Z");
    let recoveryAttempted = false;
    let worktreeEnsured = false;
    let launchAttempted = false;

    const result = await launchIssueChain(controlState, "84", {
        nowImpl: () => nowMs,
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "launch",
                    stage: "implement",
                    chunkNumber: 1,
                    reviewRound: 0,
                    currentDepth: 0,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    launchMethod: "wt.exe",
                    timestamps: {
                        launchStartedAt: recentLaunchStartedAt,
                    },
                    updatedAt: recentLaunchStartedAt,
                },
            },
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => {
            recoveryAttempted = true;
            return { entry: null, error: null };
        },
        ensureIssueWorktreeImpl: async () => {
            worktreeEnsured = true;
            return {
                ok: true,
                branchName: "issue/84-fix-login-race",
                worktreePath,
                created: false,
                resumed: true,
            };
        },
        launchNextSessionImpl: () => {
            launchAttempted = true;
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.alreadyLaunching, true);
    assert.equal(result.reasonCode, "launch_in_progress");
    assert.equal(result.stage, "implement");
    assert.equal(result.agent, "coder");
    assert.equal(result.branchName, "issue/84-fix-login-race");
    assert.equal(result.worktreePath, worktreePath);
    assert.equal(result.launchMethod, "wt.exe");
    assert.equal(recoveryAttempted, false);
    assert.equal(worktreeEnsured, false);
    assert.equal(launchAttempted, false);
});

test("launchIssueChain suppresses duplicate relaunch when only launchPreparedAt exists", async () => {
    const controlState = createControlState();
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const recentLaunchPreparedAt = "2026-05-21T22:44:30.000Z";
    const nowMs = Date.parse("2026-05-21T22:45:00.000Z");
    let worktreeEnsured = false;
    let launchAttempted = false;

    const result = await launchIssueChain(controlState, "84", {
        nowImpl: () => nowMs,
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "launch",
                    stage: "implement",
                    chunkNumber: 1,
                    reviewRound: 0,
                    currentDepth: 0,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    launchMethod: "wt.exe",
                    timestamps: {
                        launchPreparedAt: recentLaunchPreparedAt,
                    },
                    updatedAt: recentLaunchPreparedAt,
                },
            },
        }),
        ensureIssueWorktreeImpl: async () => {
            worktreeEnsured = true;
            return {
                ok: true,
                branchName: "issue/84-fix-login-race",
                worktreePath,
                created: false,
                resumed: true,
            };
        },
        launchNextSessionImpl: () => {
            launchAttempted = true;
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.alreadyLaunching, true);
    assert.equal(result.reasonCode, "launch_in_progress");
    assert.equal(result.branchName, "issue/84-fix-login-race");
    assert.equal(result.worktreePath, worktreePath);
    assert.equal(worktreeEnsured, false);
    assert.equal(launchAttempted, false);
});

test("launchIssueChain recovers an existing review resume from worktree handoff state when the root ledger is missing", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const handoffPath = path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-20_10-17.md");
    let ensureIssueWorktreeLedgerEntry = null;

    const result = await launchIssueChain(controlState, "84", {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {},
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({
            entry: {
                issueNumber: "84",
                chainId: null,
                branchName: "issue/84-fix-login-race",
                status: "in_progress",
                stage: "review",
                chunkNumber: 3,
                reviewRound: 0,
                currentDepth: 7,
                maxCommits: 10,
                implementAgent: "coder",
                reviewAgent: "reviewer-pro",
                releaseAgent: "chain-release",
                prBaseBranch: "main",
                handoffPath,
                handoffHeadSha: "5754c66000c4dbbabb73563842cd23df60d6a312",
                lastVerdict: null,
                worktreePath,
                stopReason: null,
            },
            error: null,
        }),
        ensureIssueWorktreeImpl: async (_controlState, _issueNumber, _issueJson, ledgerEntry) => {
            ensureIssueWorktreeLedgerEntry = ledgerEntry;
            return {
                ok: true,
                branchName: ledgerEntry.branchName,
                worktreePath: ledgerEntry.worktreePath,
                created: false,
                resumed: true,
            };
        },
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => ({
            ...metadata,
            stage: "review",
            chunk: "3",
            review_round: "0",
            depth: "7",
            max: "10",
            implement_agent: "coder",
            review_agent: "reviewer-pro",
            release_agent: "chain-release",
            handoff: handoffPath,
            handoff_head: "5754c66000c4dbbabb73563842cd23df60d6a312",
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        prepareWorktreeRuntimeImpl: async () => ({
            ok: true,
            artifacts: [],
            warnings: [],
        }),
        buildChainStartPromptImpl: () => {
            throw new Error("buildChainStartPrompt should not be used when recovery found a handoff");
        },
        buildSpawnPromptImpl: () => "recovered review prompt",
        launchNextSessionImpl: (state) => ({
            ok: true,
            launchMethod: state.spawnPrompt === "recovered review prompt" ? "wt.exe" : null,
        }),
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.resumed, true);
    assert.equal(result.stage, "review");
    assert.equal(result.promptKind, "resume");
    assert.deepEqual(ensureIssueWorktreeLedgerEntry, {
        issueNumber: "84",
        chainId: null,
        branchName: "issue/84-fix-login-race",
        status: "in_progress",
        stage: "review",
        chunkNumber: 3,
        reviewRound: 0,
        currentDepth: 7,
        maxCommits: 10,
        implementAgent: "coder",
        reviewAgent: "reviewer-pro",
        releaseAgent: "chain-release",
        prBaseBranch: "main",
        handoffPath,
        handoffHeadSha: "5754c66000c4dbbabb73563842cd23df60d6a312",
        lastVerdict: null,
        worktreePath,
        stopReason: null,
    });
    assert.equal(persistCalls.length, 2);
    assert.equal(persistCalls[0].reasonCode, "launch_prepared");
    assert.equal(persistCalls[0].stage, "review");
    assert.equal(persistCalls[1].reasonCode, "launch_started");
});

test("launchIssueChain resumes a stopped review chain at the inferred implement stage", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const launchCalls = [];
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const handoffPath = path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-05.md");

    const result = await launchIssueChain(controlState, "84", {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "stopped",
                    stage: "review",
                    chunkNumber: 2,
                    reviewRound: 1,
                    currentDepth: 5,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    handoffPath,
                    handoffHeadSha: "deadbeef",
                    lastVerdict: "approved",
                    stopReason: "Commit budget reached (5/5).",
                },
            },
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath,
            created: false,
            resumed: true,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => ({
            ...metadata,
            chain: "chain-84",
            stage: "implement",
            chunk: "3",
            review_round: "0",
            depth: "5",
            max: "5",
            implement_agent: "coder",
            review_agent: "reviewer-pro",
            release_agent: "chain-release",
            handoff: handoffPath,
            handoff_head: "deadbeef",
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        prepareWorktreeRuntimeImpl: async () => ({
            ok: true,
            artifacts: [],
            warnings: [],
        }),
        buildChainStartPromptImpl: () => {
            throw new Error("buildChainStartPrompt should not be used for a resumed stopped chain");
        },
        buildSpawnPromptImpl: () => "resume implement prompt",
        launchNextSessionImpl: (state) => {
            launchCalls.push({
                spawnAgent: state.spawnAgent,
                spawnPrompt: state.spawnPrompt,
                handoffFilePath: state.handoffFilePath,
                stage: state.stage,
                chunkNumber: state.chunkNumber,
                reviewRound: state.reviewRound,
            });
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.resumed, true);
    assert.equal(result.promptKind, "resume");
    assert.equal(result.stage, "implement");
    assert.equal(result.agent, "coder");
    assert.deepEqual(launchCalls, [
        {
            spawnAgent: "coder",
            spawnPrompt: "resume implement prompt",
            handoffFilePath: path.resolve(worktreePath, handoffPath),
            stage: "implement",
            chunkNumber: 3,
            reviewRound: 0,
        },
    ]);
    assert.equal(persistCalls.length, 2);
    assert.equal(persistCalls[0].reasonCode, "launch_prepared");
    assert.equal(persistCalls[0].stage, "implement");
    assert.equal(persistCalls[1].reasonCode, "launch_started");
    assert.equal(persistCalls[1].pendingAgent, "coder");
});

test("launchIssueChain relaunches a stale launch after the in-flight window expires", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const launchCalls = [];
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const staleLaunchStartedAt = "2026-05-21T22:40:00.000Z";
    const nowMs = Date.parse("2026-05-21T22:45:00.000Z");
    let recoveryAttempted = false;

    const result = await launchIssueChain(controlState, "84", {
        nowImpl: () => nowMs,
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "launch",
                    stage: "implement",
                    chunkNumber: 1,
                    reviewRound: 0,
                    currentDepth: 0,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    launchMethod: "wt.exe",
                    timestamps: {
                        launchStartedAt: staleLaunchStartedAt,
                    },
                    updatedAt: staleLaunchStartedAt,
                },
            },
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => {
            recoveryAttempted = true;
            return { entry: null, error: null };
        },
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath,
            created: false,
            resumed: true,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => ({
            ...metadata,
            chain: "chain-84",
            stage: "implement",
            chunk: "1",
            review_round: "0",
            depth: "0",
            max: "5",
            implement_agent: "coder",
            review_agent: "reviewer-pro",
            release_agent: "chain-release",
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        prepareWorktreeRuntimeImpl: async () => ({
            ok: true,
            artifacts: [],
            warnings: [],
        }),
        buildChainStartPromptImpl: () => "stale relaunch prompt",
        buildSpawnPromptImpl: () => {
            throw new Error("buildSpawnPrompt should not be used for a stale implement relaunch");
        },
        launchNextSessionImpl: (state) => {
            launchCalls.push({
                spawnAgent: state.spawnAgent,
                spawnPrompt: state.spawnPrompt,
                stage: state.stage,
            });
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.alreadyLaunching, undefined);
    assert.equal(result.resumed, true);
    assert.equal(recoveryAttempted, true);
    assert.deepEqual(launchCalls, [
        {
            spawnAgent: "coder",
            spawnPrompt: "stale relaunch prompt",
            stage: "implement",
        },
    ]);
    assert.equal(persistCalls.length, 2);
    assert.equal(persistCalls[0].reasonCode, "launch_prepared");
    assert.equal(persistCalls[1].reasonCode, "launch_started");
});

test("launchIssueChain applies a max-commit override to resumed chains and persists it", async () => {
    const controlState = createControlState();
    const persistCalls = [];
    const launchCalls = [];
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const handoffPath = path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-05.md");
    let hydratedMetadataInput = null;

    const result = await launchIssueChain(controlState, "84", {
        maxCommitsOverride: 10,
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "stopped",
                    stage: "review",
                    chunkNumber: 2,
                    reviewRound: 1,
                    currentDepth: 5,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    handoffPath,
                    handoffHeadSha: "deadbeef",
                    lastVerdict: "approved",
                    stopReason: "Commit budget reached (5/5).",
                },
            },
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath,
            created: false,
            resumed: true,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => {
            hydratedMetadataInput = metadata;
            return {
                ...metadata,
                chain: "chain-84",
                stage: "implement",
                chunk: "3",
                review_round: "0",
                depth: "5",
                max: String(metadata.max),
                implement_agent: "coder",
                review_agent: "reviewer-pro",
                release_agent: "chain-release",
                handoff: handoffPath,
                handoff_head: "deadbeef",
            };
        },
        persistChainLedgerImpl: async (state, overrides) => {
            persistCalls.push({
                overrides,
                maxCommits: state.maxCommits,
                maxCommitsSource: state.maxCommitsSource,
            });
        },
        prepareWorktreeRuntimeImpl: async () => ({
            ok: true,
            artifacts: [],
            warnings: [],
        }),
        buildChainStartPromptImpl: () => {
            throw new Error("buildChainStartPrompt should not be used for a resumed stopped chain");
        },
        buildSpawnPromptImpl: () => "resume implement prompt",
        launchNextSessionImpl: (state) => {
            launchCalls.push({
                spawnAgent: state.spawnAgent,
                maxCommits: state.maxCommits,
                maxCommitsSource: state.maxCommitsSource,
            });
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.deepEqual(hydratedMetadataInput, {
        issue: "84",
        pr_base: "main",
        max: "10",
    });
    assert.deepEqual(launchCalls, [
        {
            spawnAgent: "coder",
            maxCommits: 10,
            maxCommitsSource: "prompt",
        },
    ]);
    assert.equal(persistCalls.length, 2);
    assert.equal(persistCalls[0].maxCommits, 10);
    assert.equal(persistCalls[0].maxCommitsSource, "prompt");
    assert.equal(persistCalls[0].overrides.reasonCode, "launch_prepared");
    assert.equal(persistCalls[1].overrides.reasonCode, "launch_started");
});

test("launchIssueChain returns a clear error for stopped chains without an authoritative handoff", async () => {
    const controlState = createControlState();
    let ensureWorktreeCalled = false;

    const result = await launchIssueChain(controlState, "84", {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    status: "stopped",
                    stage: "review",
                    chunkNumber: 2,
                    reviewRound: 1,
                    currentDepth: 5,
                    branchName: "issue/84-fix-login-race",
                    worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
                    lastVerdict: "approved",
                },
            },
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        persistChainLedgerImpl: async () => {},
        ensureIssueWorktreeImpl: async () => {
            ensureWorktreeCalled = true;
            return {
                ok: true,
            };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(ensureWorktreeCalled, false);
    assert.match(result.error, /authoritative handoff is missing/i);
    assert.equal(result.branchName, "issue/84-fix-login-race");
});

test("ensureIssueWorktree rejects existing directories that are not valid git worktrees", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-launch-test-"));
    const existingDir = path.join(tempRoot, "repo.worktrees", "issue-84-fix-login-race");
    try {
        await mkdir(existingDir, { recursive: true });

        const result = await ensureIssueWorktree(
            {
                cwd: tempRoot,
                sharedRepoRoot: tempRoot,
            },
            "84",
            { title: "Fix login race" },
            {
                branchName: "issue/84-fix-login-race",
                worktreePath: existingDir,
            },
        );
        assert.equal(result.ok, false);
        assert.equal(result.branchName, "issue/84-fix-login-race");
        assert.equal(result.worktreePath, existingDir);
        assert.match(result.error, /not a valid git worktree/i);
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test("launchIssueChain stops before launch when git state could not be initialized", async () => {
    const controlState = createControlState();
    let launchAttempted = false;

    const result = await launchIssueChain(controlState, 84, {
        initializeGitStateImpl: async (state) => {
            if (state.cwd === "C:\\repo") {
                state.sharedRepoRoot ??= "C:\\repo";
                state.worktreePath ??= "C:\\repo";
                state.branchName ??= "main";
                state.currentHeadSha ??= "control-head";
                state.startHeadSha ??= "control-head";
            }
        },
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({ version: 1, issues: {} }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        persistChainLedgerImpl: async () => {},
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            created: false,
            resumed: true,
        }),
        launchNextSessionImpl: () => {
            launchAttempted = true;
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(launchAttempted, false);
    assert.equal(result.branchName, "issue/84-fix-login-race");
    assert.equal(result.worktreePath, "C:\\repo.worktrees\\issue-84-fix-login-race");
    assert.match(result.error, /Could not initialize git state for worktree/i);
});

test("launchIssueChain stops before launch when runtime hydration fails", async () => {
    const controlState = createControlState();
    let launchAttempted = false;

    const result = await launchIssueChain(controlState, 84, {
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({ version: 1, issues: {} }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        persistChainLedgerImpl: async () => {},
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            created: true,
            resumed: false,
        }),
        prepareWorktreeRuntimeImpl: async () => ({
            ok: false,
            error: "Could not hydrate runtime dependencies for this worktree.",
            artifacts: [],
            warnings: [],
        }),
        launchNextSessionImpl: () => {
            launchAttempted = true;
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, false);
    assert.equal(launchAttempted, false);
    assert.equal(result.branchName, "issue/84-fix-login-race");
    assert.equal(result.worktreePath, "C:\\repo.worktrees\\issue-84-fix-login-race");
    assert.match(result.error, /runtime dependencies/i);
});

test("formatChainLaunchToolResult returns a structured summary payload", () => {
    const result = formatChainLaunchToolResult([
        {
            issueNumber: "84",
            issueTitle: "Fix login race",
            ok: true,
            stage: "implement",
            agent: "coder",
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            launchMethod: "wt.exe",
            resumed: false,
        },
    ]);

    assert.equal(result.resultType, "success");
    assert.ok(result.textResultForLlm.includes("CHAIN launch results:"));
    assert.ok(result.textResultForLlm.includes('"issueNumber": "84"'));
});

test("formatChainLaunchToolResult reports already launching sessions as informational", () => {
    const result = formatChainLaunchToolResult([
        {
            issueNumber: "84",
            issueTitle: "Fix login race",
            ok: true,
            alreadyLaunching: true,
            stage: "implement",
            agent: "coder",
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            launchMethod: "wt.exe",
            resumed: true,
        },
    ]);

    assert.equal(result.resultType, "success");
    assert.ok(result.textResultForLlm.includes("launch already in progress"));
});

test("launchIssueChain bypasses recent-launch suppression when forceRelaunch is true", async () => {
    const controlState = createControlState();
    const debugCalls = [];
    const worktreePath = "C:\\repo.worktrees\\issue-84-fix-login-race";
    const recentLaunchStartedAt = "2026-05-21T22:44:30.000Z";
    const nowMs = Date.parse("2026-05-21T22:45:00.000Z");
    let launchAttempted = false;

    const result = await launchIssueChain(controlState, "84", {
        forceRelaunch: true,
        nowImpl: () => nowMs,
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({
            version: 1,
            issues: {
                "84": {
                    issueNumber: "84",
                    chainId: "chain-84",
                    status: "launch",
                    stage: "implement",
                    chunkNumber: 1,
                    reviewRound: 0,
                    currentDepth: 0,
                    maxCommits: 5,
                    implementAgent: "coder",
                    reviewAgent: "reviewer-pro",
                    releaseAgent: "chain-release",
                    prBaseBranch: "main",
                    branchName: "issue/84-fix-login-race",
                    worktreePath,
                    launchMethod: "wt.exe",
                    timestamps: { launchStartedAt: recentLaunchStartedAt },
                    updatedAt: recentLaunchStartedAt,
                },
            },
        }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath,
            created: false,
            resumed: true,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => ({
            ...metadata,
            chain: "chain-84",
            stage: "implement",
            chunk: "1",
            review_round: "0",
            depth: "0",
            max: "5",
            implement_agent: "coder",
            review_agent: "reviewer-pro",
            release_agent: "chain-release",
        }),
        persistChainLedgerImpl: async () => {},
        prepareWorktreeRuntimeImpl: async () => ({ ok: true, artifacts: [], warnings: [] }),
        buildChainStartPromptImpl: () => "forced fresh prompt",
        buildSpawnPromptImpl: () => { throw new Error("unexpected buildSpawnPrompt call"); },
        launchNextSessionImpl: (state) => {
            launchAttempted = true;
            return { ok: true, launchMethod: "wt.exe" };
        },
        writeDebugLogImpl: (event, payload) => {
            debugCalls.push({ event, payload });
        },
    });

    assert.equal(result.ok, true);
    assert.equal(result.alreadyLaunching, undefined, "forceRelaunch must bypass alreadyLaunching suppression");
    assert.equal(result.forceRelaunch, true);
    assert.equal(launchAttempted, true);
    assert.ok(
        debugCalls.some((d) => d.event === "chain-launch-force-relaunch-bypass"),
        "should log chain-launch-force-relaunch-bypass",
    );
    assert.ok(
        !debugCalls.some((d) => d.event === "chain-launch-suppressed-recent-launch"),
        "should not log chain-launch-suppressed-recent-launch when bypassed",
    );
});

test("launchIssueChain propagates relaunchMode onto launchState for spawn to consume", async () => {
    const controlState = createControlState();
    let capturedLaunchState = null;

    await launchIssueChain(controlState, "84", {
        relaunchMode: "new_window",
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({ version: 1, issues: {} }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            created: true,
            resumed: false,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => metadata,
        persistChainLedgerImpl: async () => {},
        prepareWorktreeRuntimeImpl: async () => ({ ok: true, artifacts: [], warnings: [] }),
        buildChainStartPromptImpl: () => "fresh prompt",
        buildSpawnPromptImpl: () => { throw new Error("unexpected buildSpawnPrompt call"); },
        launchNextSessionImpl: (state) => {
            capturedLaunchState = state;
            return { ok: true, launchMethod: "wt.exe-new-window" };
        },
        writeDebugLogImpl: () => {},
    });

    assert.equal(capturedLaunchState?.relaunchMode, "new_window");
    assert.equal(capturedLaunchState?.forceRelaunch, undefined);
});

test("launchIssueChain includes forceRelaunch and relaunchMode notes in reasonMessage and result", async () => {
    const controlState = createControlState();
    const persistCalls = [];

    const result = await launchIssueChain(controlState, "84", {
        forceRelaunch: true,
        relaunchMode: "new_window",
        initializeGitStateImpl: initializeGitStateStubFactory(),
        getIssueDetailsImpl: async () => ({
            ok: true,
            issue: {
                number: 84,
                title: "Fix login race",
                state: "OPEN",
                url: "https://example.test/issues/84",
                body: "",
                labels: [],
            },
        }),
        readChainLedgerImpl: async () => ({ version: 1, issues: {} }),
        recoverChainLedgerEntryFromWorktreeImpl: async () => ({ entry: null, error: null }),
        ensureIssueWorktreeImpl: async () => ({
            ok: true,
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            created: true,
            resumed: false,
        }),
        hydrateMetadataFromLedgerImpl: async (_state, metadata) => metadata,
        persistChainLedgerImpl: async (_state, overrides) => { persistCalls.push(overrides); },
        prepareWorktreeRuntimeImpl: async () => ({ ok: true, artifacts: [], warnings: [] }),
        buildChainStartPromptImpl: () => "fresh prompt",
        buildSpawnPromptImpl: () => { throw new Error("unexpected buildSpawnPrompt call"); },
        launchNextSessionImpl: () => ({ ok: true, launchMethod: "wt.exe-new-window" }),
        writeDebugLogImpl: () => {},
    });

    assert.equal(result.ok, true);
    assert.equal(result.forceRelaunch, true);
    assert.equal(result.relaunchMode, "new_window");
    // The persisted launch_started reason should mention both overrides.
    const launchStartedPersist = persistCalls.find((c) => c.reasonCode === "launch_started");
    assert.ok(launchStartedPersist, "launch_started persist call should exist");
    assert.ok(launchStartedPersist.reasonMessage.includes("(force_relaunch)"), "reasonMessage should mention force_relaunch");
    assert.ok(launchStartedPersist.reasonMessage.includes("[relaunch_mode=new_window]"), "reasonMessage should mention relaunch_mode");
});

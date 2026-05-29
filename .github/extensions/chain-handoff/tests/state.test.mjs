import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { armChainState, createState, getState, sessionStates, summarizeState } from "../src/state.mjs";

test("getState reuses the process-wide session map and updates cwd", () => {
    sessionStates.clear();
    try {
        const initialState = getState("session-1", "C:\\repo-a");
        const reusedState = getState("session-1", "C:\\repo-b");

        assert.equal(reusedState, initialState);
        assert.equal(reusedState.cwd, "C:\\repo-b");
        assert.equal(sessionStates.size, 1);
    } finally {
        sessionStates.clear();
    }
});

test("armChainState preserves defaults when metadata is absent or invalid", () => {
    const state = createState("session-1", path.resolve("chain-handoff-state-test-workspace"));

    armChainState(state, {
        issue: "not-an-issue",
        max: "0",
        stage: "qa",
        chunk: "0",
        review_round: "-1",
        handoff: "",
    });

    assert.equal(state.chainArmed, true);
    assert.match(state.chainId, /^[a-f0-9]{8}$/i);
    assert.equal(state.issueNumber, null);
    assert.equal(state.maxCommits, null);
    assert.equal(state.maxCommitsSource, null);
    assert.equal(state.stage, "implement");
    assert.equal(state.chunkNumber, 1);
    assert.equal(state.reviewRound, 0);
    assert.equal(state.implementAgent, "coder");
    assert.equal(state.reviewAgent, "reviewer");
    assert.equal(state.releaseAgent, "chain-release");
    assert.equal(state.prBaseBranch, "main");
    assert.equal(state.startupHandoffPath, null);
    assert.equal(state.startupHandoffHeadSha, null);
});

test("armChainState applies prompt metadata and resolves startup handoff fields", () => {
    const cwd = path.resolve("chain-handoff-state-test-workspace");
    const state = createState("session-1", cwd);

    armChainState(state, {
        chain: "chain-84",
        issue: "issue #84",
        depth: "2",
        max: "5",
        stage: "review",
        chunk: "3",
        review_round: "1",
        implement_agent: "coder-pro",
        review_agent: "reviewer-pro",
        release_agent: "release-pro",
        pr_base: "release/2026",
        handoff: ".github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md",
        handoff_head: "deadbeef",
    });

    assert.equal(state.chainId, "chain-84");
    assert.equal(state.issueNumber, "84");
    assert.equal(state.currentDepth, 2);
    assert.equal(state.maxCommits, 5);
    assert.equal(state.maxCommitsSource, "prompt");
    assert.equal(state.stage, "review");
    assert.equal(state.chunkNumber, 3);
    assert.equal(state.reviewRound, 1);
    assert.equal(state.implementAgent, "coder-pro");
    assert.equal(state.reviewAgent, "reviewer-pro");
    assert.equal(state.releaseAgent, "release-pro");
    assert.equal(state.prBaseBranch, "release/2026");
    assert.equal(
        state.startupHandoffPath,
        path.resolve(cwd, ".github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md"),
    );
    assert.equal(state.startupHandoffHeadSha, "deadbeef");
});

test("armChainState resolves startup handoff fields from the persisted worktree path", () => {
    const cwd = path.resolve("chain-handoff-control-plane-workspace");
    const worktreePath = path.resolve("chain-handoff-worktrees", "issue-84-fix-login-race");
    const state = createState("session-1", cwd);

    armChainState(state, {
        issue: "84",
        worktree_path: worktreePath,
        handoff: ".github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md",
        handoff_head: "deadbeef",
    });

    assert.equal(state.worktreePath, worktreePath);
    assert.equal(
        state.startupHandoffPath,
        path.resolve(worktreePath, ".github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md"),
    );
    assert.equal(state.startupHandoffHeadSha, "deadbeef");
});

test("armChainState routes the generic agent field to the active stage while respecting explicit overrides", () => {
    const cwd = path.resolve("chain-handoff-state-test-workspace");

    const implementState = createState("implement-session", cwd);
    armChainState(implementState, { stage: "implement", agent: "implement-generic" });
    assert.equal(implementState.implementAgent, "implement-generic");
    assert.equal(implementState.reviewAgent, "reviewer");
    assert.equal(implementState.releaseAgent, "chain-release");

    const reviewState = createState("review-session", cwd);
    armChainState(reviewState, {
        stage: "review",
        agent: "review-generic",
        review_agent: "review-explicit",
    });
    assert.equal(reviewState.implementAgent, "coder");
    assert.equal(reviewState.reviewAgent, "review-explicit");

    const releaseState = createState("release-session", cwd);
    armChainState(releaseState, { stage: "release", agent: "release-generic" });
    assert.equal(releaseState.releaseAgent, "release-generic");
    assert.equal(releaseState.reviewAgent, "reviewer");
});

test("summarizeState keeps the stable debug summary surface", () => {
    const state = createState("session-1", "C:\\repo-a");
    Object.assign(state, {
        stage: "review",
        chunkNumber: 2,
        reviewRound: 1,
        commitDelta: 1,
        currentDepth: 3,
        handoffRequested: true,
        handoffFilePath: "handoff.md",
        spawnPrepared: true,
        spawnAgent: "reviewer",
        currentHeadSha: "abc123",
        handoffHeadSha: "def456",
        transition: { verdict: "approved" },
    });

    assert.deepEqual(summarizeState(state), {
        sessionId: "session-1",
        stage: "review",
        chunkNumber: 2,
        reviewRound: 1,
        commitDelta: 1,
        currentDepth: 3,
        releaseAgent: "chain-release",
        prBaseBranch: "main",
        handoffRequested: true,
        handoffFilePath: "handoff.md",
        spawnPrepared: true,
        spawnAgent: "reviewer",
        launchAttempted: false,
        waitingForBackgroundTasks: false,
        currentHeadSha: "abc123",
        handoffHeadSha: "def456",
        transitionVerdict: "approved",
    });
});

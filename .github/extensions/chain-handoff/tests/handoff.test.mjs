import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { clearReadiness, invalidateHandoff, recordReviewTransition, setHandoffFile } from "../src/handoff.mjs";
import { createState } from "../src/state.mjs";

function createReviewState(overrides = {}) {
    const state = createState("session-1", "C:\\repo");
    Object.assign(state, {
        stage: "review",
        issueNumber: "84",
        chunkNumber: 2,
        reviewRound: 1,
        currentDepth: 3,
        implementAgent: "coder",
        reviewAgent: "reviewer",
        releaseAgent: "chain-release",
        currentHeadSha: "abc123",
        handoffRequested: true,
        handoffRequestTimeMs: 123,
        handoffFilePath: path.join("C:\\repo", ".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md"),
        handoffFileMtimeMs: 456,
        handoffHeadSha: "def456",
        spawnPrepared: true,
        spawnAgent: "reviewer",
        spawnPrompt: "prompt",
        pendingLedgerState: { stage: "implement", chunkNumber: 9, reviewRound: 0, currentDepth: 2, pendingAgent: "coder" },
        launchScheduled: true,
        launchAttempted: true,
        launchSucceeded: true,
        launchError: "old error",
        stopReason: "old stop",
        handoffShowsComplete: true,
    });
    return Object.assign(state, overrides);
}

test("clearReadiness resets launch and spawn state", () => {
    const state = createReviewState();

    clearReadiness(state);

    assert.equal(state.spawnPrepared, false);
    assert.equal(state.spawnAgent, null);
    assert.equal(state.spawnPrompt, null);
    assert.equal(state.pendingLedgerState, null);
    assert.equal(state.launchScheduled, false);
    assert.equal(state.launchAttempted, false);
    assert.equal(state.launchSucceeded, false);
    assert.equal(state.launchError, null);
    assert.equal(state.stopReason, null);
    assert.equal(state.handoffShowsComplete, false);
});

test("invalidateHandoff clears handoff tracking and readiness state", () => {
    const state = createReviewState();

    invalidateHandoff(state);

    assert.equal(state.handoffRequested, false);
    assert.equal(state.handoffRequestTimeMs, 0);
    assert.equal(state.handoffFilePath, null);
    assert.equal(state.handoffFileMtimeMs, 0);
    assert.equal(state.handoffHeadSha, null);
    assert.equal(state.spawnPrepared, false);
    assert.equal(state.pendingLedgerState, null);
});

test("setHandoffFile normalizes the path and ties it to the current HEAD", () => {
    const state = createReviewState();

    setHandoffFile(state, "C:/repo/.github/agents/handoffs/HANDOFF-2026-05-18_11-00.md", 999);

    assert.equal(
        state.handoffFilePath,
        path.normalize("C:/repo/.github/agents/handoffs/HANDOFF-2026-05-18_11-00.md"),
    );
    assert.equal(state.handoffFileMtimeMs, 999);
    assert.equal(state.handoffHeadSha, "abc123");
    assert.equal(state.spawnPrepared, false);
    assert.equal(state.launchAttempted, false);
});

test("setHandoffFile preserves launch attempt state when rewriting the same-head handoff", () => {
    const state = createReviewState({
        handoffHeadSha: "abc123",
        launchScheduled: false,
        launchAttempted: true,
        launchSucceeded: true,
        launchError: null,
    });

    setHandoffFile(state, "C:/repo/.github/agents/handoffs/HANDOFF-2026-05-18_11-30.md", 1_234);

    assert.equal(state.handoffHeadSha, "abc123");
    assert.equal(state.spawnPrepared, false);
    assert.equal(state.launchScheduled, false);
    assert.equal(state.launchAttempted, true);
    assert.equal(state.launchSucceeded, true);
    assert.equal(state.launchError, null);
});

test("recordReviewTransition validates stage, summary, and verdict", async () => {
    const wrongStageState = createReviewState({ stage: "implement" });
    const missingSummaryState = createReviewState();
    const invalidVerdictState = createReviewState();

    assert.equal(
        await recordReviewTransition(wrongStageState, { verdict: "approved", summary: "Looks good" }),
        "chain_transition is only meaningful during the review stage.",
    );
    assert.equal(
        await recordReviewTransition(missingSummaryState, { verdict: "approved", summary: "   " }),
        "chain_transition requires a non-empty summary.",
    );
    assert.equal(
        await recordReviewTransition(invalidVerdictState, { verdict: "later", summary: "Nope" }),
        "Review transitions must use verdict approved, changes_requested, or done.",
    );
});

test("recordReviewTransition routes approved reviews to the next chunk", async () => {
    const state = createReviewState();
    const persistCalls = [];

    const message = await recordReviewTransition(
        state,
        { verdict: "approved", summary: "Looks good" },
        {
            persistChainLedgerImpl: async (_state, overrides) => {
                persistCalls.push(overrides);
            },
        },
    );

    assert.equal(state.transition.verdict, "approved");
    assert.equal(state.transition.nextStage, "implement");
    assert.equal(state.transition.nextAgent, "coder");
    assert.equal(state.transition.nextChunkNumber, 3);
    assert.equal(state.transition.nextReviewRound, 0);
    assert.equal(state.transition.nextDepth, 3);
    assert.ok(message.includes("return to coder for chunk 3"));
    assert.equal(state.handoffFilePath, null);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "waiting");
    assert.equal(persistCalls[0].reasonCode, "review_verdict_recorded");
    assert.equal(persistCalls[0].pendingAgent, "coder");
    assert.ok(persistCalls[0].timestamps.reviewVerdictAt);
});

test("recordReviewTransition routes changes_requested back to the same chunk with a new review round", async () => {
    const state = createReviewState();
    const persistCalls = [];

    const message = await recordReviewTransition(
        state,
        {
            verdict: "changes_requested",
            summary: "Please fix the parser edge case",
            next_agent: "coder-pro",
        },
        {
            persistChainLedgerImpl: async (_state, overrides) => {
                persistCalls.push(overrides);
            },
        },
    );

    assert.equal(state.transition.verdict, "changes_requested");
    assert.equal(state.transition.nextStage, "implement");
    assert.equal(state.transition.nextAgent, "coder-pro");
    assert.equal(state.transition.nextChunkNumber, 2);
    assert.equal(state.transition.nextReviewRound, 2);
    assert.equal(state.transition.nextDepth, 3);
    assert.ok(message.includes("same chunk (review round 2)"));
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].pendingAgent, "coder-pro");
});

test("recordReviewTransition routes done reviews into release", async () => {
    const state = createReviewState();
    const persistCalls = [];

    const message = await recordReviewTransition(
        state,
        { verdict: "done", summary: "Ready for release" },
        {
            persistChainLedgerImpl: async (_state, overrides) => {
                persistCalls.push(overrides);
            },
        },
    );

    assert.equal(state.transition.verdict, "done");
    assert.equal(state.transition.nextStage, "release");
    assert.equal(state.transition.nextAgent, "chain-release");
    assert.equal(state.transition.nextChunkNumber, 2);
    assert.equal(state.transition.nextReviewRound, 1);
    assert.equal(state.transition.nextDepth, 3);
    assert.ok(message.includes("hand final branch wrap-up to chain-release"));
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].pendingAgent, "chain-release");
});

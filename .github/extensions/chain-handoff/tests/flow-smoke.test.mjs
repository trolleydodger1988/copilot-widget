import assert from "node:assert/strict";
import test from "node:test";

import { evaluateSpawnReadiness } from "../src/engine.mjs";
import { recordReviewTransition } from "../src/handoff.mjs";
import { finalizeReleaseStage } from "../src/release.mjs";
import { createState } from "../src/state.mjs";

function createSmokeState(overrides = {}) {
    return Object.assign(createState("session-smoke", "C:\\repo"), {
        chainArmed: true,
        issueNumber: "84",
        branchName: "feature/chain",
        currentHeadSha: "abc123",
        stage: "implement",
        chunkNumber: 1,
        reviewRound: 0,
        currentDepth: 0,
        commitDelta: 1,
        implementAgent: "coder",
        reviewAgent: "reviewer",
        releaseAgent: "chain-release",
        prBaseBranch: "main",
        handoffRequested: true,
        handoffRequestTimeMs: 1,
        handoffFilePath: "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_12-00.md",
        ...overrides,
    });
}

test("CHAIN flow smoke: implement handoff -> review done -> release completion", async () => {
    const state = createSmokeState();
    const session = {
        send: async () => {},
        log: async () => {},
    };

    const implementPersistCalls = [];
    const implementQueueMessages = [];

    await evaluateSpawnReadiness(session, state, {
        ensureIssueMetadataImpl: async () => {},
        readFileImpl: async () => "implementation is considered complete pending review",
        persistChainLedgerImpl: async (_state, overrides) => {
            implementPersistCalls.push(overrides);
        },
        buildSpawnPromptImpl: (_state, promptInput) =>
            `spawn:${promptInput.stage}:${promptInput.chunkNumber}:${promptInput.reviewRound}:${promptInput.depth}`,
        queueNextSessionLaunchImpl: (_state, message) => {
            implementQueueMessages.push(message);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(state.spawnPrepared, true);
    assert.equal(state.spawnAgent, "reviewer");
    assert.equal(state.spawnPrompt, "spawn:review:1:0:1");
    assert.equal(implementPersistCalls.length, 1);
    assert.equal(implementPersistCalls[0].status, "waiting");
    assert.equal(implementPersistCalls[0].stage, "review");
    assert.equal(implementPersistCalls[0].reasonCode, "next_session_queued");
    assert.deepEqual(implementQueueMessages, ["CHAIN is ready to hand chunk 1 to reviewer."]);

    state.stage = "review";
    state.currentDepth = 1;

    const transitionMessage = await recordReviewTransition(
        state,
        {
            verdict: "done",
            summary: "Everything looks good.",
        },
        {
            persistChainLedgerImpl: async () => {},
        },
    );
    assert.ok(transitionMessage.includes("hand final branch wrap-up to chain-release"));

    state.handoffRequested = true;
    state.handoffRequestTimeMs = 2;
    state.handoffFilePath = "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_12-05.md";

    const reviewPersistCalls = [];
    const reviewQueueMessages = [];

    await evaluateSpawnReadiness(session, state, {
        ensureIssueMetadataImpl: async () => {},
        readFileImpl: async () => "final review handoff",
        persistChainLedgerImpl: async (_state, overrides) => {
            reviewPersistCalls.push(overrides);
        },
        buildSpawnPromptImpl: (_state, promptInput) =>
            `spawn:${promptInput.stage}:${promptInput.chunkNumber}:${promptInput.reviewRound}:${promptInput.depth}`,
        queueNextSessionLaunchImpl: (_state, message) => {
            reviewQueueMessages.push(message);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(state.spawnPrepared, true);
    assert.equal(state.spawnAgent, "chain-release");
    assert.equal(state.spawnPrompt, "spawn:release:1:0:1");
    assert.equal(reviewPersistCalls.length, 1);
    assert.equal(reviewPersistCalls[0].status, "waiting");
    assert.equal(reviewPersistCalls[0].stage, "release");
    assert.equal(reviewPersistCalls[0].reasonCode, "next_session_queued");
    assert.deepEqual(reviewQueueMessages, ["CHAIN is ready to hand final branch wrap-up to chain-release."]);

    state.stage = "release";
    const releasePersistCalls = [];

    const releaseResult = await finalizeReleaseStage(state, {
        findOpenPullRequestForBranchImpl: async () => ({
            ok: true,
            pullRequest: {
                number: 84,
                url: "https://example.test/pr/84",
            },
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            releasePersistCalls.push(overrides);
        },
    });

    assert.deepEqual(releaseResult, {
        complete: true,
        message: "Release completed with PR #84: https://example.test/pr/84",
    });
    assert.equal(releasePersistCalls.length, 1);
    assert.equal(releasePersistCalls[0].status, "complete");
    assert.equal(releasePersistCalls[0].reasonCode, "pr_verified");
    assert.ok(releasePersistCalls[0].timestamps.releaseCheckedAt);
});
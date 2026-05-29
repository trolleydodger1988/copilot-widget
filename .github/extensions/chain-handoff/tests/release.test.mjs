import assert from "node:assert/strict";
import test from "node:test";

import { finalizeReleaseStage } from "../src/release.mjs";
import { createState } from "../src/state.mjs";

function createReleaseState(overrides = {}) {
    return Object.assign(createState("session-1", "C:\\repo"), {
        chunkNumber: 2,
        reviewRound: 1,
        currentDepth: 4,
        branchName: "feature/chain",
        ...overrides,
    });
}

test("finalizeReleaseStage records completion when an open PR already exists", async () => {
    const state = createReleaseState();
    const persistCalls = [];
    const attemptCounts = [];

    const result = await finalizeReleaseStage(state, {
        findOpenPullRequestForBranchImpl: async (_state, attempts) => {
            attemptCounts.push(attempts);
            return {
                ok: true,
                pullRequest: {
                    number: 84,
                    url: "https://example.test/pr/84",
                },
            };
        },
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
    });

    assert.deepEqual(attemptCounts, [3]);
    assert.deepEqual(result, {
        complete: true,
        message: "Release completed with PR #84: https://example.test/pr/84",
    });
    assert.equal(state.stopReason, result.message);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "complete");
    assert.equal(persistCalls[0].reasonCode, "pr_verified");
    assert.equal(persistCalls[0].reasonMessage, "Release completed with PR #84: https://example.test/pr/84");
    assert.deepEqual(persistCalls[0].pullRequest, {
        number: 84,
        url: "https://example.test/pr/84",
    });
    assert.ok(persistCalls[0].timestamps.releaseCheckedAt);
    assert.ok(persistCalls[0].timestamps.prVerifiedAt);
});

test("finalizeReleaseStage keeps the issue pending when no PR is open yet", async () => {
    const state = createReleaseState();
    const persistCalls = [];

    const result = await finalizeReleaseStage(state, {
        findOpenPullRequestForBranchImpl: async () => ({
            ok: true,
            pullRequest: null,
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
    });

    assert.deepEqual(result, {
        complete: false,
        message: "Release session ended before CHAIN could verify an open PR for branch feature/chain.",
    });
    assert.equal(state.stopReason, result.message);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "release_pending");
    assert.equal(persistCalls[0].reasonCode, "pr_not_found");
    assert.equal(persistCalls[0].reasonMessage, result.message);
    assert.ok(persistCalls[0].timestamps.releaseCheckedAt);
});

test("finalizeReleaseStage includes lookup errors when PR verification fails", async () => {
    const state = createReleaseState({ branchName: null });
    const persistCalls = [];

    const result = await finalizeReleaseStage(state, {
        findOpenPullRequestForBranchImpl: async () => ({
            ok: false,
            pullRequest: null,
            error: "gh authentication failed",
        }),
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
    });

    assert.deepEqual(result, {
        complete: false,
        message: "Release session ended before CHAIN could verify an open PR for branch unknown: gh authentication failed",
    });
    assert.equal(state.stopReason, result.message);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "release_pending");
    assert.equal(persistCalls[0].reasonCode, "pr_lookup_failed");
    assert.equal(persistCalls[0].reasonMessage, result.message);
    assert.ok(persistCalls[0].timestamps.releaseCheckedAt);
});

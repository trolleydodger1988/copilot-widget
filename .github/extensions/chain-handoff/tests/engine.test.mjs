import assert from "node:assert/strict";
import test from "node:test";

import {
    evaluateSpawnReadiness,
    handleIdle,
    maybeRequestHandoff,
    maybeSendReviewVerdictReminder,
} from "../src/engine.mjs";
import { createState } from "../src/state.mjs";

function createEngineState(overrides = {}) {
    return Object.assign(createState("session-1", "C:\\repo"), {
        chainArmed: true,
        issueNumber: "84",
        currentHeadSha: "abc123",
        handoffFilePath: "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md",
        branchName: "feature/chain",
        ...overrides,
    });
}

function createSession() {
    const calls = {
        send: [],
        log: [],
    };

    return {
        calls,
        send: async (payload) => {
            calls.send.push(payload);
        },
        log: async (message, options) => {
            calls.log.push({ message, options });
        },
    };
}

function stripDynamicLifecycleFields(overrides) {
    const { timestamps, ...rest } = overrides;
    return rest;
}

test("maybeRequestHandoff ignores implement sessions without new commits", async () => {
    const session = createSession();
    const state = createEngineState({ stage: "implement", commitDelta: 0, handoffRequested: false });

    const result = await maybeRequestHandoff(session, state, {
        scheduleImpl: () => {
            throw new Error("scheduleImpl should not run when no handoff is requested");
        },
    });

    assert.equal(result, false);
    assert.equal(state.handoffRequested, false);
    assert.deepEqual(session.calls.send, []);
});

test("maybeRequestHandoff logs and schedules the handoff prompt when a new implement commit is ready", async () => {
    const session = createSession();
    const state = createEngineState({ stage: "implement", commitDelta: 2 });
    const logCalls = [];
    const persistCalls = [];
    let scheduled = 0;

    const result = await maybeRequestHandoff(session, state, {
        buildHandoffRequestPromptImpl: () => "write the handoff now",
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        scheduleImpl: (callback) => {
            scheduled += 1;
            callback();
            return { unref() {} };
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result, true);
    assert.equal(state.handoffRequested, true);
    assert.ok(state.handoffRequestTimeMs > 0);
    assert.equal(scheduled, 1);
    assert.deepEqual(logCalls, [
        {
            key: "handoff-request-abc123",
            message: "CHAIN detected a new commit and is requesting a handoff file now.",
            options: undefined,
        },
    ]);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "waiting");
    assert.equal(persistCalls[0].reasonCode, "handoff_requested");
    assert.ok(persistCalls[0].timestamps.handoffRequestedAt);
    assert.deepEqual(session.calls.send, [{ prompt: "write the handoff now" }]);
});

test("maybeRequestHandoff still schedules the handoff prompt when attached background tasks exist", async () => {
    const session = createSession();
    let listCalls = 0;
    session.rpc = {
        tasks: {
            list: async () => {
                listCalls += 1;
                return {
                    tasks: [
                        {
                            id: "task-1",
                            type: "shell",
                            description: "Write session handoff markdown",
                            status: "running",
                            attachmentMode: "attached",
                            executionMode: "background",
                        },
                    ],
                };
            },
        },
    };
    const state = createEngineState({ stage: "implement", commitDelta: 1 });
    const persistCalls = [];
    let scheduled = 0;

    const result = await maybeRequestHandoff(session, state, {
        buildHandoffRequestPromptImpl: () => "write the handoff now",
        logOnceImpl: async () => {},
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        scheduleImpl: (callback) => {
            scheduled += 1;
            callback();
            return { unref() {} };
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result, true);
    assert.equal(listCalls, 0);
    assert.equal(scheduled, 1);
    assert.equal(state.handoffRequested, true);
    assert.equal(state.waitingForBackgroundTasks, false);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "waiting");
    assert.equal(persistCalls[0].reasonCode, "handoff_requested");
    assert.deepEqual(session.calls.send, [{ prompt: "write the handoff now" }]);
});

test("maybeRequestHandoff ignores active non-shell tasks when deciding whether to defer", async () => {
    const session = createSession();
    session.rpc = {
        tasks: {
            list: async () => ({
                tasks: [
                    {
                        id: "task-1",
                        type: "job",
                        description: "Compose multi-section watched-job cursor fallbacks",
                        status: "running",
                    },
                ],
            }),
        },
    };
    const state = createEngineState({ stage: "implement", commitDelta: 1 });
    const persistCalls = [];
    let scheduled = 0;

    const result = await maybeRequestHandoff(session, state, {
        buildHandoffRequestPromptImpl: () => "write the handoff now",
        logOnceImpl: async () => {},
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        scheduleImpl: (callback) => {
            scheduled += 1;
            callback();
            return { unref() {} };
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result, true);
    assert.equal(scheduled, 1);
    assert.equal(state.waitingForBackgroundTasks, false);
    assert.equal(persistCalls.length, 1);
    assert.deepEqual(session.calls.send, [{ prompt: "write the handoff now" }]);
});

test("maybeSendReviewVerdictReminder waits until the minimum session age is reached", async () => {
    const session = createSession();
    const state = createEngineState({
        stage: "review",
        transition: null,
        handoffRequested: false,
        reviewVerdictReminderSent: false,
        createdAtMs: Date.now(),
    });

    const result = await maybeSendReviewVerdictReminder(session, state, {
        reviewVerdictReminderMinSessionAgeMs: 10_000,
        scheduleImpl: () => {
            throw new Error("scheduleImpl should not run before the reminder age threshold");
        },
    });

    assert.equal(result, false);
    assert.equal(state.reviewVerdictReminderSent, false);
    assert.deepEqual(session.calls.send, []);
});

test("maybeSendReviewVerdictReminder logs and schedules a reminder once the session is old enough", async () => {
    const session = createSession();
    const state = createEngineState({
        stage: "review",
        transition: null,
        handoffRequested: false,
        reviewVerdictReminderSent: false,
        createdAtMs: Date.now() - 20_000,
    });
    const logCalls = [];

    const result = await maybeSendReviewVerdictReminder(session, state, {
        buildReviewVerdictReminderPromptImpl: () => "record a verdict",
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        scheduleImpl: (callback) => {
            callback();
            return { unref() {} };
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result, true);
    assert.equal(state.reviewVerdictReminderSent, true);
    assert.deepEqual(logCalls, [
        {
            key: "review-reminder-session-1",
            message: "CHAIN is reminding the reviewer to record a verdict before ending the session.",
            options: { level: "info" },
        },
    ]);
    assert.deepEqual(session.calls.send, [{ prompt: "record a verdict" }]);
});

test("evaluateSpawnReadiness stops cleanly when the handoff file disappears", async () => {
    const session = createSession();
    const state = createEngineState();
    const logCalls = [];
    const persistCalls = [];

    await evaluateSpawnReadiness(session, state, {
        ensureIssueMetadataImpl: async () => {},
        readFileImpl: async () => {
            const error = new Error("missing");
            error.code = "ENOENT";
            throw error;
        },
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(state.stopReason, "The handoff file disappeared before CHAIN could launch the next session.");
    assert.deepEqual(logCalls, [
        {
            key: "stop-handoff-missing-abc123",
            message: "CHAIN will stop after this session: The handoff file disappeared before CHAIN could launch the next session.",
            options: { level: "warning" },
        },
    ]);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].status, "blocked");
    assert.equal(persistCalls[0].reasonCode, "handoff_missing");
});

test("evaluateSpawnReadiness prepares the next review session after implementation", async () => {
    const session = createSession();
    const state = createEngineState({
        stage: "implement",
        commitDelta: 2,
        currentDepth: 1,
        chunkNumber: 3,
        reviewRound: 0,
        reviewAgent: "reviewer-pro",
    });
    const persistCalls = [];
    const queueCalls = [];
    const ensureCalls = [];

    await evaluateSpawnReadiness(session, state, {
        ensureIssueMetadataImpl: async (_session, currentState, force) => {
            ensureCalls.push({ sessionId: _session === session ? currentState.sessionId : null, force });
        },
        readFileImpl: async () => "implementation is considered complete pending review",
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        buildSpawnPromptImpl: () => "review spawn prompt",
        queueNextSessionLaunchImpl: (_state, message) => {
            queueCalls.push(message);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.deepEqual(ensureCalls, [{ sessionId: "session-1", force: true }]);
    assert.equal(state.handoffShowsComplete, true);
    assert.equal(state.spawnPrepared, true);
    assert.equal(state.spawnAgent, "reviewer-pro");
    assert.equal(state.spawnPrompt, "review spawn prompt");
    assert.equal(persistCalls.length, 1);
    assert.deepEqual(stripDynamicLifecycleFields(persistCalls[0]), {
        status: "waiting",
        stage: "review",
        chunkNumber: 3,
        reviewRound: 0,
        currentDepth: 3,
        lastVerdict: null,
        pendingAgent: "reviewer-pro",
        reasonCode: "next_session_queued",
        reasonMessage: "Queued reviewer-pro for chunk 3.",
    });
    assert.ok(persistCalls[0].timestamps.nextSessionQueuedAt);
    assert.deepEqual(queueCalls, ["CHAIN is ready to hand chunk 3 to reviewer-pro."]);
});

test("evaluateSpawnReadiness skips duplicate launch preparation when launch was already attempted", async () => {
    const session = createSession();
    const state = createEngineState({
        launchAttempted: true,
        launchSucceeded: true,
    });
    let ensureCalls = 0;
    let readFileCalls = 0;
    const persistCalls = [];
    const queueCalls = [];

    await evaluateSpawnReadiness(session, state, {
        ensureIssueMetadataImpl: async () => {
            ensureCalls += 1;
        },
        readFileImpl: async () => {
            readFileCalls += 1;
            return "handoff";
        },
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        queueNextSessionLaunchImpl: (_state, message) => {
            queueCalls.push(message);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(ensureCalls, 0);
    assert.equal(readFileCalls, 0);
    assert.equal(persistCalls.length, 0);
    assert.deepEqual(queueCalls, []);
});

test("evaluateSpawnReadiness stops review sessions that never recorded a verdict", async () => {
    const session = createSession();
    const state = createEngineState({ stage: "review", transition: null, currentDepth: 4 });
    const persistCalls = [];

    await evaluateSpawnReadiness(session, state, {
        ensureIssueMetadataImpl: async () => {},
        readFileImpl: async () => "review handoff",
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(state.stopReason, "No review verdict was recorded. Call chain_transition before ending the review session.");
    assert.equal(persistCalls.length, 1);
    assert.deepEqual(stripDynamicLifecycleFields(persistCalls[0]), {
        status: "blocked",
        stage: "review",
        chunkNumber: 1,
        reviewRound: 0,
        currentDepth: 4,
        lastVerdict: null,
        pendingAgent: null,
        reasonCode: "missing_review_verdict",
        reasonMessage: "No review verdict was recorded. Call chain_transition before ending the review session.",
    });
});

test("evaluateSpawnReadiness queues the next implement session after an approved review", async () => {
    const session = createSession();
    const state = createEngineState({
        stage: "review",
        transition: {
            verdict: "approved",
            nextStage: "implement",
            nextAgent: "coder-next",
            nextChunkNumber: 5,
            nextReviewRound: 0,
            nextDepth: 3,
        },
    });
    const persistCalls = [];
    const queueCalls = [];

    await evaluateSpawnReadiness(session, state, {
        readFileImpl: async () => "review handoff",
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        buildSpawnPromptImpl: () => "implement spawn prompt",
        queueNextSessionLaunchImpl: (_state, message) => {
            queueCalls.push(message);
        },
        effectiveMaxCommitsImpl: () => 5,
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(state.spawnPrepared, true);
    assert.equal(state.spawnAgent, "coder-next");
    assert.equal(state.spawnPrompt, "implement spawn prompt");
    assert.equal(persistCalls.length, 1);
    assert.deepEqual(stripDynamicLifecycleFields(persistCalls[0]), {
        status: "waiting",
        stage: "implement",
        chunkNumber: 5,
        reviewRound: 0,
        currentDepth: 3,
        lastVerdict: "approved",
        pendingAgent: "coder-next",
        reasonCode: "next_session_queued",
        reasonMessage: "Queued coder-next for chunk 5.",
    });
    assert.ok(persistCalls[0].timestamps.nextSessionQueuedAt);
    assert.deepEqual(queueCalls, ["CHAIN is ready to return to coder-next for chunk 5."]);
});

test("handleIdle invalidates stale handoffs and requests a fresh one", async () => {
    const session = createSession();
    const state = createEngineState({
        stage: "implement",
        commitDelta: 1,
        handoffHeadSha: "old-head",
        currentHeadSha: "new-head",
    });
    let invalidateCalls = 0;
    let maybeRequestCalls = 0;
    const logCalls = [];

    await handleIdle(session, state, {
        refreshGitStateImpl: async () => {},
        invalidateHandoffImpl: (currentState) => {
            invalidateCalls += 1;
            currentState.handoffFilePath = null;
            currentState.handoffHeadSha = null;
            currentState.handoffRequested = false;
        },
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        maybeRequestHandoffImpl: async () => {
            maybeRequestCalls += 1;
            return true;
        },
        maybeSendReviewVerdictReminderImpl: async () => {
            throw new Error("review reminder should not run after requesting a new handoff");
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(invalidateCalls, 1);
    assert.equal(maybeRequestCalls, 1);
    assert.equal(state.idleProcessing, false);
    assert.deepEqual(logCalls, [
        {
            key: "handoff-invalidated-new-head",
            message: "CHAIN detected a newer commit after the previous handoff and will request a fresh handoff for the latest work.",
            options: { level: "warning" },
        },
    ]);
});

test("handleIdle discovers a fresh handoff file and evaluates spawn readiness", async () => {
    const session = createSession();
    const state = createEngineState({
        stage: "review",
        handoffFilePath: null,
        handoffRequested: true,
        handoffRequestTimeMs: 123,
    });
    const evaluateCalls = [];
    const persistCalls = [];

    await handleIdle(session, state, {
        refreshGitStateImpl: async () => {},
        maybeRequestHandoffImpl: async () => false,
        maybeSendReviewVerdictReminderImpl: async () => false,
        findNewestHandoffSinceImpl: async (_state, minMtimeMs) => ({
            path: "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_11-00.md",
            mtimeMs: minMtimeMs + 1,
        }),
        setHandoffFileImpl: (currentState, filePath, mtimeMs) => {
            currentState.handoffFilePath = filePath;
            currentState.handoffFileMtimeMs = mtimeMs;
        },
        evaluateSpawnReadinessImpl: async (_session, currentState, options) => {
            evaluateCalls.push({
                handoffFilePath: currentState.handoffFilePath,
                queueImplType: typeof options.queueNextSessionLaunchImpl,
            });
        },
        evaluateSpawnReadinessOptions: {
            queueNextSessionLaunchImpl: () => {},
        },
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(state.idleProcessing, false);
    assert.deepEqual(evaluateCalls, [
        {
            handoffFilePath: "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_11-00.md",
            queueImplType: "function",
        },
    ]);
    assert.equal(persistCalls.length, 1);
    assert.equal(persistCalls[0].reasonCode, "handoff_recorded");
});

test("handleIdle keeps moving toward handoff when attached background tasks still exist", async () => {
    const session = createSession();
    let listCalls = 0;
    session.rpc = {
        tasks: {
            list: async () => {
                listCalls += 1;
                return {
                    tasks: [
                        {
                            id: "task-1",
                            type: "shell",
                            description: "Run repo-wide pyright",
                            status: "running",
                            attachmentMode: "attached",
                            executionMode: "background",
                        },
                    ],
                };
            },
        },
    };
    const state = createEngineState({
        stage: "implement",
        commitDelta: 1,
    });
    let refreshCalls = 0;
    let maybeRequestCalls = 0;
    let reminderCalls = 0;
    let evaluateCalls = 0;
    const persistCalls = [];

    await handleIdle(session, state, {
        refreshGitStateImpl: async () => {
            refreshCalls += 1;
        },
        maybeRequestHandoffImpl: async () => {
            maybeRequestCalls += 1;
            return true;
        },
        maybeSendReviewVerdictReminderImpl: async () => {
            reminderCalls += 1;
            return false;
        },
        evaluateSpawnReadinessImpl: async () => {
            evaluateCalls += 1;
        },
        persistChainLedgerImpl: async (_state, overrides) => {
            persistCalls.push(overrides);
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(listCalls, 0);
    assert.equal(refreshCalls, 1);
    assert.equal(maybeRequestCalls, 1);
    assert.equal(reminderCalls, 0);
    assert.equal(evaluateCalls, 0);
    assert.equal(state.waitingForBackgroundTasks, false);
    assert.equal(state.idleProcessing, false);
    assert.equal(persistCalls.length, 0);
});

test("handleIdle still evaluates spawn readiness after a handoff is already present", async () => {
    const session = createSession();
    let listCalls = 0;
    session.rpc = {
        tasks: {
            list: async () => {
                listCalls += 1;
                return {
                    tasks: [
                        {
                            id: "task-1",
                            type: "shell",
                            description: "Tail a long-running test log",
                            status: "running",
                            attachmentMode: "attached",
                            executionMode: "background",
                        },
                    ],
                };
            },
        },
    };
    const state = createEngineState({
        stage: "review",
        handoffRequested: true,
        transition: {
            verdict: "approved",
            nextStage: "implement",
            nextAgent: "coder-next",
            nextChunkNumber: 2,
            nextReviewRound: 0,
            nextDepth: 1,
        },
    });
    let reminderCalls = 0;
    let evaluateCalls = 0;

    await handleIdle(session, state, {
        listBlockingTasksImpl: async () => [],
        refreshGitStateImpl: async () => {},
        maybeRequestHandoffImpl: async () => {
            return false;
        },
        maybeSendReviewVerdictReminderImpl: async () => {
            reminderCalls += 1;
            return false;
        },
        evaluateSpawnReadinessImpl: async () => {
            evaluateCalls += 1;
        },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(listCalls, 0);
    assert.equal(reminderCalls, 1);
    assert.equal(evaluateCalls, 1);
    assert.equal(state.waitingForBackgroundTasks, false);
    assert.equal(state.idleProcessing, false);
});

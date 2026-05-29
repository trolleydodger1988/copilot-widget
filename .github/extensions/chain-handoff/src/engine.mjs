import { readFile } from "node:fs/promises";

import { HANDOFF_COMPLETE_RE, REVIEW_VERDICT_REMINDER_MIN_SESSION_AGE_MS } from "./constants.mjs";
import { findNewestHandoffSince, refreshGitState } from "./git.mjs";
import { ensureIssueMetadata } from "./github.mjs";
import { clearReadiness, invalidateHandoff, setHandoffFile } from "./handoff.mjs";
import { persistChainLedger } from "./ledger.mjs";
import { logOnce, writeDebugLog } from "./logger.mjs";
import { buildHandoffRequestPrompt, buildReviewVerdictReminderPrompt, buildSpawnPrompt } from "./prompt-builders.mjs";
import { summarizeState } from "./state.mjs";
import { effectiveMaxCommits } from "./utils.mjs";

function missingQueueNextSessionLaunch() {
    throw new Error("queueNextSessionLaunchImpl is required when preparing the next CHAIN session.");
}

function isoTimestampFromMs(value) {
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;
}

function buildLedgerProgressOverrides(state, overrides = {}) {
    return {
        stage: overrides.stage ?? state.pendingLedgerState?.stage ?? state.stage,
        chunkNumber: overrides.chunkNumber ?? state.pendingLedgerState?.chunkNumber ?? state.chunkNumber,
        reviewRound: overrides.reviewRound ?? state.pendingLedgerState?.reviewRound ?? state.reviewRound,
        currentDepth: overrides.currentDepth ?? state.pendingLedgerState?.currentDepth ?? state.currentDepth,
        lastVerdict: overrides.lastVerdict ?? state.transition?.verdict ?? null,
        pendingAgent: overrides.pendingAgent ?? state.pendingLedgerState?.pendingAgent ?? state.spawnAgent ?? null,
    };
}

async function persistLifecycleState(state, persistChainLedgerImpl, overrides = {}) {
    if (!state.issueNumber) {
        return;
    }

    await persistChainLedgerImpl(state, {
        ...buildLedgerProgressOverrides(state, overrides),
        ...overrides,
    });
}

export async function evaluateSpawnReadiness(session, state, options = {}) {
    const {
        ensureIssueMetadataImpl = ensureIssueMetadata,
        readFileImpl = readFile,
        handoffCompleteRe = HANDOFF_COMPLETE_RE,
        clearReadinessImpl = clearReadiness,
        persistChainLedgerImpl = persistChainLedger,
        buildSpawnPromptImpl = buildSpawnPrompt,
        queueNextSessionLaunchImpl = missingQueueNextSessionLaunch,
        effectiveMaxCommitsImpl = effectiveMaxCommits,
        logOnceImpl = logOnce,
        writeDebugLogImpl = writeDebugLog,
        summarizeStateImpl = summarizeState,
    } = options;

    if (!state.handoffFilePath) {
        return;
    }

    writeDebugLogImpl("evaluate-spawn-readiness-start", summarizeStateImpl(state));

    if (state.launchAttempted) {
        writeDebugLogImpl("evaluate-spawn-readiness-skip-launch-attempted", summarizeStateImpl(state));
        return;
    }

    if (state.issueNumber) {
        await ensureIssueMetadataImpl(session, state, true);
    }

    let handoffText;
    try {
        handoffText = await readFileImpl(state.handoffFilePath, "utf8");
    } catch (error) {
        if (error?.code === "ENOENT") {
            state.stopReason = "The handoff file disappeared before CHAIN could launch the next session.";
            await logOnceImpl(
                session,
                state,
                `stop-handoff-missing-${state.currentHeadSha}`,
                `CHAIN will stop after this session: ${state.stopReason}`,
                { level: "warning" },
            );
            await persistLifecycleState(state, persistChainLedgerImpl, {
                status: "blocked",
                reasonCode: "handoff_missing",
                reasonMessage: state.stopReason,
            });
            return;
        }
        throw error;
    }
    clearReadinessImpl(state);
    state.handoffShowsComplete = handoffCompleteRe.test(handoffText);

    if (state.stage === "implement") {
        const nextDepth = state.currentDepth + state.commitDelta;
        state.pendingLedgerState = {
            stage: "review",
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            currentDepth: nextDepth,
            pendingAgent: state.reviewAgent,
        };
        await persistLifecycleState(state, persistChainLedgerImpl, {
            status: "waiting",
            stage: "review",
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            currentDepth: nextDepth,
            lastVerdict: null,
            pendingAgent: state.reviewAgent,
            reasonCode: "next_session_queued",
            reasonMessage: `Queued ${state.reviewAgent} for chunk ${state.chunkNumber}.`,
            timestamps: {
                nextSessionQueuedAt: new Date().toISOString(),
                ...(isoTimestampFromMs(state.handoffFileMtimeMs)
                    ? { handoffRecordedAt: isoTimestampFromMs(state.handoffFileMtimeMs) }
                    : {}),
            },
        });
        state.spawnPrepared = true;
        state.spawnAgent = state.reviewAgent;
        state.spawnPrompt = buildSpawnPromptImpl(state, {
            stage: "review",
            depth: nextDepth,
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            implementAgent: state.implementAgent,
            reviewAgent: state.reviewAgent,
        });
        queueNextSessionLaunchImpl(
            state,
            `CHAIN is ready to hand chunk ${state.chunkNumber} to ${state.reviewAgent}.`,
        );
        writeDebugLogImpl("evaluate-spawn-readiness-ready", summarizeStateImpl(state));
        return;
    }

    if (!state.transition) {
        state.stopReason = "No review verdict was recorded. Call chain_transition before ending the review session.";
        await persistLifecycleState(state, persistChainLedgerImpl, {
            status: "blocked",
            stage: "review",
            reasonCode: "missing_review_verdict",
            reasonMessage: state.stopReason,
        });
        return;
    }

    if (state.transition.verdict === "done") {
        state.pendingLedgerState = {
            stage: "release",
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            currentDepth: state.currentDepth,
            pendingAgent: state.transition.nextAgent,
        };
        await persistLifecycleState(state, persistChainLedgerImpl, {
            status: "waiting",
            stage: "release",
            lastVerdict: state.transition.verdict,
            pendingAgent: state.transition.nextAgent,
            reasonCode: "next_session_queued",
            reasonMessage: `Queued ${state.transition.nextAgent} for final release wrap-up.`,
            timestamps: {
                nextSessionQueuedAt: new Date().toISOString(),
                ...(isoTimestampFromMs(state.handoffFileMtimeMs)
                    ? { handoffRecordedAt: isoTimestampFromMs(state.handoffFileMtimeMs) }
                    : {}),
            },
        });
        state.spawnPrepared = true;
        state.spawnAgent = state.transition.nextAgent;
        state.spawnPrompt = buildSpawnPromptImpl(state, {
            stage: "release",
            depth: state.transition.nextDepth,
            chunkNumber: state.transition.nextChunkNumber,
            reviewRound: state.transition.nextReviewRound,
            implementAgent: state.implementAgent,
            reviewAgent: state.reviewAgent,
            releaseAgent: state.releaseAgent,
            prBaseBranch: state.prBaseBranch,
        });
        queueNextSessionLaunchImpl(
            state,
            `CHAIN is ready to hand final branch wrap-up to ${state.transition.nextAgent}.`,
        );
        writeDebugLogImpl("evaluate-spawn-readiness-ready", summarizeStateImpl(state));
        return;
    }

    if (state.issueState === "CLOSED") {
        state.stopReason = `Issue #${state.issueNumber} is already closed.`;
        await persistLifecycleState(state, persistChainLedgerImpl, {
            status: "stopped",
            stage: "review",
            lastVerdict: state.transition.verdict,
            stopReason: state.stopReason,
            reasonCode: "issue_closed",
            reasonMessage: state.stopReason,
        });
        await logOnceImpl(
            session,
            state,
            `stop-issue-closed-${state.currentHeadSha}`,
            `CHAIN will stop after this session: ${state.stopReason}`,
            { level: "warning" },
        );
        return;
    }

    if (state.currentDepth >= effectiveMaxCommitsImpl(state)) {
        state.stopReason = `Commit budget reached (${state.currentDepth}/${effectiveMaxCommitsImpl(state)}).`;
        await persistLifecycleState(state, persistChainLedgerImpl, {
            status: "stopped",
            stage: "review",
            lastVerdict: state.transition.verdict,
            stopReason: state.stopReason,
            reasonCode: "commit_budget_reached",
            reasonMessage: state.stopReason,
        });
        await logOnceImpl(
            session,
            state,
            `stop-max-${state.currentHeadSha}`,
            `CHAIN will stop after this session: ${state.stopReason}`,
            { level: "info" },
        );
        return;
    }

    state.pendingLedgerState = {
        stage: state.transition.nextStage,
        chunkNumber: state.transition.nextChunkNumber,
        reviewRound: state.transition.nextReviewRound,
        currentDepth: state.transition.nextDepth,
        pendingAgent: state.transition.nextAgent,
    };
    await persistLifecycleState(state, persistChainLedgerImpl, {
        status: "waiting",
        stage: state.transition.nextStage,
        chunkNumber: state.transition.nextChunkNumber,
        reviewRound: state.transition.nextReviewRound,
        currentDepth: state.transition.nextDepth,
        lastVerdict: state.transition.verdict,
        pendingAgent: state.transition.nextAgent,
        reasonCode: "next_session_queued",
        reasonMessage:
            state.transition.verdict === "approved"
                ? `Queued ${state.transition.nextAgent} for chunk ${state.transition.nextChunkNumber}.`
                : `Queued ${state.transition.nextAgent} for review round ${state.transition.nextReviewRound} on chunk ${state.transition.nextChunkNumber}.`,
        timestamps: {
            nextSessionQueuedAt: new Date().toISOString(),
            ...(isoTimestampFromMs(state.handoffFileMtimeMs)
                ? { handoffRecordedAt: isoTimestampFromMs(state.handoffFileMtimeMs) }
                : {}),
        },
    });
    state.spawnPrepared = true;
    state.spawnAgent = state.transition.nextAgent;
    state.spawnPrompt = buildSpawnPromptImpl(state, {
        stage: state.transition.nextStage,
        depth: state.transition.nextDepth,
        chunkNumber: state.transition.nextChunkNumber,
        reviewRound: state.transition.nextReviewRound,
        implementAgent: state.implementAgent,
        reviewAgent: state.reviewAgent,
        releaseAgent: state.releaseAgent,
        prBaseBranch: state.prBaseBranch,
    });
    queueNextSessionLaunchImpl(
        state,
        state.transition.verdict === "approved"
            ? `CHAIN is ready to return to ${state.transition.nextAgent} for chunk ${state.transition.nextChunkNumber}.`
            : `CHAIN is ready to return to ${state.transition.nextAgent} for the same chunk (review round ${state.transition.nextReviewRound}).`,
    );
    writeDebugLogImpl("evaluate-spawn-readiness-ready", summarizeStateImpl(state));
}
export async function maybeRequestHandoff(session, state, options = {}) {
    const {
        persistChainLedgerImpl = persistChainLedger,
        logOnceImpl = logOnce,
        writeDebugLogImpl = writeDebugLog,
        summarizeStateImpl = summarizeState,
        buildHandoffRequestPromptImpl = buildHandoffRequestPrompt,
        scheduleImpl = setTimeout,
    } = options;

    if (!state.chainArmed || state.handoffRequested) {
        return false;
    }

    if (state.stage === "review") {
        if (!state.transition) {
            return false;
        }
    } else if (state.stage === "implement") {
        if (state.commitDelta <= 0) {
            return false;
        }
    } else {
        return false;
    }

    state.waitingForBackgroundTasks = false;
    state.handoffRequested = true;
    state.handoffRequestTimeMs = Date.now();
    await persistLifecycleState(state, persistChainLedgerImpl, {
        status: "waiting",
        reasonCode: "handoff_requested",
        reasonMessage:
            state.stage === "review"
                ? "Waiting for the reviewer to write the authoritative handoff."
                : "Waiting for the implementer to write the authoritative handoff.",
        timestamps: {
            handoffRequestedAt: new Date(state.handoffRequestTimeMs).toISOString(),
        },
    });
    writeDebugLogImpl("handoff-requested", summarizeStateImpl(state));
    await logOnceImpl(
        session,
        state,
        `handoff-request-${state.currentHeadSha}`,
        state.stage === "review"
            ? "CHAIN recorded a review verdict and is requesting a review handoff now."
            : "CHAIN detected a new commit and is requesting a handoff file now.",
    );

    scheduleImpl(() => {
        writeDebugLogImpl("handoff-request-send-start", summarizeStateImpl(state));
        void session
            .send({ prompt: buildHandoffRequestPromptImpl(state) })
            .catch((error) => {
                writeDebugLogImpl("handoff-request-send-error", {
                    ...summarizeStateImpl(state),
                    error: error.message,
                });
                void session.log(`CHAIN could not request the handoff automatically: ${error.message}`, {
                    level: "warning",
                });
            });
    }, 0);

    return true;
}

export async function maybeSendReviewVerdictReminder(session, state, options = {}) {
    const {
        reviewVerdictReminderMinSessionAgeMs = REVIEW_VERDICT_REMINDER_MIN_SESSION_AGE_MS,
        logOnceImpl = logOnce,
        writeDebugLogImpl = writeDebugLog,
        summarizeStateImpl = summarizeState,
        buildReviewVerdictReminderPromptImpl = buildReviewVerdictReminderPrompt,
        scheduleImpl = setTimeout,
    } = options;

    if (
        !state.chainArmed ||
        state.stage !== "review" ||
        state.transition ||
        state.handoffRequested ||
        state.reviewVerdictReminderSent
    ) {
        return false;
    }

    if (Date.now() - state.createdAtMs < reviewVerdictReminderMinSessionAgeMs) {
        return false;
    }

    state.reviewVerdictReminderSent = true;
    writeDebugLogImpl("review-verdict-reminder-requested", summarizeStateImpl(state));
    await logOnceImpl(
        session,
        state,
        `review-reminder-${state.sessionId}`,
        "CHAIN is reminding the reviewer to record a verdict before ending the session.",
        { level: "info" },
    );

    scheduleImpl(() => {
        void session
            .send({ prompt: buildReviewVerdictReminderPromptImpl(state) })
            .catch((error) => {
                state.reviewVerdictReminderSent = false;
                writeDebugLogImpl("review-verdict-reminder-send-error", {
                    ...summarizeStateImpl(state),
                    error: error.message,
                });
                void session.log(`CHAIN could not send the review reminder automatically: ${error.message}`, {
                    level: "warning",
                });
            });
    }, 0);

    return true;
}
export async function handleIdle(session, state, options = {}) {
    const {
        refreshGitStateImpl = refreshGitState,
        invalidateHandoffImpl = invalidateHandoff,
        logOnceImpl = logOnce,
        maybeRequestHandoffImpl = maybeRequestHandoff,
        maybeSendReviewVerdictReminderImpl = maybeSendReviewVerdictReminder,
        findNewestHandoffSinceImpl = findNewestHandoffSince,
        setHandoffFileImpl = setHandoffFile,
        evaluateSpawnReadinessImpl = evaluateSpawnReadiness,
        evaluateSpawnReadinessOptions = {},
        persistChainLedgerImpl = persistChainLedger,
        writeDebugLogImpl = writeDebugLog,
        summarizeStateImpl = summarizeState,
    } = options;

    if (!state.chainArmed || state.idleProcessing) {
        return;
    }

    state.idleProcessing = true;
    writeDebugLogImpl("idle-start", summarizeStateImpl(state));
    try {
        state.waitingForBackgroundTasks = false;
        await refreshGitStateImpl(state);

        if (
            state.handoffFilePath &&
            state.handoffHeadSha &&
            state.currentHeadSha &&
            state.currentHeadSha !== state.handoffHeadSha
        ) {
            invalidateHandoffImpl(state);
            await logOnceImpl(
                session,
                state,
                `handoff-invalidated-${state.currentHeadSha}`,
                "CHAIN detected a newer commit after the previous handoff and will request a fresh handoff for the latest work.",
                { level: "warning" },
            );
        }

        if (state.stage === "implement" && state.commitDelta <= 0) {
            return;
        }

        const handoffRequested = await maybeRequestHandoffImpl(session, state);
        if (handoffRequested) {
            return;
        }

        const reviewReminderSent = await maybeSendReviewVerdictReminderImpl(session, state);
        if (reviewReminderSent) {
            return;
        }

        if (!state.handoffFilePath && state.handoffRequested) {
            const handoffMatch = await findNewestHandoffSinceImpl(state, state.handoffRequestTimeMs);
            if (handoffMatch) {
                setHandoffFileImpl(state, handoffMatch.path, handoffMatch.mtimeMs);
                await persistLifecycleState(state, persistChainLedgerImpl, {
                    status: "waiting",
                    reasonCode: "handoff_recorded",
                    reasonMessage: `Recorded authoritative handoff at ${handoffMatch.path}.`,
                    timestamps: {
                        handoffRecordedAt: new Date(handoffMatch.mtimeMs).toISOString(),
                    },
                });
            }
        }

        if (!state.handoffFilePath) {
            return;
        }

        await evaluateSpawnReadinessImpl(session, state, evaluateSpawnReadinessOptions);
        writeDebugLogImpl("idle-finish", summarizeStateImpl(state));
    } finally {
        state.idleProcessing = false;
    }
}

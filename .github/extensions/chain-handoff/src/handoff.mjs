import path from "node:path";

import { persistChainLedger } from "./ledger.mjs";
import { writeDebugLog } from "./logger.mjs";
import { normalizeAgentName } from "./parser.mjs";
import { summarizeState } from "./state.mjs";

export function clearReadiness(state) {
    state.spawnPrepared = false;
    state.spawnAgent = null;
    state.spawnPrompt = null;
    state.pendingLedgerState = null;
    state.launchScheduled = false;
    state.launchAttempted = false;
    state.launchSucceeded = false;
    state.launchError = null;
    state.stopReason = null;
    state.handoffShowsComplete = false;
}

export function invalidateHandoff(state) {
    writeDebugLog("handoff-invalidated", summarizeState(state));
    state.handoffRequested = false;
    state.handoffRequestTimeMs = 0;
    state.handoffFilePath = null;
    state.handoffFileMtimeMs = 0;
    state.handoffHeadSha = null;
    clearReadiness(state);
}

function shouldPreserveLaunchStateForHandoffRewrite(state) {
    if (!state.launchAttempted) {
        return false;
    }

    const previousHandoffHeadSha = String(state.handoffHeadSha || "").trim();
    const currentHeadSha = String(state.currentHeadSha || "").trim();
    return Boolean(previousHandoffHeadSha && currentHeadSha && previousHandoffHeadSha === currentHeadSha);
}

export function setHandoffFile(state, filePath, mtimeMs) {
    const preserveLaunchState = shouldPreserveLaunchStateForHandoffRewrite(state)
        ? {
              launchScheduled: state.launchScheduled,
              launchAttempted: state.launchAttempted,
              launchSucceeded: state.launchSucceeded,
              launchError: state.launchError,
          }
        : null;

    state.handoffFilePath = path.normalize(filePath);
    state.handoffFileMtimeMs = mtimeMs;
    state.handoffHeadSha = state.currentHeadSha;
    clearReadiness(state);
    if (preserveLaunchState) {
        Object.assign(state, preserveLaunchState);
    }
    writeDebugLog("handoff-file-set", {
        ...summarizeState(state),
        handoffFilePath: state.handoffFilePath,
        handoffFileMtimeMs: state.handoffFileMtimeMs,
        preservedLaunchAttempt: Boolean(preserveLaunchState),
    });
}

export async function recordReviewTransition(state, args, options = {}) {
    const {
        persistChainLedgerImpl = persistChainLedger,
    } = options;

    writeDebugLog("review-transition-recorded", {
        ...summarizeState(state),
        args,
    });
    if (state.stage !== "review") {
        return "chain_transition is only meaningful during the review stage.";
    }

    const verdict = String(args.verdict || "").trim().toLowerCase();
    const summary = String(args.summary || "").trim();
    if (!summary) {
        return "chain_transition requires a non-empty summary.";
    }

    const allowedVerdicts = new Set(["approved", "changes_requested", "done"]);
    if (!allowedVerdicts.has(verdict)) {
        return "Review transitions must use verdict approved, changes_requested, or done.";
    }

    invalidateHandoff(state);

    const nextImplementAgent = normalizeAgentName(args.next_agent) || state.implementAgent;

    if (verdict === "done") {
        state.transition = {
            verdict,
            summary,
            nextStage: "release",
            nextAgent: state.releaseAgent,
            nextChunkNumber: state.chunkNumber,
            nextReviewRound: state.reviewRound,
            nextDepth: state.currentDepth,
        };
        clearReadiness(state);
        await persistChainLedgerImpl(state, {
            status: "waiting",
            stage: state.stage,
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            currentDepth: state.currentDepth,
            lastVerdict: verdict,
            pendingAgent: state.transition.nextAgent,
            reasonCode: "review_verdict_recorded",
            reasonMessage: `Recorded review verdict '${verdict}'. Waiting for the review handoff before launching ${state.transition.nextAgent}.`,
            timestamps: {
                reviewVerdictAt: new Date().toISOString(),
            },
        });
        return [
            `Recorded review verdict '${verdict}'.`,
            `Summary: ${summary}`,
            `After the review handoff is written, the chain will hand final branch wrap-up to ${state.releaseAgent}.`,
        ].join(" ");
    }

    const nextChunkNumber = verdict === "approved" ? state.chunkNumber + 1 : state.chunkNumber;
    const nextReviewRound = verdict === "approved" ? 0 : state.reviewRound + 1;

    state.transition = {
        verdict,
        summary,
        nextStage: "implement",
        nextAgent: nextImplementAgent,
        nextChunkNumber,
        nextReviewRound,
        nextDepth: state.currentDepth,
    };
    clearReadiness(state);

    await persistChainLedgerImpl(state, {
        status: "waiting",
        stage: state.stage,
        chunkNumber: state.chunkNumber,
        reviewRound: state.reviewRound,
        currentDepth: state.currentDepth,
        lastVerdict: verdict,
        pendingAgent: state.transition.nextAgent,
        reasonCode: "review_verdict_recorded",
        reasonMessage: `Recorded review verdict '${verdict}'. Waiting for the review handoff before launching ${state.transition.nextAgent}.`,
        timestamps: {
            reviewVerdictAt: new Date().toISOString(),
        },
    });

    return [
        `Recorded review verdict '${verdict}'.`,
        `Summary: ${summary}`,
        verdict === "approved"
            ? `After the review handoff is written, the chain will return to ${nextImplementAgent} for chunk ${nextChunkNumber}.`
            : `After the review handoff is written, the chain will return to ${nextImplementAgent} for the same chunk (review round ${nextReviewRound}).`,
    ].join(" ");
}

import { findOpenPullRequestForBranch } from "./github.mjs";
import { persistChainLedger } from "./ledger.mjs";

export async function finalizeReleaseStage(state, options = {}) {
    const {
        findOpenPullRequestForBranchImpl = findOpenPullRequestForBranch,
        persistChainLedgerImpl = persistChainLedger,
        prLookupAttempts = 3,
    } = options;

    const releaseCheckedAt = new Date().toISOString();

    const prResult = await findOpenPullRequestForBranchImpl(state, prLookupAttempts);

    if (prResult.ok && prResult.pullRequest) {
        state.stopReason = `Release completed with PR #${prResult.pullRequest.number}: ${prResult.pullRequest.url}`;
        await persistChainLedgerImpl(state, {
            status: "complete",
            stage: "release",
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            currentDepth: state.currentDepth,
            lastVerdict: "done",
            stopReason: state.stopReason,
            reasonCode: "pr_verified",
            reasonMessage: state.stopReason,
            pullRequest: prResult.pullRequest,
            timestamps: {
                releaseCheckedAt,
                prVerifiedAt: releaseCheckedAt,
            },
        });
        return {
            complete: true,
            message: state.stopReason,
        };
    }

    state.stopReason = prResult.ok
        ? `Release session ended before CHAIN could verify an open PR for branch ${state.branchName || "unknown"}.`
        : `Release session ended before CHAIN could verify an open PR for branch ${state.branchName || "unknown"}: ${prResult.error}`;
    await persistChainLedgerImpl(state, {
        status: "release_pending",
        stage: "release",
        chunkNumber: state.chunkNumber,
        reviewRound: state.reviewRound,
        currentDepth: state.currentDepth,
        lastVerdict: "done",
        stopReason: state.stopReason,
        reasonCode: prResult.ok ? "pr_not_found" : "pr_lookup_failed",
        reasonMessage: state.stopReason,
        timestamps: {
            releaseCheckedAt,
        },
    });
    return {
        complete: false,
        message: state.stopReason,
    };
}

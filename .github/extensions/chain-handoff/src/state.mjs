import { randomUUID } from "node:crypto";

import {
    DEFAULT_AGENT,
    DEFAULT_PR_BASE,
    DEFAULT_RELEASE_AGENT,
    DEFAULT_REVIEW_AGENT,
} from "./constants.mjs";
import {
    normalizeAgentName,
    normalizeIssueNumber,
    normalizeStage,
    parseCommitBudget,
    parsePositiveInteger,
} from "./parser.mjs";
import { resolveMetadataPath } from "./utils.mjs";

export const sessionStates = new Map();

export function createState(sessionId, cwd) {
    return {
        sessionId,
        cwd,
        worktreePath: null,
        sharedRepoRoot: null,
        createdAtMs: Date.now(),
        chainArmed: false,
        orchestratorMode: false,
        chainId: null,
        issueNumber: null,
        issueState: null,
        issueTitle: null,
        issueUrl: null,
        maxCommits: null,
        maxCommitsSource: null,
        currentDepth: 0,
        stage: "implement",
        chunkNumber: 1,
        reviewRound: 0,
        implementAgent: DEFAULT_AGENT,
        reviewAgent: DEFAULT_REVIEW_AGENT,
        releaseAgent: DEFAULT_RELEASE_AGENT,
        prBaseBranch: DEFAULT_PR_BASE,
        startupHandoffPath: null,
        startupHandoffHeadSha: null,
        startupHandoffContext: null,
        startupHandoffContextLoaded: false,
        startupHandoffInjected: false,
        startHeadSha: null,
        currentHeadSha: null,
        branchName: null,
        commitDelta: 0,
        handoffRequested: false,
        handoffRequestTimeMs: 0,
        handoffFilePath: null,
        handoffFileMtimeMs: 0,
        handoffHeadSha: null,
        handoffShowsComplete: false,
        spawnPrepared: false,
        spawnAgent: null,
        spawnPrompt: null,
        pendingLedgerState: null,
        launchScheduled: false,
        launchAttempted: false,
        launchSucceeded: false,
        launchError: null,
        stopReason: null,
        transition: null,
        issueMetadataPromise: null,
        idleProcessing: false,
        waitingForBackgroundTasks: false,
        reviewVerdictReminderSent: false,
        loggedKeys: new Set(),
    };
}

export function getState(sessionId, cwd) {
    if (!sessionStates.has(sessionId)) {
        sessionStates.set(sessionId, createState(sessionId, cwd));
    }

    const state = sessionStates.get(sessionId);
    if (cwd) {
        state.cwd = cwd;
    }
    return state;
}

export function summarizeState(state) {
    return {
        sessionId: state.sessionId,
        stage: state.stage,
        chunkNumber: state.chunkNumber,
        reviewRound: state.reviewRound,
        commitDelta: state.commitDelta,
        currentDepth: state.currentDepth,
        releaseAgent: state.releaseAgent,
        prBaseBranch: state.prBaseBranch,
        handoffRequested: state.handoffRequested,
        handoffFilePath: state.handoffFilePath,
        spawnPrepared: state.spawnPrepared,
        spawnAgent: state.spawnAgent,
        launchAttempted: state.launchAttempted,
        waitingForBackgroundTasks: state.waitingForBackgroundTasks,
        currentHeadSha: state.currentHeadSha,
        handoffHeadSha: state.handoffHeadSha,
        transitionVerdict: state.transition?.verdict ?? null,
    };
}

export function armChainState(state, metadata) {
    state.chainArmed = true;

    if (!state.chainId) {
        state.chainId = metadata.chain || metadata.chain_id || randomUUID().slice(0, 8);
    }

    const issueNumber = normalizeIssueNumber(metadata.issue || metadata.issue_number);
    if (issueNumber && !state.issueNumber) {
        state.issueNumber = issueNumber;
    }

    const requestedDepth = parsePositiveInteger(metadata.depth || metadata.commits_completed);
    if (requestedDepth != null) {
        state.currentDepth = requestedDepth;
    }

    const requestedMax = parseCommitBudget(metadata.max || metadata.max_commits);
    if (requestedMax != null) {
        state.maxCommits = requestedMax;
        state.maxCommitsSource = "prompt";
    }

    const requestedStage = normalizeStage(metadata.stage);
    if (requestedStage) {
        state.stage = requestedStage;
    }

    const requestedChunk = parseCommitBudget(metadata.chunk);
    if (requestedChunk != null) {
        state.chunkNumber = requestedChunk;
    }

    const requestedReviewRound = parsePositiveInteger(metadata.review_round);
    if (requestedReviewRound != null) {
        state.reviewRound = requestedReviewRound;
    }

    const requestedImplementAgent = normalizeAgentName(
        metadata.implement_agent || metadata.coder_agent || (state.stage === "implement" ? metadata.agent : null),
    );
    if (requestedImplementAgent) {
        state.implementAgent = requestedImplementAgent;
    }

    const requestedReviewAgent = normalizeAgentName(
        metadata.review_agent || metadata.reviewer_agent || (state.stage === "review" ? metadata.agent : null),
    );
    if (requestedReviewAgent) {
        state.reviewAgent = requestedReviewAgent;
    }

    const requestedReleaseAgent = normalizeAgentName(
        metadata.release_agent || (state.stage === "release" ? metadata.agent : null),
    );
    if (requestedReleaseAgent) {
        state.releaseAgent = requestedReleaseAgent;
    }

    const requestedPrBase = String(
        metadata.pr_base || metadata.base_branch || metadata.target_branch || metadata.pr_target || "",
    ).trim();
    if (requestedPrBase) {
        state.prBaseBranch = requestedPrBase;
    }

    const requestedWorktreePath = resolveMetadataPath(state.sharedRepoRoot || state.cwd, metadata.worktree_path);
    if (requestedWorktreePath) {
        state.worktreePath = requestedWorktreePath;
    }

    const startupHandoffPath = resolveMetadataPath(state.worktreePath || state.cwd, metadata.handoff);
    if (startupHandoffPath) {
        state.startupHandoffPath = startupHandoffPath;
    }

    if (metadata.handoff_head) {
        state.startupHandoffHeadSha = String(metadata.handoff_head).trim();
    }
}

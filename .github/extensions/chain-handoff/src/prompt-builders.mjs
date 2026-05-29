import path from "node:path";

import { CHAIN_LEDGER_FILE, HANDOFF_DIRECTORY } from "./constants.mjs";
import { effectiveMaxCommits, toPromptPath } from "./utils.mjs";

export function buildChainContext(state) {
    const issueContext = state.issueNumber
        ? `This chained session is working issue #${state.issueNumber}.`
        : "This chained session was started without an explicit issue number.";
    const commitBudget = effectiveMaxCommits(state);
    const chainStateContext = `The current authoritative chain state is stage=${state.stage}, chunk=${state.chunkNumber}, review_round=${state.reviewRound}, depth=${state.currentDepth}, max=${commitBudget}.`;
    const baseContext = [
        "This conversation is part of an automated chained handoff workflow.",
        issueContext,
        `The total coding commit budget for this issue is ${commitBudget}.`,
        chainStateContext,
        `Never create or edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)} manually; CHAIN owns that file and persists it automatically.`,
        "If embedded chain metadata inside the handoff markdown disagrees with the current chain state above, trust the current chain state above.",
    ];

    if (state.stage === "review") {
        return [
            ...baseContext,
            `You are the reviewer for chunk ${state.chunkNumber}.`,
            "Review the last coding chunk described in the injected handoff.",
            "Do not create new commits unless the user explicitly asks for it.",
            "When your review is complete, call the chain_transition tool with verdict approved, changes_requested, or done and a concise summary before ending the session.",
            `After the verdict is recorded, the extension will request the review handoff automatically. If the verdict is done, it will then launch ${state.releaseAgent} to finish the final PR wrap-up against ${state.prBaseBranch}.`,
        ].join(" ");
    }

    if (state.stage === "release") {
        return [
            ...baseContext,
            `You are the release agent for chunk ${state.chunkNumber}.`,
            "Read the injected final review handoff before doing anything else.",
            "Do not modify source files or create another CHAIN handoff.",
            "Only create a commit if there are safe tracked changes already present in the working tree that belong to the release wrap-up.",
            `Push the current branch and create or update a pull request against ${state.prBaseBranch}.`,
            "Stop once an open pull request exists for the branch or you have a concrete blocker.",
        ].join(" ");
    }

    const reviewRoundText =
        state.reviewRound > 0
            ? ` This is review round ${state.reviewRound} for the same chunk after reviewer feedback.`
            : "";

    return [
        ...baseContext,
        `You are the implementer for chunk ${state.chunkNumber}.${reviewRoundText}`,
        "Make one coherent coding increment and create a real commit before expecting the chain to continue.",
        "Do not create a handoff document proactively unless a later prompt explicitly asks for it.",
        "When a handoff is requested, include the GitHub issue and PR context if available.",
    ].join(" ");
}

export function buildHandoffRequestPrompt(state) {
    const issueContext = state.issueNumber
        ? `The active issue is #${state.issueNumber}. `
        : "";

    if (state.stage === "review" && state.transition) {
        if (state.transition.verdict === "done") {
            return [
                "Invoke the handoff skill now and create a fresh handoff file under",
                ".github\\agents\\handoffs for this review session.",
                issueContext,
                `The recorded review verdict is ${state.transition.verdict}.`,
                `Summarize this review outcome clearly: ${state.transition.summary}`,
                `Do not edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)}; CHAIN will update it automatically.`,
                "Make the review handoff self-contained, include GitHub issue and PR details when available.",
                `Stop once the handoff file has been written. CHAIN will launch ${state.releaseAgent} automatically to finish the final branch wrap-up against ${state.prBaseBranch}.`,
            ].join(" ");
        }

        return [
            "Invoke the handoff skill now and create a fresh handoff file under",
            ".github\\agents\\handoffs for this review session.",
            issueContext,
            `The recorded review verdict is ${state.transition.verdict}.`,
            `Summarize this review outcome clearly: ${state.transition.summary}`,
            `Do not edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)}; CHAIN will update it automatically.`,
            "Make the review handoff self-contained, include GitHub issue and PR details when available, and stop once the handoff file has been written.",
        ].join(" ");
    }

    return [
        "Invoke the handoff skill now and create a fresh handoff file under",
        ".github\\agents\\handoffs for the work completed in this session.",
        issueContext,
        `Do not edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)}; CHAIN will update it automatically.`,
        "Make the handoff self-contained, include GitHub issue and PR details when available,",
        "and stop once the handoff file has been written.",
    ].join(" ");
}

export function buildReviewVerdictReminderPrompt(state) {
    const issueContext = state.issueNumber ? `This review is for issue #${state.issueNumber}. ` : "";

    return [
        "CHAIN reminder for this review session.",
        issueContext,
        "If your review is complete, call chain_transition now with verdict approved, changes_requested, or done before ending the session.",
        "If you are still investigating, continue the review and do not end the session until the verdict has been recorded.",
        "Once chain_transition succeeds, the extension will request the review handoff automatically.",
    ].join(" ");
}

export function buildChainStartPrompt(state) {
    const directive = buildChainDirective(state, {
        stage: state.stage,
        depth: state.currentDepth,
        chunkNumber: state.chunkNumber,
        reviewRound: state.reviewRound,
        implementAgent: state.implementAgent,
        reviewAgent: state.reviewAgent,
        releaseAgent: state.releaseAgent,
        prBaseBranch: state.prBaseBranch,
    });

    return [
        directive,
        state.issueNumber
            ? `Start the next commit-sized chunk for issue #${state.issueNumber}${state.issueTitle ? ` (${state.issueTitle})` : ""}.`
            : "Start the next commit-sized chunk for the assigned issue.",
        "You are starting a fresh chained session in a dedicated issue worktree.",
        "There is no authoritative handoff yet because this chain is starting from scratch.",
        "Read the GitHub issue and current repository state before changing code.",
        "Make one coherent coding increment, create a real commit, and wait for CHAIN to request a handoff.",
    ].join(" ");
}

export function buildOrchestratorContext(state) {
    const worktreeRoot = state.sharedRepoRoot
        ? `${state.sharedRepoRoot}.worktrees`
        : "a sibling .worktrees directory next to the shared repository root";

    return [
        "This session can orchestrate governed CHAIN launches for one or more GitHub issues.",
        "Plan first, then use chain_status to inspect chain progress, blockers, waiting reasons, and PR state.",
        "Use the chain_launch tool whenever the user wants to start or resume issue work in dedicated worktrees.",
        "Use the chain_status tool whenever the user wants to monitor existing issue chains or decide what needs attention next.",
        "Prefer chain_launch over raw git worktree commands or manually typing CHAIN directives.",
        "Stay in the control plane and avoid directly editing source files from this session unless the user explicitly overrides that constraint.",
        `By default, issue worktrees live under ${worktreeRoot}.`,
        "Each launched issue chain runs as an external Copilot session in its own worktree and terminal, while this session stays the control plane.",
        "Each launch result includes the issue number, branch, worktree path, stage, and terminal launch status.",
        "Each status result includes the issue number, lifecycle status, stage, branch, worktree path, handoff context, blocker reason, and conditional PR enrichment.",
        "Use /fleet for parallel planning when helpful, but delegate actual branch/worktree/session setup to chain_launch.",
    ].join(" ");
}

export function buildChainDirective(state, options = {}) {
    const tokens = ["CHAIN"];
    if (state.issueNumber) {
        tokens.push(`issue=${state.issueNumber}`);
    }

    tokens.push(`max=${effectiveMaxCommits(state)}`);
    tokens.push(`depth=${options.depth ?? state.currentDepth}`);
    tokens.push(`stage=${options.stage ?? state.stage}`);
    tokens.push(`chunk=${options.chunkNumber ?? state.chunkNumber}`);
    tokens.push(`review_round=${options.reviewRound ?? state.reviewRound}`);
    tokens.push(`chain=${state.chainId}`);
    tokens.push(`implement_agent=${options.implementAgent ?? state.implementAgent}`);
    tokens.push(`review_agent=${options.reviewAgent ?? state.reviewAgent}`);
    tokens.push(`release_agent=${options.releaseAgent ?? state.releaseAgent}`);
    tokens.push(`pr_base=${encodeURIComponent(options.prBaseBranch ?? state.prBaseBranch)}`);

    if (state.handoffFilePath) {
        tokens.push(`handoff=${encodeURIComponent(toPromptPath(state.cwd, state.handoffFilePath))}`);
    }

    if (state.handoffHeadSha) {
        tokens.push(`handoff_head=${state.handoffHeadSha}`);
    }

    return tokens.join(" ");
}

export function buildSpawnPrompt(state, nextState) {
    const handoffPath = toPromptPath(state.cwd, state.handoffFilePath);
    const directive = buildChainDirective(state, nextState);
    let stagePrompt;
    let transitionPrompt;

    if (nextState.stage === "review") {
        stagePrompt = `You are the reviewer for chunk ${nextState.chunkNumber}. Review only the last coding chunk from the injected handoff.`;
        transitionPrompt =
            `When the review is complete, call chain_transition with verdict approved, changes_requested, or done before ending the session. After the verdict is recorded, the extension will request the review handoff automatically. If the verdict is done, it will then launch ${state.releaseAgent} to finish the final PR wrap-up against ${state.prBaseBranch}.`;
    } else if (nextState.stage === "release") {
        stagePrompt =
            "You are the dedicated release agent. The final review already passed, so use the injected handoff as your authoritative release brief.";
        transitionPrompt =
            `Do not create another CHAIN handoff. Commit only if tracked release-wrap-up changes already exist, then push the current branch and create or update a pull request against ${state.prBaseBranch}. Stop once an open pull request exists for the branch or you have a concrete blocker.`;
    } else {
        stagePrompt = `You are the implementer for chunk ${nextState.chunkNumber}${
            nextState.reviewRound > 0 ? ` after review round ${nextState.reviewRound}` : ""
        }. Use the injected handoff as your authoritative baton-pass context.`;
        transitionPrompt = "Stop after the next coherent coding chunk so the chain can continue cleanly.";
    }

    return [
        directive,
        `Read ${handoffPath} first. Then read the GitHub issue (parent and current, if applicable) and current repository state before changing code.`,
        "You are continuing work from another agent in a fresh session.",
        "The extension has injected that exact handoff as hidden startup context.",
        stagePrompt,
        "Use the handoff GitHub Context and Open Items sections before changing code.",
        "Mention the issue and PR from the handoff when they are relevant.",
        transitionPrompt,
    ].join(" ");
}

export function buildLaunchSummary(results) {
    if (!Array.isArray(results) || results.length === 0) {
        return "CHAIN did not receive any issue numbers to launch.";
    }

    const lines = ["CHAIN launch results:"];
    for (const result of results) {
        if (!result?.ok) {
            lines.push(
                `- #${result?.issueNumber || "unknown"}${result?.issueTitle ? ` ${result.issueTitle}` : ""}: failed - ${result?.error || "unknown error"}`,
            );
            continue;
        }

        if (result.alreadyLaunching) {
            lines.push(
                `- #${result.issueNumber} ${result.issueTitle || ""}: launch already in progress for ${result.stage} with ${result.agent} on ${result.branchName} at ${result.worktreePath}${result.launchMethod ? ` via ${result.launchMethod}` : ""}`,
            );
            continue;
        }

        const action = result.resumed ? "resumed" : "started";
        const overrideNotes = [
            result.forceRelaunch ? "force_relaunch" : null,
            result.relaunchMode && result.relaunchMode !== "default" ? `relaunch_mode=${result.relaunchMode}` : null,
        ]
            .filter(Boolean)
            .join(", ");
        lines.push(
            `- #${result.issueNumber} ${result.issueTitle || ""}: ${action} ${result.stage} with ${result.agent} on ${result.branchName} at ${result.worktreePath}${result.launchMethod ? ` via ${result.launchMethod}` : ""}${overrideNotes ? ` (${overrideNotes})` : ""}`,
        );
    }

    return lines.join("\n");
}

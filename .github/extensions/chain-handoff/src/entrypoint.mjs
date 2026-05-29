import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
    formatChainLaunchToolResult,
    launchIssueChains,
    parseChainLaunchArgs,
} from "./chain-launch.mjs";
import {
    ALLOWED_END_REASONS,
    CHAIN_LEDGER_FILE,
    HANDOFF_DIRECTORY,
    STOP_END_REASONS,
} from "./constants.mjs";
import { handleIdle } from "./engine.mjs";
import { initializeGitState } from "./git.mjs";
import { ensureIssueMetadata } from "./github.mjs";
import { buildStartupHandoffContext } from "./handoff-context.mjs";
import { recordReviewTransition, setHandoffFile } from "./handoff.mjs";
import { hydrateMetadataFromLedger, persistChainLedger } from "./ledger.mjs";
import { logOnce, writeDebugLog } from "./logger.mjs";
import { parseChainDirective } from "./parser.mjs";
import { buildChainContext, buildLaunchSummary, buildOrchestratorContext } from "./prompt-builders.mjs";
import { finalizeReleaseStage } from "./release.mjs";
import { launchNextSession, launchPreparedSessions, queueNextSessionLaunch } from "./spawn.mjs";
import { armChainState, getState, sessionStates, summarizeState } from "./state.mjs";
import { collectChainStatuses, formatChainStatusSummary, formatChainStatusToolResult } from "./status.mjs";
import { isChainLedgerPath, isHandoffPath, resolveToolPath, toPromptPath } from "./utils.mjs";

export const TERMINATION_SIGNALS = ["SIGINT", "SIGBREAK", "SIGHUP", "SIGTERM"];

function buildLedgerEditDeniedReason(state, filePath, toolName) {
    const promptPath = toPromptPath(state.cwd, filePath);
    return `Direct ${toolName} to ${promptPath} is not allowed. Never create or edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)} manually; CHAIN owns that file and persists it automatically.`;
}

function shouldEnableOrchestratorMode(prompt, state) {
    if (/^\s*\/fleet\b/i.test(String(prompt || ""))) {
        state.orchestratorMode = true;
        return true;
    }

    return Boolean(state.orchestratorMode);
}

function buildPendingLedgerProgress(state) {
    return state.pendingLedgerState ?? {
        stage: state.stage,
        chunkNumber: state.chunkNumber,
        reviewRound: state.reviewRound,
        currentDepth: state.currentDepth,
        pendingAgent: state.spawnAgent ?? null,
    };
}

async function persistLifecycleState(state, overrides = {}) {
    if (!state.chainArmed || !state.issueNumber) {
        return;
    }

    const progress = buildPendingLedgerProgress(state);
    await persistChainLedger(state, {
        stage: overrides.stage ?? progress.stage,
        chunkNumber: overrides.chunkNumber ?? progress.chunkNumber,
        reviewRound: overrides.reviewRound ?? progress.reviewRound,
        currentDepth: overrides.currentDepth ?? progress.currentDepth,
        lastVerdict: overrides.lastVerdict ?? state.transition?.verdict ?? null,
        pendingAgent: overrides.pendingAgent ?? progress.pendingAgent,
        ...overrides,
    });
}

function buildSessionEndLifecycleReason(reason) {
    if (reason === "abort" || reason === "error" || reason === "timeout") {
        return {
            reasonCode: `session_${reason}`,
            reasonMessage: `CHAIN session ended with reason '${reason}'.`,
        };
    }

    return {
        reasonCode: "session_ended",
        reasonMessage: `CHAIN session ended with reason '${reason || "unknown"}'.`,
    };
}

function normalizeCommandCwdString(value) {
    const trimmedValue = String(value || "").trim();
    if (!trimmedValue) {
        return null;
    }

    if (/^file:/i.test(trimmedValue)) {
        try {
            return fileURLToPath(trimmedValue);
        } catch {
            return null;
        }
    }

    return trimmedValue;
}

function extractCommandCwdCandidate(candidate) {
    if (!candidate) {
        return null;
    }

    if (typeof candidate === "string") {
        return normalizeCommandCwdString(candidate);
    }

    if (Array.isArray(candidate)) {
        for (const value of candidate) {
            const resolvedValue = extractCommandCwdCandidate(value);
            if (resolvedValue) {
                return resolvedValue;
            }
        }
        return null;
    }

    if (typeof candidate !== "object") {
        return null;
    }

    if (typeof candidate.fsPath === "string") {
        return normalizeCommandCwdString(candidate.fsPath);
    }

    if (typeof candidate.href === "string") {
        const resolvedHref = normalizeCommandCwdString(candidate.href);
        if (resolvedHref) {
            return resolvedHref;
        }
    }

    if (typeof candidate.path === "string") {
        const resolvedPath = normalizeCommandCwdString(candidate.path);
        if (resolvedPath) {
            return resolvedPath;
        }
    }

    const nestedCandidateKeys = [
        "cwd",
        "workingDirectory",
        "workspaceFolder",
        "workspacePath",
        "workspaceFolders",
        "folders",
        "rootPath",
        "uri",
    ];

    for (const key of nestedCandidateKeys) {
        const resolvedNestedValue = extractCommandCwdCandidate(candidate[key]);
        if (resolvedNestedValue) {
            return resolvedNestedValue;
        }
    }

    return null;
}

function resolveCommandContextCwd(context, fallbackCwd = null) {
    const candidates = [
        context?.cwd,
        context?.workingDirectory,
        context?.workspaceFolder,
        context?.workspacePath,
        context?.workspaceFolders,
        context?.folders,
        context?.workspace,
        context?.rootPath,
        fallbackCwd,
    ];

    for (const candidate of candidates) {
        const resolvedValue = extractCommandCwdCandidate(candidate);
        if (resolvedValue) {
            return resolvedValue;
        }
    }

    return null;
}

function getProcessCwd(processImpl) {
    if (typeof processImpl?.cwd !== "function") {
        return null;
    }

    try {
        return processImpl.cwd();
    } catch {
        return null;
    }
}

async function resolveJoinSession(joinSessionImpl) {
    if (typeof joinSessionImpl === "function") {
        return joinSessionImpl;
    }

    const { joinSession } = await import("@github/copilot-sdk/extension");
    return joinSession;
}

export async function startChainHandoffExtension({
    joinSessionImpl,
    processImpl = process,
    setTimeoutImpl = setTimeout,
    statImpl = stat,
    parseChainLaunchArgsImpl = parseChainLaunchArgs,
    launchIssueChainsImpl = launchIssueChains,
    collectChainStatusesImpl = collectChainStatuses,
    formatChainStatusSummaryImpl = formatChainStatusSummary,
    formatChainStatusToolResultImpl = formatChainStatusToolResult,
} = {}) {
    const resolvedJoinSession = await resolveJoinSession(joinSessionImpl);
    let session;
    let terminationSignalHandled = false;

    function resolveStateFromHookContext(sessionId, context, explicitFallbackCwd = null) {
        const priorState = sessionStates.get(sessionId);
        const fallbackCwd =
            explicitFallbackCwd ?? priorState?.cwd ?? priorState?.worktreePath ?? getProcessCwd(processImpl);
        const resolvedCwd = resolveCommandContextCwd(context, fallbackCwd);
        return getState(sessionId, resolvedCwd || fallbackCwd);
    }

    function handleTerminationSignal() {
        if (terminationSignalHandled) {
            return;
        }

        terminationSignalHandled = true;
        writeDebugLog("termination-signal", { signalHandled: true });
        launchPreparedSessions();
        const timer = setTimeoutImpl(() => processImpl.exit(0), 0);
        if (typeof timer?.unref === "function") {
            timer.unref();
        }
    }

    session = await resolvedJoinSession({
        tools: [
            {
                name: "chain_transition",
                description:
                    "Record the outcome of a chained review session so the extension can route the next Copilot agent.",
                parameters: {
                    type: "object",
                    properties: {
                        verdict: {
                            type: "string",
                            enum: ["approved", "changes_requested", "done"],
                            description:
                                "approved = review passed and coding can move to the next chunk; changes_requested = send the same chunk back to coder; done = stop the chain after this review handoff.",
                        },
                        summary: {
                            type: "string",
                            description: "Concise one-line summary of the review result.",
                        },
                        next_agent: {
                            type: "string",
                            description: "Optional override for the next coding agent profile when returning to implementation.",
                        },
                    },
                    required: ["verdict", "summary"],
                },
                skipPermission: true,
                handler: async (args, invocation) => {
                    const state = getState(invocation.sessionId);
                    return await recordReviewTransition(state, args);
                },
            },
            {
                name: "chain_launch",
                description:
                    "Create or resume one or more issue worktrees and launch external CHAIN sessions in fresh Copilot terminals, with an optional max-commit override.",
                parameters: {
                    type: "object",
                    properties: {
                        issues: {
                            type: "array",
                            description: "One or more GitHub issue numbers to launch as dedicated CHAIN worktrees.",
                            items: {
                                type: "integer",
                            },
                            minItems: 1,
                        },
                        max_commits: {
                            type: "integer",
                            minimum: 1,
                            description:
                                "Optional override for the total commit budget to persist for the launched chain(s).",
                        },
                        force_relaunch: {
                            type: "boolean",
                            description:
                                "When true, bypasses the recent-launch suppression window and forces a relaunch for the targeted issue(s). Use when a launch appears stuck and the operator wants to relaunch despite a recent launch entry.",
                        },
                        relaunch_mode: {
                            type: "string",
                            enum: ["default", "focus", "new_window"],
                            description:
                                "Controls how the session window is opened. 'default' appends a new tab to the named per-issue Windows Terminal window. 'focus' attempts to surface the existing issue window without opening a new tab (best-effort). 'new_window' forces a fresh Windows Terminal window instead of reusing the named target.",
                        },
                    },
                    required: ["issues"],
                },
                skipPermission: true,
                handler: async (args, invocation) => {
                    const fallbackCwd = sessionStates.get(invocation.sessionId)?.cwd ?? getProcessCwd(processImpl);
                    const resolvedCwd = resolveCommandContextCwd(invocation, fallbackCwd);
                    const state = getState(invocation.sessionId, resolvedCwd);
                    state.orchestratorMode = true;
                    writeDebugLog("chain-launch-tool-invoked", {
                        sessionId: invocation.sessionId,
                        cwd: state.cwd ?? null,
                        contextKeys: Object.keys(invocation || {}).sort(),
                    });
                    const launchArgs = parseChainLaunchArgsImpl(args);
                    if (!state.cwd) {
                        return formatChainLaunchToolResult([
                            {
                                issueNumber: null,
                                ok: false,
                                error: "Could not determine the current workspace folder for chain_launch.",
                            },
                        ]);
                    }

                    const results = await launchIssueChainsImpl(state, launchArgs.issueNumbers, {
                        maxCommitsOverride: launchArgs.maxCommits,
                        forceRelaunch: launchArgs.forceRelaunch ?? false,
                        relaunchMode: launchArgs.relaunchMode ?? "default",
                    });
                    return formatChainLaunchToolResult(results);
                },
            },
            {
                name: "chain_status",
                description:
                    "Inspect one or more CHAIN issue worktrees from the shared ledger, including lifecycle status, blockers, handoff state, worktree existence, and conditional PR enrichment.",
                parameters: {
                    type: "object",
                    properties: {
                        issues: {
                            type: "array",
                            description: "Optional GitHub issue numbers to inspect. Omit for the default attention view.",
                            items: {
                                type: "integer",
                            },
                            minItems: 1,
                        },
                        all: {
                            type: "boolean",
                            description: "Return every CHAIN issue from the shared ledger instead of only the issues that need attention.",
                        },
                        json: {
                            type: "boolean",
                            description: "Included for parity with /chain-status. The tool always returns structured JSON in its text payload.",
                        },
                    },
                },
                skipPermission: true,
                handler: async (args, invocation) => {
                    const fallbackCwd = sessionStates.get(invocation.sessionId)?.cwd ?? getProcessCwd(processImpl);
                    const resolvedCwd = resolveCommandContextCwd(invocation, fallbackCwd);
                    const state = getState(invocation.sessionId, resolvedCwd);
                    state.orchestratorMode = true;
                    if (!state.cwd) {
                        return {
                            resultType: "failure",
                            textResultForLlm: "Could not determine the current workspace folder for chain_status.",
                        };
                    }

                    const statusPayload = await collectChainStatusesImpl(state, args);
                    return formatChainStatusToolResultImpl(statusPayload);
                },
            },
        ],
        commands: [
            {
                name: "chain",
                description:
                    "Create or resume issue worktrees and launch CHAIN sessions for the specified issue numbers, optionally overriding the max commit budget.",
                handler: async (context) => {
                    const fallbackCwd = sessionStates.get(context.sessionId)?.cwd ?? getProcessCwd(processImpl);
                    const resolvedCwd = resolveCommandContextCwd(context, fallbackCwd);
                    const state = getState(context.sessionId, resolvedCwd);
                    state.orchestratorMode = true;
                    writeDebugLog("chain-command-invoked", {
                        sessionId: context.sessionId,
                        cwd: state.cwd ?? null,
                        contextKeys: Object.keys(context || {}).sort(),
                    });
                    const launchArgs = parseChainLaunchArgsImpl(context.args);
                    if (!state.cwd) {
                        await session.log(
                            "CHAIN could not determine the current workspace folder for /chain. Open the repository folder in this chat and try again.",
                            {
                                level: "warning",
                            },
                        );
                        return;
                    }

                    if (launchArgs.issueNumbers.length === 0) {
                        await session.log(
                            "Usage: /chain issue <number> [<more issue numbers>...] [--max-commits <n>] [--force-relaunch] [--relaunch-mode default|focus|new_window]",
                            { level: "warning" },
                        );
                        return;
                    }

                    const results = await launchIssueChainsImpl(state, launchArgs.issueNumbers, {
                        maxCommitsOverride: launchArgs.maxCommits,
                        forceRelaunch: launchArgs.forceRelaunch ?? false,
                        relaunchMode: launchArgs.relaunchMode ?? "default",
                    });
                    await session.log(buildLaunchSummary(results), {
                        level: results.every((result) => result.ok) ? "info" : "warning",
                    });
                },
            },
            {
                name: "chain-status",
                description:
                    "Inspect the shared CHAIN ledger for specific issues, all known issue chains, or the default set that still needs attention.",
                handler: async (context) => {
                    const fallbackCwd = sessionStates.get(context.sessionId)?.cwd ?? getProcessCwd(processImpl);
                    const resolvedCwd = resolveCommandContextCwd(context, fallbackCwd);
                    const state = getState(context.sessionId, resolvedCwd);
                    state.orchestratorMode = true;
                    if (!state.cwd) {
                        await session.log(
                            "CHAIN could not determine the current workspace folder for /chain-status. Open the repository folder in this chat and try again.",
                            { level: "warning" },
                        );
                        return;
                    }

                    const statusPayload = await collectChainStatusesImpl(state, context.args);
                    const message = statusPayload.args.json
                        ? JSON.stringify(statusPayload, null, 2)
                        : formatChainStatusSummaryImpl(statusPayload);
                    await session.log(message, { level: "info" });
                },
            },
        ],
        hooks: {
            onPreToolUse: async (input, invocation) => {
                const state = resolveStateFromHookContext(invocation.sessionId, input);
                const mutatingTool = input.toolName === "create" || input.toolName === "edit";
                const resolvedPath = resolveToolPath(state.cwd, input.toolArgs?.path);

                writeDebugLog("hook-pre-tool", {
                    sessionId: invocation.sessionId,
                    cwd: state.cwd ?? null,
                    toolName: input.toolName,
                    toolPath: input.toolArgs?.path ?? null,
                });

                if (!mutatingTool || !resolvedPath || !isChainLedgerPath(resolvedPath)) {
                    return;
                }

                const reason = buildLedgerEditDeniedReason(state, resolvedPath, input.toolName);

                writeDebugLog("ledger-manual-edit-denied", {
                    ...summarizeState(state),
                    toolName: input.toolName,
                    toolPath: toPromptPath(state.cwd, resolvedPath),
                });

                await logOnce(
                    session,
                    state,
                    `ledger-edit-denied-${state.issueNumber || "unknown"}-${state.sessionId}`,
                    `CHAIN blocked a direct ${input.toolName} to ${toPromptPath(state.cwd, resolvedPath)}. Never create or edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)} manually; CHAIN owns that file and persists it automatically.`,
                    { level: "warning" },
                );

                return {
                    permissionDecision: "deny",
                    permissionDecisionReason: reason,
                };
            },
            onSessionStart: async (input, invocation) => {
                const state = resolveStateFromHookContext(invocation.sessionId, input);
                writeDebugLog("hook-session-start", {
                    sessionId: invocation.sessionId,
                    cwd: state.cwd ?? null,
                    hasInitialPrompt: Boolean(input.initialPrompt),
                });
                await initializeGitState(state);

                if (!input.initialPrompt) {
                    return;
                }

                const directive = parseChainDirective(input.initialPrompt);
                if (!directive) {
                    if (shouldEnableOrchestratorMode(input.initialPrompt, state)) {
                        return {
                            additionalContext: buildOrchestratorContext(state),
                        };
                    }

                    return;
                }

                const hydratedMetadata = await hydrateMetadataFromLedger(state, directive.metadata);
                armChainState(state, hydratedMetadata);
                void ensureIssueMetadata(session, state);
                await persistLifecycleState(state, {
                    status: "active",
                    reasonCode: "session_started",
                    reasonMessage: `Started a ${state.stage} CHAIN session.`,
                    pendingAgent: null,
                    timestamps: {
                        sessionStartedAt: new Date().toISOString(),
                    },
                });

                const additionalContextParts = [buildChainContext(state)];
                const startupHandoffContext = await buildStartupHandoffContext(state);
                if (startupHandoffContext) {
                    state.startupHandoffInjected = true;
                    additionalContextParts.push(startupHandoffContext);
                }

                return {
                    additionalContext: additionalContextParts.join("\n\n"),
                };
            },
            onUserPromptSubmitted: async (input, invocation) => {
                const state = resolveStateFromHookContext(invocation.sessionId, input);
                writeDebugLog("hook-user-prompt", {
                    sessionId: invocation.sessionId,
                    cwd: state.cwd ?? null,
                    promptPreview: String(input.prompt || "").slice(0, 300),
                });
                const directive = parseChainDirective(input.prompt);

                if (directive) {
                    const hydratedMetadata = await hydrateMetadataFromLedger(state, directive.metadata);
                    armChainState(state, hydratedMetadata);
                    void ensureIssueMetadata(session, state);
                    await persistLifecycleState(state, {
                        status: "active",
                        reasonCode: "session_armed",
                        reasonMessage: `Armed a ${state.stage} CHAIN session from the current prompt.`,
                        pendingAgent: null,
                        timestamps: {
                            sessionStartedAt: new Date().toISOString(),
                        },
                    });

                    const additionalContextParts = [buildChainContext(state)];
                    if (!state.startupHandoffInjected) {
                        const startupHandoffContext = await buildStartupHandoffContext(state);
                        if (startupHandoffContext) {
                            additionalContextParts.push(startupHandoffContext);
                            state.startupHandoffInjected = true;
                        }
                    }

                    return {
                        modifiedPrompt:
                            directive.sanitizedPrompt || "Continue with the current task using the existing repository context.",
                        additionalContext: additionalContextParts.join("\n\n"),
                    };
                }

                if (shouldEnableOrchestratorMode(input.prompt, state)) {
                    return {
                        additionalContext: buildOrchestratorContext(state),
                    };
                }

                if (!state.chainArmed) {
                    return;
                }

                return {
                    additionalContext: buildChainContext(state),
                };
            },
            onPostToolUse: async (input, invocation) => {
                const state = resolveStateFromHookContext(invocation.sessionId, input);
                const mutatingTool = input.toolName === "create" || input.toolName === "edit";
                const resolvedPath = resolveToolPath(state.cwd, input.toolArgs?.path);
                writeDebugLog("hook-post-tool", {
                    sessionId: invocation.sessionId,
                    cwd: state.cwd ?? null,
                    toolName: input.toolName,
                    toolPath: input.toolArgs?.path ?? null,
                });

                if (!state.chainArmed || !state.handoffRequested) {
                    return;
                }

                if (!mutatingTool) {
                    return;
                }

                if (!resolvedPath || !isHandoffPath(resolvedPath)) {
                    return;
                }

                let fileStat;
                try {
                    fileStat = await statImpl(resolvedPath);
                } catch (error) {
                    if (error?.code === "ENOENT") {
                        return;
                    }
                    throw error;
                }
                if (fileStat.mtimeMs >= state.handoffRequestTimeMs) {
                    setHandoffFile(state, resolvedPath, fileStat.mtimeMs);
                    await persistLifecycleState(state, {
                        status: "waiting",
                        reasonCode: "handoff_recorded",
                        reasonMessage: `Recorded authoritative handoff at ${toPromptPath(state.cwd, resolvedPath)}.`,
                        pendingAgent: state.transition?.nextAgent ?? null,
                        timestamps: {
                            handoffRecordedAt: new Date(fileStat.mtimeMs).toISOString(),
                        },
                    });
                }
            },
            onSessionEnd: async (input, invocation) => {
                const state = resolveStateFromHookContext(invocation.sessionId, input);
                const sessionEndedAt = new Date().toISOString();
                writeDebugLog("hook-session-end", {
                    sessionId: invocation.sessionId,
                    cwd: state.cwd ?? null,
                    reason: input.reason,
                    state: summarizeState(state),
                });

                if (!state.chainArmed) {
                    sessionStates.delete(invocation.sessionId);
                    return;
                }

                try {
                    if (state.stage === "release") {
                        const releaseResult = await finalizeReleaseStage(state);
                        return {
                            cleanupActions: [
                                releaseResult.complete
                                    ? `CHAIN release complete: ${releaseResult.message}`
                                    : `CHAIN stopped: ${releaseResult.message}`,
                            ],
                        };
                    }

                    if (STOP_END_REASONS.has(input.reason)) {
                        const endReason = buildSessionEndLifecycleReason(input.reason);
                        await persistLifecycleState(state, {
                            status: "blocked",
                            reasonCode: endReason.reasonCode,
                            reasonMessage: endReason.reasonMessage,
                            timestamps: {
                                sessionEndedAt,
                            },
                        });
                        return {
                            cleanupActions: [`CHAIN stopped because the session ended with reason '${input.reason}'.`],
                        };
                    }

                    if (!ALLOWED_END_REASONS.has(input.reason)) {
                        const endReason = buildSessionEndLifecycleReason(input.reason);
                        await persistLifecycleState(state, {
                            status: "blocked",
                            reasonCode: endReason.reasonCode,
                            reasonMessage: endReason.reasonMessage,
                            timestamps: {
                                sessionEndedAt,
                            },
                        });
                        return;
                    }

                    if (!state.spawnPrepared || !state.spawnPrompt || !state.handoffFilePath) {
                        if (state.stopReason) {
                            return {
                                cleanupActions: [`CHAIN stopped: ${state.stopReason}`],
                            };
                        }

                        if (state.stage === "review" && !state.transition) {
                            await persistLifecycleState(state, {
                                status: "blocked",
                                reasonCode: "missing_review_verdict",
                                reasonMessage: "No review verdict was recorded. Call chain_transition before ending the review session.",
                                timestamps: {
                                    sessionEndedAt,
                                },
                            });
                            return {
                                cleanupActions: [
                                    "CHAIN stopped because the reviewer never recorded a verdict with chain_transition.",
                                ],
                            };
                        }

                        if (state.stage === "implement" && state.commitDelta <= 0) {
                            await persistLifecycleState(state, {
                                status: "stopped",
                                reasonCode: "no_commit_detected",
                                reasonMessage: "CHAIN stopped because no new commit was detected in this session.",
                                timestamps: {
                                    sessionEndedAt,
                                },
                            });
                            return {
                                cleanupActions: ["CHAIN stopped because no new commit was detected in this session."],
                            };
                        }

                        await persistLifecycleState(state, {
                            status: "blocked",
                            reasonCode: "missing_handoff",
                            reasonMessage: "CHAIN stopped because no fresh handoff file was available at shutdown.",
                            timestamps: {
                                sessionEndedAt,
                            },
                        });
                        return {
                            cleanupActions: ["CHAIN stopped because no fresh handoff file was available at shutdown."],
                        };
                    }

                    const launchResult = await launchNextSession(state);
                    const progress = buildPendingLedgerProgress(state);
                    await persistLifecycleState(state, {
                        status: launchResult.ok ? "launch" : "blocked",
                        stage: progress.stage,
                        chunkNumber: progress.chunkNumber,
                        reviewRound: progress.reviewRound,
                        currentDepth: progress.currentDepth,
                        pendingAgent: progress.pendingAgent,
                        reasonCode: launchResult.ok ? "launch_started" : "launch_failed",
                        reasonMessage: launchResult.ok
                            ? `Launched a ${progress.stage} session with ${state.spawnAgent}${launchResult.launchMethod ? ` via ${launchResult.launchMethod}` : ""}.`
                            : launchResult.stderr || launchResult.error || "CHAIN could not launch the next session automatically.",
                        launchMethod: launchResult.launchMethod ?? null,
                        timestamps: {
                            sessionEndedAt,
                            launchStartedAt: new Date().toISOString(),
                        },
                    });
                    if (!launchResult.ok) {
                        return {
                            cleanupActions: [
                                `CHAIN could not launch the next session: ${launchResult.stderr || launchResult.error || "unknown error"}`,
                            ],
                        };
                    }

                    return {
                        cleanupActions: [
                            `CHAIN launched the next session from ${toPromptPath(state.cwd, state.handoffFilePath)}.`,
                        ],
                    };
                } finally {
                    sessionStates.delete(invocation.sessionId);
                }
            },
        },
    });

    async function processReadyStates(eventName, predicate = () => true) {
        writeDebugLog(eventName, { sessionCount: sessionStates.size });
        for (const state of sessionStates.values()) {
            if (!predicate(state)) {
                continue;
            }

            try {
                await handleIdle(session, state, {
                    evaluateSpawnReadinessOptions: {
                        queueNextSessionLaunchImpl: (stateToLaunch, readyMessage) =>
                            queueNextSessionLaunch(session, stateToLaunch, readyMessage),
                    },
                });
            } catch (error) {
                await logOnce(
                    session,
                    state,
                    `idle-error-${state.sessionId}`,
                    `CHAIN hit an unexpected idle-processing error: ${error.message}`,
                    { level: "warning" },
                );
            }
        }
    }

    session.on("session.idle", async () => {
        await processReadyStates("event-session-idle");
    });

    session.on("session.background_tasks_changed", async () => {
        await processReadyStates("event-background-tasks-changed", (state) => state.waitingForBackgroundTasks);
    });

    session.on("session.shutdown", (event) => {
        writeDebugLog("event-session-shutdown", { shutdownType: event.data.shutdownType });
        if (event.data.shutdownType !== "routine") {
            return;
        }

        launchPreparedSessions();
    });

    for (const signal of TERMINATION_SIGNALS) {
        processImpl.on(signal, handleTerminationSignal);
    }

    processImpl.on("uncaughtException", (error) => {
        writeDebugLog("uncaught-exception", {
            message: error.message,
            stack: error.stack,
        });
        throw error;
    });

    processImpl.on("unhandledRejection", (reason) => {
        writeDebugLog("unhandled-rejection", {
            reason: reason instanceof Error ? reason.message : String(reason),
        });
    });

    return session;
}
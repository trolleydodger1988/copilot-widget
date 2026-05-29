import { mkdir, stat } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_PR_BASE } from "./constants.mjs";
import { initializeGitState, runCommand } from "./git.mjs";
import { getIssueDetails } from "./github.mjs";
import {
    deriveResumableLedgerEntry,
    hydrateMetadataFromLedger,
    persistChainLedger,
    readChainLedger,
    recoverChainLedgerEntryFromWorktree,
} from "./ledger.mjs";
import { writeDebugLog } from "./logger.mjs";
import { extractIssueChainMetadata, parseBooleanFlag, parseCommitBudget } from "./parser.mjs";
import { buildChainStartPrompt, buildLaunchSummary, buildSpawnPrompt } from "./prompt-builders.mjs";
import { launchNextSession } from "./spawn.mjs";
import { armChainState, createState } from "./state.mjs";
import { prepareWorktreeRuntime } from "./worktree-runtime.mjs";

const LAUNCH_IN_FLIGHT_WINDOW_MS = 120_000;

function buildLedgerProgressOverrides(state, overrides = {}) {
    return {
        stage: overrides.stage ?? state.stage,
        chunkNumber: overrides.chunkNumber ?? state.chunkNumber,
        reviewRound: overrides.reviewRound ?? state.reviewRound,
        currentDepth: overrides.currentDepth ?? state.currentDepth,
        lastVerdict: overrides.lastVerdict ?? state.transition?.verdict ?? null,
        pendingAgent: overrides.pendingAgent ?? state.pendingLedgerState?.pendingAgent ?? state.spawnAgent ?? null,
    };
}

async function persistLaunchLifecycle(state, persistChainLedgerImpl, overrides = {}) {
    if (!state.issueNumber) {
        return;
    }

    await persistChainLedgerImpl(state, {
        ...buildLedgerProgressOverrides(state, overrides),
        ...overrides,
    });
}

function parseTimestampMs(value) {
    if (typeof value !== "string" || !value.trim()) {
        return null;
    }

    const timestampMs = Date.parse(value);
    return Number.isFinite(timestampMs) ? timestampMs : null;
}

function resolveLaunchActivityTimestampMs(entry) {
    return (
        parseTimestampMs(entry?.timestamps?.launchStartedAt) ??
        parseTimestampMs(entry?.timestamps?.launchPreparedAt) ??
        parseTimestampMs(entry?.updatedAt)
    );
}

function isRecentLaunchEntry(entry, nowMs, launchWindowMs) {
    if (String(entry?.status || "").trim().toLowerCase() !== "launch") {
        return false;
    }

    const launchActivityTimestampMs = resolveLaunchActivityTimestampMs(entry);
    if (launchActivityTimestampMs == null) {
        return false;
    }

    const launchAgeMs = nowMs - launchActivityTimestampMs;
    return launchAgeMs >= 0 && launchAgeMs < launchWindowMs;
}

function buildLaunchInProgressMessage(issueNumber, entry, launchWindowMs) {
    const waitSeconds = Math.ceil(launchWindowMs / 1000);
    const stage = String(entry?.stage || "implement");
    const branchSegment = entry?.branchName ? ` on ${entry.branchName}` : "";
    const worktreeSegment = entry?.worktreePath ? ` at ${entry.worktreePath}` : "";
    return `Issue #${issueNumber} already has a ${stage} session launch in progress${branchSegment}${worktreeSegment}. Wait for it to register as active or retry after about ${waitSeconds} seconds if no session appears.`;
}

const VALID_RELAUNCH_MODES = new Set(["default", "focus", "new_window"]);

export function parseIssueNumbers(input) {
    if (Array.isArray(input)) {
        const normalized = [];
        for (const value of input) {
            const matches = String(value ?? "").match(/\d+/g) ?? [];
            for (const match of matches) {
                if (!normalized.includes(match)) {
                    normalized.push(match);
                }
            }
        }
        return normalized;
    }

    const matches = String(input ?? "").match(/\d+/g) ?? [];
    return [...new Set(matches)];
}

export function parseChainLaunchArgs(input) {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        const rawMode = String(input.relaunch_mode ?? input.relaunchMode ?? "default")
            .trim()
            .toLowerCase();
        return {
            issueNumbers: parseIssueNumbers(input.issues),
            maxCommits: parseCommitBudget(input.max_commits ?? input.maxCommits ?? input.max),
            forceRelaunch: parseBooleanFlag(input.force_relaunch ?? input.forceRelaunch),
            relaunchMode: VALID_RELAUNCH_MODES.has(rawMode) ? rawMode : "default",
        };
    }

    const tokens = Array.isArray(input)
        ? input.flatMap((value) => String(value ?? "").split(/\s+/).filter(Boolean))
        : String(input ?? "")
              .split(/\s+/)
              .filter(Boolean);
    const issueTokens = [];
    let maxCommits = null;
    let forceRelaunch = false;
    let relaunchMode = "default";

    for (let index = 0; index < tokens.length; index += 1) {
        const token = tokens[index];
        if (!token) {
            continue;
        }

        if (/^issues?$/i.test(token)) {
            continue;
        }

        const inlineOverrideMatch = /^--(?:max-commits|max)=(.+)$/i.exec(token);
        if (inlineOverrideMatch) {
            const parsedOverride = parseCommitBudget(inlineOverrideMatch[1]);
            if (parsedOverride != null) {
                maxCommits = parsedOverride;
            }
            continue;
        }

        if (/^--(?:max-commits|max)$/i.test(token)) {
            const overrideToken = tokens[index + 1];
            const parsedOverride = parseCommitBudget(overrideToken);
            if (parsedOverride != null) {
                maxCommits = parsedOverride;
            }
            index += 1;
            continue;
        }

        if (/^--force-relaunch$/i.test(token)) {
            forceRelaunch = true;
            continue;
        }

        const inlineRelaunchModeMatch = /^--relaunch-mode=(.+)$/i.exec(token);
        if (inlineRelaunchModeMatch) {
            const parsedMode = inlineRelaunchModeMatch[1].trim().toLowerCase();
            if (VALID_RELAUNCH_MODES.has(parsedMode)) {
                relaunchMode = parsedMode;
            }
            continue;
        }

        if (/^--relaunch-mode$/i.test(token)) {
            const modeToken = tokens[index + 1];
            if (modeToken) {
                const parsedMode = String(modeToken).trim().toLowerCase();
                if (VALID_RELAUNCH_MODES.has(parsedMode)) {
                    relaunchMode = parsedMode;
                }
                index += 1;
            }
            continue;
        }

        issueTokens.push(token);
    }

    return {
        issueNumbers: parseIssueNumbers(issueTokens),
        maxCommits,
        forceRelaunch,
        relaunchMode,
    };
}

export function slugifyIssueTitle(title) {
    const normalized = String(title ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 48);

    return normalized || "work";
}

export function buildIssueBranchName(issueNumber, issueTitle) {
    return `issue/${issueNumber}-${slugifyIssueTitle(issueTitle)}`;
}

export function buildIssueWorktreeName(issueNumber, issueTitle) {
    return `issue-${issueNumber}-${slugifyIssueTitle(issueTitle)}`;
}

export function deriveWorktreeRoot(sharedRepoRoot) {
    return `${sharedRepoRoot}.worktrees`;
}

export function getStageAgent(state) {
    if (state.stage === "review") {
        return state.reviewAgent;
    }

    if (state.stage === "release") {
        return state.releaseAgent;
    }

    return state.implementAgent;
}

async function pathExists(targetPath, statImpl = stat) {
    try {
        await statImpl(targetPath);
        return true;
    } catch (error) {
        if (error?.code === "ENOENT") {
            return false;
        }

        throw error;
    }
}

function normalizePathForComparison(targetPath) {
    const normalizedPath = path.normalize(targetPath);
    return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

function resolveGitPath(cwd, gitPath) {
    if (!gitPath) {
        return null;
    }

    if (path.isAbsolute(gitPath)) {
        return path.normalize(gitPath);
    }

    return path.resolve(cwd, gitPath);
}

function deriveSharedRepoRootFromCommonDir(worktreePath, gitCommonDir) {
    const resolvedCommonDir = resolveGitPath(worktreePath, gitCommonDir);
    if (!resolvedCommonDir) {
        return null;
    }

    return path.dirname(resolvedCommonDir);
}

async function inspectExistingWorktree(worktreePath, sharedRepoRoot, options = {}) {
    const { runCommandImpl = runCommand } = options;

    const topLevelResult = await runCommandImpl("git", ["rev-parse", "--show-toplevel"], worktreePath);
    if (!topLevelResult.ok || !topLevelResult.stdout) {
        return {
            ok: false,
            error: `Existing path ${worktreePath} is not a valid git worktree.${
                topLevelResult.stderr || topLevelResult.error ? ` ${topLevelResult.stderr || topLevelResult.error}` : ""
            }`,
        };
    }

    const resolvedWorktreePath = path.normalize(topLevelResult.stdout);
    const commonDirResult = await runCommandImpl("git", ["rev-parse", "--git-common-dir"], resolvedWorktreePath);
    if (sharedRepoRoot && commonDirResult.ok && commonDirResult.stdout) {
        const existingSharedRepoRoot = deriveSharedRepoRootFromCommonDir(
            resolvedWorktreePath,
            commonDirResult.stdout,
        );
        if (
            existingSharedRepoRoot &&
            normalizePathForComparison(existingSharedRepoRoot) !== normalizePathForComparison(sharedRepoRoot)
        ) {
            return {
                ok: false,
                error: `Existing path ${worktreePath} belongs to a different git repository.`,
            };
        }
    }

    return {
        ok: true,
        worktreePath: resolvedWorktreePath,
    };
}

function buildFreshLaunchMetadata(issueNumber, issueJson) {
    const derivedMetadata = extractIssueChainMetadata(issueJson);
    const metadata = {
        issue: String(issueNumber),
        stage: "implement",
        chunk: "1",
        depth: "0",
    };

    if (derivedMetadata.max_commits || derivedMetadata.max) {
        metadata.max = String(derivedMetadata.max_commits || derivedMetadata.max);
    }

    if (derivedMetadata.agent) {
        metadata.implement_agent = String(derivedMetadata.agent);
    }

    return metadata;
}

export async function ensureIssueWorktree(controlState, issueNumber, issueJson, ledgerEntry, options = {}) {
    const {
        mkdirImpl = mkdir,
        runCommandImpl = runCommand,
        statImpl = stat,
        deriveWorktreeRootImpl = deriveWorktreeRoot,
        buildIssueBranchNameImpl = buildIssueBranchName,
        buildIssueWorktreeNameImpl = buildIssueWorktreeName,
        prBaseBranch = DEFAULT_PR_BASE,
    } = options;

    const sharedRepoRoot = controlState.sharedRepoRoot ?? controlState.worktreePath ?? controlState.cwd;
    if (!sharedRepoRoot) {
        return {
            ok: false,
            error: "Could not determine the shared repository root for this session.",
        };
    }

    const branchName = ledgerEntry?.branchName || buildIssueBranchNameImpl(issueNumber, issueJson?.title);
    const defaultWorktreeRoot = deriveWorktreeRootImpl(sharedRepoRoot);
    const worktreePath = ledgerEntry?.worktreePath || path.join(defaultWorktreeRoot, buildIssueWorktreeNameImpl(issueNumber, issueJson?.title));
    const worktreeRoot = path.dirname(worktreePath);

    if (await pathExists(worktreePath, statImpl)) {
        const existingWorktree = await inspectExistingWorktree(worktreePath, sharedRepoRoot, {
            runCommandImpl,
        });
        if (!existingWorktree.ok) {
            return {
                ok: false,
                error: existingWorktree.error,
                branchName,
                worktreePath,
                worktreeRoot,
            };
        }

        const resolvedWorktreePath = existingWorktree.worktreePath || worktreePath;
        return {
            ok: true,
            branchName,
            worktreePath: resolvedWorktreePath,
            worktreeRoot: path.dirname(resolvedWorktreePath),
            resumed: Boolean(ledgerEntry),
            created: false,
        };
    }

    await mkdirImpl(worktreeRoot, { recursive: true });

    let addResult = await runCommandImpl(
        "git",
        ["worktree", "add", "-b", branchName, worktreePath, ledgerEntry?.prBaseBranch || prBaseBranch],
        sharedRepoRoot,
    );

    if (!addResult.ok) {
        addResult = await runCommandImpl("git", ["worktree", "add", worktreePath, branchName], sharedRepoRoot);
    }

    if (!addResult.ok) {
        return {
            ok: false,
            error: addResult.stderr || addResult.error || `Could not create worktree ${worktreePath}.`,
            branchName,
            worktreePath,
            worktreeRoot,
        };
    }

    return {
        ok: true,
        branchName,
        worktreePath,
        worktreeRoot,
        resumed: false,
        created: true,
    };
}

function buildLaunchPrompt(state, options = {}) {
    if (state.handoffFilePath) {
        return options.buildSpawnPromptImpl(state, {
            stage: state.stage,
            depth: state.currentDepth,
            chunkNumber: state.chunkNumber,
            reviewRound: state.reviewRound,
            implementAgent: state.implementAgent,
            reviewAgent: state.reviewAgent,
            releaseAgent: state.releaseAgent,
            prBaseBranch: state.prBaseBranch,
        });
    }

    return options.buildChainStartPromptImpl(state);
}

function buildStoppedResumeError(issueNumber, entry) {
    if (!entry?.handoffPath) {
        return `Could not resume stopped issue #${issueNumber} because the authoritative handoff is missing from the ledger state.`;
    }

    if (String(entry.stage || "") !== "review") {
        return `Could not resume stopped issue #${issueNumber} automatically from stage '${entry?.stage || "unknown"}'. Only stopped review chains can be resumed implicitly.`;
    }

    const verdict = String(entry.lastVerdict || "").trim().toLowerCase();
    if (verdict) {
        return `Could not resume stopped issue #${issueNumber} automatically because last review verdict '${verdict}' does not map to a resumable next session.`;
    }

    return `Could not resume stopped issue #${issueNumber} automatically because the stored stopped state is incomplete.`;
}

export async function launchIssueChain(controlState, issueNumber, options = {}) {
    const {
        initializeGitStateImpl = initializeGitState,
        getIssueDetailsImpl = getIssueDetails,
        readChainLedgerImpl = readChainLedger,
        ensureIssueWorktreeImpl = ensureIssueWorktree,
        hydrateMetadataFromLedgerImpl = hydrateMetadataFromLedger,
        armChainStateImpl = armChainState,
        createStateImpl = createState,
        persistChainLedgerImpl = persistChainLedger,
        launchNextSessionImpl = launchNextSession,
        buildChainStartPromptImpl = buildChainStartPrompt,
        buildSpawnPromptImpl = buildSpawnPrompt,
        getStageAgentImpl = getStageAgent,
        prepareWorktreeRuntimeImpl = prepareWorktreeRuntime,
        writeDebugLogImpl = writeDebugLog,
        prBaseBranch = DEFAULT_PR_BASE,
        maxCommitsOverride = null,
        forceRelaunch = false,
        relaunchMode = "default",
        recoverChainLedgerEntryFromWorktreeImpl = recoverChainLedgerEntryFromWorktree,
        launchInFlightWindowMs = LAUNCH_IN_FLIGHT_WINDOW_MS,
        nowImpl = () => Date.now(),
    } = options;

    const normalizedIssueNumber = String(issueNumber ?? "").match(/\d+/)?.[0] ?? null;
    if (!normalizedIssueNumber) {
        return {
            issueNumber: null,
            ok: false,
            error: "No valid issue number was provided.",
        };
    }

    await initializeGitStateImpl(controlState);
    controlState.orchestratorMode = true;

    const issueResult = await getIssueDetailsImpl(controlState.cwd, normalizedIssueNumber);
    if (!issueResult.ok || !issueResult.issue) {
        return {
            issueNumber: normalizedIssueNumber,
            ok: false,
            error: issueResult.error || `Could not load issue #${normalizedIssueNumber}.`,
        };
    }

    const issueJson = issueResult.issue;
    const ledgerState = createStateImpl(`ledger-${normalizedIssueNumber}-${Date.now().toString(36)}`, controlState.cwd);
    ledgerState.sharedRepoRoot = controlState.sharedRepoRoot ?? controlState.cwd;
    ledgerState.worktreePath = controlState.worktreePath ?? controlState.cwd;
    ledgerState.issueNumber = normalizedIssueNumber;
    ledgerState.issueTitle = typeof issueJson.title === "string" ? issueJson.title : null;
    ledgerState.issueState = typeof issueJson.state === "string" ? issueJson.state.toUpperCase() : null;
    ledgerState.issueUrl = typeof issueJson.url === "string" ? issueJson.url : null;
    ledgerState.prBaseBranch = prBaseBranch;
    const ledger = (await readChainLedgerImpl(controlState)) ?? { version: 1, issues: {} };
    const existingEntry = ledger.issues?.[String(normalizedIssueNumber)] ?? null;
    const directResumableEntry = deriveResumableLedgerEntry(existingEntry);
    const nowMs = nowImpl();

    if (directResumableEntry && isRecentLaunchEntry(directResumableEntry, nowMs, launchInFlightWindowMs)) {
        const launchActivityTimestampMs = resolveLaunchActivityTimestampMs(directResumableEntry);
        if (forceRelaunch) {
            // Operator explicitly bypassed suppression — log and continue to launch.
            writeDebugLogImpl("chain-launch-force-relaunch-bypass", {
                issueNumber: normalizedIssueNumber,
                forceRelaunch,
                relaunchMode,
                stage: directResumableEntry.stage ?? null,
                branchName: directResumableEntry.branchName ?? null,
                launchActivityTimestampMs,
                launchAgeMs: launchActivityTimestampMs == null ? null : nowMs - launchActivityTimestampMs,
                launchInFlightWindowMs,
            });
        } else {
            const reasonMessage = buildLaunchInProgressMessage(
                normalizedIssueNumber,
                directResumableEntry,
                launchInFlightWindowMs,
            );
            writeDebugLogImpl("chain-launch-suppressed-recent-launch", {
                issueNumber: normalizedIssueNumber,
                stage: directResumableEntry.stage ?? null,
                branchName: directResumableEntry.branchName ?? null,
                worktreePath: directResumableEntry.worktreePath ?? null,
                launchActivityTimestampMs,
                launchAgeMs: launchActivityTimestampMs == null ? null : nowMs - launchActivityTimestampMs,
                launchInFlightWindowMs,
            });
            return {
                issueNumber: normalizedIssueNumber,
                issueTitle: typeof issueJson.title === "string" ? issueJson.title : null,
                issueUrl: typeof issueJson.url === "string" ? issueJson.url : null,
                ok: true,
                alreadyLaunching: true,
                error: null,
                stage: directResumableEntry.stage ?? "implement",
                agent: getStageAgentImpl({
                    stage: directResumableEntry.stage ?? "implement",
                    implementAgent: directResumableEntry.implementAgent ?? "coder",
                    reviewAgent: directResumableEntry.reviewAgent ?? "reviewer",
                    releaseAgent: directResumableEntry.releaseAgent ?? "chain-release",
                }),
                branchName: directResumableEntry.branchName ?? null,
                worktreePath: directResumableEntry.worktreePath ?? null,
                prBaseBranch: directResumableEntry.prBaseBranch ?? prBaseBranch,
                resumed: true,
                worktreeCreated: false,
                launchMethod: directResumableEntry.launchMethod ?? null,
                promptKind: directResumableEntry.handoffPath ? "resume" : "fresh",
                reasonCode: "launch_in_progress",
                reasonMessage,
            };
        }
    }

    const shouldAttemptRecovery = !directResumableEntry || !directResumableEntry.worktreePath || !directResumableEntry.handoffPath;
    const recoveryResult =
        shouldAttemptRecovery && (!existingEntry || String(existingEntry.status || "") !== "needs_review_verdict")
            ? await recoverChainLedgerEntryFromWorktreeImpl(controlState, normalizedIssueNumber, {
                  existingEntry,
              })
            : { entry: null, error: null };

    let resumableEntry = directResumableEntry || recoveryResult.entry || null;
    if (directResumableEntry && recoveryResult.entry) {
        const directHandoff = String(directResumableEntry.handoffPath || "");
        const recoveredHandoff = String(recoveryResult.entry.handoffPath || "");
        if ((!directHandoff && recoveredHandoff) || (directHandoff && recoveredHandoff && directHandoff !== recoveredHandoff)) {
            resumableEntry = recoveryResult.entry;
        }
    }

    if (!resumableEntry && recoveryResult.error) {
        await persistLaunchLifecycle(ledgerState, persistChainLedgerImpl, {
            status: "blocked",
            branchName: existingEntry?.branchName ?? null,
            worktreePath: existingEntry?.worktreePath ?? null,
            reasonCode: "resume_recovery_failed",
            reasonMessage: recoveryResult.error,
            timestamps: {
                launchPreparedAt: new Date().toISOString(),
            },
        });
        return {
            issueNumber: normalizedIssueNumber,
            issueTitle: issueJson.title ?? null,
            ok: false,
            error: recoveryResult.error,
            branchName: existingEntry?.branchName ?? null,
            worktreePath: existingEntry?.worktreePath ?? null,
            resumed: false,
        };
    }

    if (!resumableEntry && String(existingEntry?.status || "") === "stopped") {
        await persistLaunchLifecycle(ledgerState, persistChainLedgerImpl, {
            status: "stopped",
            branchName: existingEntry?.branchName ?? null,
            worktreePath: existingEntry?.worktreePath ?? null,
            reasonCode: "resume_requires_operator",
            reasonMessage: buildStoppedResumeError(normalizedIssueNumber, existingEntry),
            timestamps: {
                launchPreparedAt: new Date().toISOString(),
            },
        });
        return {
            issueNumber: normalizedIssueNumber,
            issueTitle: issueJson.title ?? null,
            ok: false,
            error: buildStoppedResumeError(normalizedIssueNumber, existingEntry),
            branchName: existingEntry?.branchName ?? null,
            worktreePath: existingEntry?.worktreePath ?? null,
            resumed: false,
        };
    }

    const worktreeResult = await ensureIssueWorktreeImpl(controlState, normalizedIssueNumber, issueJson, resumableEntry, {
        prBaseBranch,
    });
    if (!worktreeResult.ok) {
        ledgerState.branchName = worktreeResult.branchName ?? null;
        ledgerState.worktreePath = worktreeResult.worktreePath ?? controlState.cwd;
        await persistLaunchLifecycle(ledgerState, persistChainLedgerImpl, {
            status: "blocked",
            branchName: worktreeResult.branchName ?? null,
            worktreePath: worktreeResult.worktreePath ?? null,
            reasonCode: "worktree_prepare_failed",
            reasonMessage: worktreeResult.error,
            timestamps: {
                launchPreparedAt: new Date().toISOString(),
            },
        });
        return {
            issueNumber: normalizedIssueNumber,
            issueTitle: issueJson.title ?? null,
            ok: false,
            error: worktreeResult.error,
            branchName: worktreeResult.branchName ?? null,
            worktreePath: worktreeResult.worktreePath ?? null,
        };
    }

    const runtimePreparation = await prepareWorktreeRuntimeImpl(controlState, worktreeResult.worktreePath, {
        sharedRepoRoot: controlState.sharedRepoRoot ?? controlState.worktreePath ?? controlState.cwd,
    });
    if (!runtimePreparation.ok) {
        ledgerState.branchName = worktreeResult.branchName ?? null;
        ledgerState.worktreePath = worktreeResult.worktreePath ?? null;
        await persistLaunchLifecycle(ledgerState, persistChainLedgerImpl, {
            status: "blocked",
            stage: resumableEntry?.stage ?? "implement",
            branchName: worktreeResult.branchName ?? null,
            worktreePath: worktreeResult.worktreePath ?? null,
            reasonCode: "runtime_prepare_failed",
            reasonMessage: runtimePreparation.error,
            timestamps: {
                launchPreparedAt: new Date().toISOString(),
            },
        });
        return {
            issueNumber: normalizedIssueNumber,
            issueTitle: issueJson.title ?? null,
            ok: false,
            error: runtimePreparation.error,
            branchName: worktreeResult.branchName ?? null,
            worktreePath: worktreeResult.worktreePath ?? null,
            resumed: Boolean(resumableEntry),
        };
    }

    const launchState = createStateImpl(
        `launch-${normalizedIssueNumber}-${Date.now().toString(36)}`,
        worktreeResult.worktreePath,
    );
    launchState.sharedRepoRoot = controlState.sharedRepoRoot ?? controlState.cwd;
    launchState.worktreePath = worktreeResult.worktreePath;
    launchState.branchName = worktreeResult.branchName;
    launchState.issueTitle = typeof issueJson.title === "string" ? issueJson.title : null;
    launchState.issueState = typeof issueJson.state === "string" ? issueJson.state.toUpperCase() : null;
    launchState.issueUrl = typeof issueJson.url === "string" ? issueJson.url : null;

    await initializeGitStateImpl(launchState);
    if (!launchState.currentHeadSha || !launchState.worktreePath) {
        await persistLaunchLifecycle(launchState, persistChainLedgerImpl, {
            status: "blocked",
            branchName: launchState.branchName || worktreeResult.branchName,
            worktreePath: launchState.worktreePath || worktreeResult.worktreePath,
            reasonCode: "git_state_init_failed",
            reasonMessage: `Could not initialize git state for worktree ${worktreeResult.worktreePath}.`,
            timestamps: {
                launchPreparedAt: new Date().toISOString(),
            },
        });
        return {
            issueNumber: normalizedIssueNumber,
            issueTitle: issueJson.title ?? null,
            ok: false,
            error: `Could not initialize git state for worktree ${worktreeResult.worktreePath}.`,
            branchName: launchState.branchName || worktreeResult.branchName,
            worktreePath: launchState.worktreePath || worktreeResult.worktreePath,
            resumed: Boolean(resumableEntry),
        };
    }

    const metadata = resumableEntry ? { issue: String(normalizedIssueNumber) } : buildFreshLaunchMetadata(normalizedIssueNumber, issueJson);
    metadata.pr_base = resumableEntry?.prBaseBranch || prBaseBranch;
    const normalizedMaxCommitsOverride = parseCommitBudget(maxCommitsOverride);
    if (normalizedMaxCommitsOverride != null) {
        metadata.max = String(normalizedMaxCommitsOverride);
    }
    const hydratedMetadata = await hydrateMetadataFromLedgerImpl(launchState, metadata);
    armChainStateImpl(launchState, hydratedMetadata);

    launchState.worktreePath = launchState.worktreePath || worktreeResult.worktreePath;
    launchState.branchName = launchState.branchName || worktreeResult.branchName;
    launchState.issueTitle = typeof issueJson.title === "string" ? issueJson.title : null;
    launchState.issueState = typeof issueJson.state === "string" ? issueJson.state.toUpperCase() : null;
    launchState.issueUrl = typeof issueJson.url === "string" ? issueJson.url : null;

    if (launchState.startupHandoffPath) {
        launchState.handoffFilePath = launchState.startupHandoffPath;
        launchState.handoffHeadSha = launchState.startupHandoffHeadSha;
    }

    if (resumableEntry?.handoffPath && !launchState.startupHandoffPath) {
        await persistLaunchLifecycle(launchState, persistChainLedgerImpl, {
            status: "blocked",
            branchName: worktreeResult.branchName,
            worktreePath: worktreeResult.worktreePath,
            reasonCode: "missing_handoff",
            reasonMessage: `Could not resume issue #${normalizedIssueNumber} because the authoritative handoff is missing.`,
            timestamps: {
                launchPreparedAt: new Date().toISOString(),
            },
        });
        return {
            issueNumber: normalizedIssueNumber,
            issueTitle: issueJson.title ?? null,
            ok: false,
            error: `Could not resume issue #${normalizedIssueNumber} because the authoritative handoff is missing.`,
            branchName: worktreeResult.branchName,
            worktreePath: worktreeResult.worktreePath,
            resumed: true,
        };
    }

    await persistLaunchLifecycle(launchState, persistChainLedgerImpl, {
        status: "launch",
        branchName: worktreeResult.branchName,
        worktreePath: worktreeResult.worktreePath,
        prBaseBranch: launchState.prBaseBranch,
        issueTitle: launchState.issueTitle,
        issueState: launchState.issueState,
        issueUrl: launchState.issueUrl,
        reasonCode: "launch_prepared",
        reasonMessage: `Prepared a ${launchState.stage} session launch with ${getStageAgentImpl(launchState)}.`,
        timestamps: {
            launchPreparedAt: new Date().toISOString(),
        },
    });

    launchState.spawnPrepared = true;
    launchState.spawnAgent = getStageAgentImpl(launchState);
    launchState.spawnPrompt = buildLaunchPrompt(launchState, {
        buildChainStartPromptImpl,
        buildSpawnPromptImpl,
    });

    // Propagate relaunch controls so spawn.mjs can vary its wt.exe invocation.
    if (relaunchMode && relaunchMode !== "default") {
        launchState.relaunchMode = relaunchMode;
    }
    if (forceRelaunch) {
        launchState.forceRelaunch = true;
    }

    writeDebugLogImpl("chain-launch-prepared", {
        issueNumber: normalizedIssueNumber,
        branchName: launchState.branchName,
        worktreePath: launchState.worktreePath,
        stage: launchState.stage,
        spawnAgent: launchState.spawnAgent,
        runtimeArtifacts: runtimePreparation.artifacts,
        runtimeWarnings: runtimePreparation.warnings,
        ...(relaunchMode && relaunchMode !== "default" && { relaunchMode }),
        ...(forceRelaunch && { forceRelaunch }),
    });

    const launchResult = await launchNextSessionImpl(launchState);
    const launchMethodNote = launchResult.launchMethod ? ` via ${launchResult.launchMethod}` : "";
    const forceNote = forceRelaunch ? " (force_relaunch)" : "";
    const modeNote = relaunchMode && relaunchMode !== "default" ? ` [relaunch_mode=${relaunchMode}]` : "";
    await persistLaunchLifecycle(launchState, persistChainLedgerImpl, {
        status: launchResult.ok ? "launch" : "blocked",
        branchName: launchState.branchName,
        worktreePath: launchState.worktreePath,
        reasonCode: launchResult.ok ? "launch_started" : "launch_failed",
        reasonMessage: launchResult.ok
            ? `Launched a ${launchState.stage} session with ${launchState.spawnAgent}${launchMethodNote}${forceNote}${modeNote}.`
            : launchResult.error || "CHAIN could not launch the next session automatically.",
        launchMethod: launchResult.launchMethod ?? null,
        timestamps: {
            launchStartedAt: new Date().toISOString(),
        },
    });
    return {
        issueNumber: normalizedIssueNumber,
        issueTitle: launchState.issueTitle,
        issueUrl: launchState.issueUrl,
        ok: launchResult.ok,
        error: launchResult.error ?? null,
        stage: launchState.stage,
        agent: launchState.spawnAgent,
        branchName: launchState.branchName,
        worktreePath: launchState.worktreePath,
        prBaseBranch: launchState.prBaseBranch,
        resumed: Boolean(resumableEntry),
        worktreeCreated: worktreeResult.created,
        launchMethod: launchResult.launchMethod ?? null,
        promptKind: launchState.handoffFilePath ? "resume" : "fresh",
        ...(forceRelaunch && { forceRelaunch: true }),
        ...(relaunchMode && relaunchMode !== "default" && { relaunchMode }),
    };
}

export async function launchIssueChains(controlState, issueNumbers, options = {}) {
    const normalizedIssueNumbers = parseIssueNumbers(issueNumbers);
    const results = [];

    for (const issueNumber of normalizedIssueNumbers) {
        results.push(await launchIssueChain(controlState, issueNumber, options));
    }

    return results;
}

export function formatChainLaunchToolResult(results) {
    const summary = buildLaunchSummary(results);
    const resultType = results.every((result) => result.ok) ? "success" : "failure";

    return {
        resultType,
        textResultForLlm: `${summary}\n\n${JSON.stringify({ launches: results }, null, 2)}`,
    };
}

import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { CHAIN_LEDGER_FILE, HANDOFF_DIRECTORY } from "./constants.mjs";
import { findNewestHandoffSince, listGitWorktrees } from "./git.mjs";
import { writeDebugLog } from "./logger.mjs";
import { normalizeIssueNumber, normalizeStage, parseBooleanFlag, parseCommitBudget, parsePositiveInteger } from "./parser.mjs";
import { summarizeState } from "./state.mjs";
import { effectiveMaxCommits, resolveMetadataPath, toPromptPath } from "./utils.mjs";

export const CHAIN_LIFECYCLE_STATUSES = new Set(["launch", "active", "waiting", "blocked", "stopped", "release_pending", "complete"]);

const LEGACY_CHAIN_STATUS_MAP = new Map([
    ["in_progress", "active"],
    ["needs_review_verdict", "blocked"],
]);

export const DIRECTLY_RESUMABLE_CHAIN_STATUSES = new Set(["launch", "active", "waiting", "blocked", "release_pending"]);

function normalizeTimestampRecord(timestamps) {
    if (!timestamps || typeof timestamps !== "object") {
        return {};
    }

    return Object.fromEntries(
        Object.entries(timestamps).filter(([, value]) => typeof value === "string" && value.trim()),
    );
}

function mergeLedgerTimestamps(previousTimestamps, overrideTimestamps) {
    return {
        ...normalizeTimestampRecord(previousTimestamps),
        ...normalizeTimestampRecord(overrideTimestamps),
    };
}

function hasOwnProperty(target, key) {
    return Object.prototype.hasOwnProperty.call(target, key);
}

function resolveOverride(overrides, key, fallbackValue) {
    return hasOwnProperty(overrides, key) ? overrides[key] : fallbackValue;
}

export function normalizeLedgerLifecycleStatus(status) {
    const normalizedStatus = String(status || "").trim().toLowerCase();
    if (CHAIN_LIFECYCLE_STATUSES.has(normalizedStatus)) {
        return normalizedStatus;
    }

    return LEGACY_CHAIN_STATUS_MAP.get(normalizedStatus) ?? (normalizedStatus || null);
}

export function normalizeLedgerEntry(entry) {
    if (!entry || typeof entry !== "object") {
        return null;
    }

    const normalizedStatus = normalizeLedgerLifecycleStatus(entry.status) ?? "blocked";
    const reasonCode =
        entry.reasonCode ??
        (String(entry.status || "").trim().toLowerCase() === "needs_review_verdict" ? "missing_review_verdict" : null);
    const reasonMessage = entry.reasonMessage ?? entry.stopReason ?? null;

    return {
        ...entry,
        status: normalizedStatus,
        reasonCode,
        reasonMessage,
        stopReason: entry.stopReason ?? reasonMessage,
        timestamps: normalizeTimestampRecord(entry.timestamps),
    };
}

function resolveLedgerRoot(target) {
    if (!target) {
        return null;
    }

    if (typeof target === "string") {
        return target;
    }

    return target.sharedRepoRoot || target.worktreePath || target.cwd || null;
}

export function getChainLedgerPath(target) {
    const ledgerRoot = resolveLedgerRoot(target);
    if (!ledgerRoot) {
        return null;
    }

    return path.join(ledgerRoot, HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE);
}

export async function readChainLedger(target) {
    const ledgerPath = getChainLedgerPath(target);
    if (!ledgerPath) {
        return null;
    }

    try {
        const raw = await readFile(ledgerPath, "utf8");
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") {
            return null;
        }

        if (!parsed.issues || typeof parsed.issues !== "object") {
            parsed.issues = {};
        }

        return parsed;
    } catch (error) {
        if (error?.code === "ENOENT") {
            return {
                version: 1,
                issues: {},
            };
        }

        writeDebugLog("ledger-read-error", {
            ledgerPath,
            error: error.message,
        });
        return null;
    }
}

export function writeChainLedger(target, ledger) {
    const ledgerPath = getChainLedgerPath(target);
    if (!ledgerPath) {
        return;
    }

    const tmpPath = `${ledgerPath}.${process.pid}.${Date.now()}.tmp`;
    try {
        mkdirSync(path.dirname(ledgerPath), { recursive: true });
        writeFileSync(tmpPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
        rmSync(ledgerPath, { force: true });
        renameSync(tmpPath, ledgerPath);
    } catch (error) {
        writeDebugLog("ledger-write-error", {
            ledgerPath,
            error: error.message,
        });
        rmSync(tmpPath, { force: true });
    }
}

export function buildLedgerEntry(state, overrides = {}, previousEntry = null) {
    const previous = normalizeLedgerEntry(previousEntry) ?? {};
    const updatedAt = new Date().toISOString();
    const persistedHandoffPath = resolveOverride(
        overrides,
        "handoffPath",
        state.handoffFilePath
            ? toPromptPath(state.cwd, state.handoffFilePath)
            : state.startupHandoffPath
              ? toPromptPath(state.cwd, state.startupHandoffPath)
              : previous.handoffPath ?? null,
    );
    const persistedHandoffHeadSha = resolveOverride(
        overrides,
        "handoffHeadSha",
        state.handoffHeadSha ?? state.startupHandoffHeadSha ?? previous.handoffHeadSha ?? null,
    );
    const reasonMessage = resolveOverride(
        overrides,
        "reasonMessage",
        resolveOverride(
            overrides,
            "stopReason",
            state.stopReason ?? previous.reasonMessage ?? previous.stopReason ?? null,
        ),
    );
    const stopReason = resolveOverride(
        overrides,
        "stopReason",
        state.stopReason ?? previous.stopReason ?? reasonMessage,
    );
    const status = normalizeLedgerLifecycleStatus(overrides.status ?? previous.status ?? "active") ?? "blocked";
    const timestamps = mergeLedgerTimestamps(previous.timestamps, overrides.timestamps);

    return {
        issueNumber: state.issueNumber,
        chainId: overrides.chainId ?? state.chainId,
        branchName: overrides.branchName ?? state.branchName,
        status,
        stage: overrides.stage ?? state.stage,
        chunkNumber: overrides.chunkNumber ?? state.chunkNumber,
        reviewRound: overrides.reviewRound ?? state.reviewRound,
        currentDepth: overrides.currentDepth ?? state.currentDepth,
        maxCommits: overrides.maxCommits ?? effectiveMaxCommits(state),
        implementAgent: overrides.implementAgent ?? state.implementAgent,
        reviewAgent: overrides.reviewAgent ?? state.reviewAgent,
        releaseAgent: overrides.releaseAgent ?? state.releaseAgent,
        prBaseBranch: overrides.prBaseBranch ?? state.prBaseBranch,
        handoffPath: persistedHandoffPath,
        handoffHeadSha: persistedHandoffHeadSha,
        lastVerdict: overrides.lastVerdict ?? state.transition?.verdict ?? null,
        issueState: overrides.issueState ?? state.issueState,
        issueTitle: overrides.issueTitle ?? state.issueTitle,
        issueUrl: overrides.issueUrl ?? state.issueUrl,
        worktreePath: overrides.worktreePath ?? state.worktreePath ?? state.cwd ?? null,
        pendingAgent: resolveOverride(
            overrides,
            "pendingAgent",
            state.pendingLedgerState?.pendingAgent ?? state.spawnAgent ?? previous.pendingAgent ?? null,
        ),
        launchMethod: resolveOverride(overrides, "launchMethod", previous.launchMethod ?? null),
        reasonCode: resolveOverride(overrides, "reasonCode", previous.reasonCode ?? null),
        reasonMessage,
        stopReason,
        pullRequest: resolveOverride(overrides, "pullRequest", previous.pullRequest ?? null),
        timestamps,
        updatedAt,
    };
}

export async function persistChainLedger(state, overrides = {}) {
    if (!getChainLedgerPath(state) || !state.issueNumber) {
        return;
    }

    const ledger = (await readChainLedger(state)) ?? {
        version: 1,
        issues: {},
    };
    ledger.version = 1;
    ledger.issues = ledger.issues && typeof ledger.issues === "object" ? ledger.issues : {};
    const issueKey = String(state.issueNumber);
    const entry = buildLedgerEntry(state, overrides, ledger.issues[issueKey]);
    ledger.issues[issueKey] = entry;
    writeChainLedger(state, ledger);
    writeDebugLog("ledger-persisted", {
        ...summarizeState(state),
        ledger: ledger.issues[issueKey],
    });
}

export function buildHydratedMetadataFromLedgerEntry(entry) {
    const metadata = {};
    if (!entry || typeof entry !== "object") {
        return metadata;
    }

    if (entry.issueNumber) {
        metadata.issue = String(entry.issueNumber);
    }
    if (entry.chainId) {
        metadata.chain = String(entry.chainId);
    }
    if (entry.stage) {
        metadata.stage = String(entry.stage);
    }
    if (entry.chunkNumber != null) {
        metadata.chunk = String(entry.chunkNumber);
    }
    if (entry.reviewRound != null) {
        metadata.review_round = String(entry.reviewRound);
    }
    if (entry.currentDepth != null) {
        metadata.depth = String(entry.currentDepth);
    }
    if (entry.maxCommits != null) {
        metadata.max = String(entry.maxCommits);
    }
    if (entry.implementAgent) {
        metadata.implement_agent = String(entry.implementAgent);
    }
    if (entry.reviewAgent) {
        metadata.review_agent = String(entry.reviewAgent);
    }
    if (entry.releaseAgent) {
        metadata.release_agent = String(entry.releaseAgent);
    }
    if (entry.prBaseBranch) {
        metadata.pr_base = String(entry.prBaseBranch);
    }
    if (entry.handoffPath) {
        metadata.handoff = String(entry.handoffPath);
    }
    if (entry.handoffHeadSha) {
        metadata.handoff_head = String(entry.handoffHeadSha);
    }
    if (entry.worktreePath) {
        metadata.worktree_path = String(entry.worktreePath);
    }

    return metadata;
}

export function deriveResumableLedgerEntry(entry) {
    const normalizedEntry = normalizeLedgerEntry(entry);
    if (!normalizedEntry) {
        return null;
    }

    const status = normalizedEntry.status;
    if (DIRECTLY_RESUMABLE_CHAIN_STATUSES.has(status)) {
        return {
            ...normalizedEntry,
        };
    }

    if (status !== "stopped") {
        return null;
    }

    if (String(normalizedEntry.stage || "") !== "review" || !normalizedEntry.handoffPath) {
        return null;
    }

    const chunkNumber = parseCommitBudget(normalizedEntry.chunkNumber);
    if (chunkNumber == null) {
        return null;
    }

    const reviewRound = parsePositiveInteger(normalizedEntry.reviewRound) ?? 0;
    const lastVerdict = String(normalizedEntry.lastVerdict || "").trim().toLowerCase();

    if (lastVerdict === "approved") {
        return {
            ...normalizedEntry,
            status: "waiting",
            stage: "implement",
            chunkNumber: chunkNumber + 1,
            reviewRound: 0,
            stopReason: null,
        };
    }

    if (lastVerdict === "changes_requested") {
        return {
            ...normalizedEntry,
            status: "waiting",
            stage: "implement",
            chunkNumber,
            reviewRound: reviewRound + 1,
            stopReason: null,
        };
    }

    return null;
}

function normalizeRecoveredField(value) {
    const normalized = String(value ?? "").trim();
    if (!normalized || /^none$/i.test(normalized) || /^null$/i.test(normalized)) {
        return null;
    }

    return normalized;
}

function parseStructuredHandoffField(handoffText, label) {
    const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`^-\\s+\\*\\*${escapedLabel}:\\*\\*\\s+(?<value>.+)$`, "im").exec(handoffText);
    if (!match?.groups?.value) {
        return null;
    }

    const rawValue = match.groups.value.trim();
    const backtickMatch = /^`(?<value>[\s\S]+)`$/.exec(rawValue);
    return normalizeRecoveredField(backtickMatch?.groups?.value ?? rawValue);
}

export function parseHandoffChainContext(handoffText) {
    const branchName = parseStructuredHandoffField(handoffText, "Branch");
    const rawChainMetadata = parseStructuredHandoffField(handoffText, "Chain metadata");
    const chainMetadata = {};

    if (rawChainMetadata) {
        for (const token of rawChainMetadata.split(/\s*;\s*/)) {
            const separatorIndex = token.indexOf("=");
            if (separatorIndex <= 0) {
                continue;
            }

            const key = token.slice(0, separatorIndex).trim().toLowerCase().replace(/-/g, "_");
            const value = normalizeRecoveredField(token.slice(separatorIndex + 1));
            if (key && value != null) {
                chainMetadata[key] = value;
            }
        }
    }

    return {
        branchName,
        chainMetadata,
        implementedCommit: parseStructuredHandoffField(handoffText, "Implemented commit"),
        reviewedCommit: parseStructuredHandoffField(handoffText, "Reviewed commit"),
        inputHandoff: parseStructuredHandoffField(handoffText, "Input handoff"),
    };
}

export function buildRecoveredLedgerEntryFromHandoff(issueNumber, worktreePath, handoffPath, handoffText, options = {}) {
    const parsedContext = parseHandoffChainContext(handoffText);
    const metadata = parsedContext.chainMetadata;
    const handoffStage = normalizeStage(metadata.stage);
    const chunkNumber = parseCommitBudget(metadata.chunk);
    const reviewRound = parsePositiveInteger(metadata.review_round) ?? 0;
    const currentDepth = parsePositiveInteger(metadata.depth);
    const maxCommits =
        parseCommitBudget(metadata.commit_budget) ?? parseCommitBudget(metadata.max_commits) ?? parseCommitBudget(metadata.max);
    const lastVerdict = normalizeRecoveredField(metadata.verdict)?.toLowerCase() ?? null;

    if (!handoffStage || chunkNumber == null || currentDepth == null) {
        return {
            entry: null,
            error: `Could not recover issue #${issueNumber} because ${path.basename(handoffPath)} is missing structured chain metadata for stage, chunk, or depth.`,
        };
    }

    let stage = null;
    let status = "waiting";
    let recoveredChunkNumber = chunkNumber;
    let recoveredReviewRound = reviewRound;
    let recoveredDepth = currentDepth;

    if (handoffStage === "implement") {
        stage = "review";
        recoveredDepth = currentDepth + 1;
    } else if (handoffStage === "review") {
        if (lastVerdict === "approved") {
            stage = "implement";
            recoveredChunkNumber = chunkNumber + 1;
            recoveredReviewRound = 0;
        } else if (lastVerdict === "changes_requested") {
            stage = "implement";
            recoveredReviewRound = reviewRound + 1;
        } else if (lastVerdict === "done") {
            stage = "release";
            status = "release_pending";
        } else {
            return {
                entry: null,
                error: `Could not recover issue #${issueNumber} because ${path.basename(handoffPath)} is a review handoff without a resumable verdict.`,
            };
        }
    }

    if (!stage) {
        return {
            entry: null,
            error: `Could not recover issue #${issueNumber} because ${path.basename(handoffPath)} uses unsupported chain stage '${handoffStage}'.`,
        };
    }

    return {
        entry: {
            issueNumber: String(issueNumber),
            chainId: normalizeRecoveredField(metadata.chain),
            branchName: parsedContext.branchName || options.branchName || null,
            status,
            stage,
            chunkNumber: recoveredChunkNumber,
            reviewRound: recoveredReviewRound,
            currentDepth: recoveredDepth,
            maxCommits,
            implementAgent: normalizeRecoveredField(metadata.implement_agent) || options.implementAgent || null,
            reviewAgent: normalizeRecoveredField(metadata.review_agent) || options.reviewAgent || null,
            releaseAgent: normalizeRecoveredField(metadata.release_agent) || options.releaseAgent || null,
            prBaseBranch: normalizeRecoveredField(metadata.pr_base) || options.prBaseBranch || null,
            handoffPath: toPromptPath(worktreePath, handoffPath),
            handoffHeadSha: parsedContext.implementedCommit || parsedContext.reviewedCommit || options.handoffHeadSha || null,
            lastVerdict,
            worktreePath,
            stopReason: null,
        },
        error: null,
    };
}

function matchesIssueWorktreeCandidate(candidate, issueNumber) {
    const normalizedIssueNumber = normalizeIssueNumber(issueNumber);
    if (!normalizedIssueNumber || !candidate?.worktreePath) {
        return false;
    }

    const branchName = String(candidate.branchName || "").trim();
    const worktreeBaseName = path.basename(candidate.worktreePath).toLowerCase();
    return (
        branchName === `issue/${normalizedIssueNumber}` ||
        branchName.startsWith(`issue/${normalizedIssueNumber}-`) ||
        worktreeBaseName === `issue-${normalizedIssueNumber}` ||
        worktreeBaseName.startsWith(`issue-${normalizedIssueNumber}-`)
    );
}

export async function recoverChainLedgerEntryFromWorktree(state, issueNumber, options = {}) {
    const {
        existingEntry = null,
        listGitWorktreesImpl = listGitWorktrees,
        findNewestHandoffSinceImpl = findNewestHandoffSince,
        readFileImpl = readFile,
    } = options;

    const normalizedIssueNumber = normalizeIssueNumber(issueNumber);
    const sharedRepoRoot = state.sharedRepoRoot || state.worktreePath || state.cwd;
    if (!normalizedIssueNumber || !sharedRepoRoot) {
        return { entry: null, error: null };
    }

    const candidateMap = new Map();
    if (existingEntry?.worktreePath) {
        candidateMap.set(path.normalize(existingEntry.worktreePath), {
            worktreePath: path.normalize(existingEntry.worktreePath),
            branchName: existingEntry.branchName ?? null,
            headSha: existingEntry.handoffHeadSha ?? null,
        });
    }

    for (const candidate of await listGitWorktreesImpl(sharedRepoRoot)) {
        if (!matchesIssueWorktreeCandidate(candidate, normalizedIssueNumber)) {
            continue;
        }

        candidateMap.set(path.normalize(candidate.worktreePath), {
            worktreePath: path.normalize(candidate.worktreePath),
            branchName: candidate.branchName ?? null,
            headSha: candidate.headSha ?? null,
        });
    }

    const candidates = [...candidateMap.values()];
    if (candidates.length === 0) {
        return { entry: null, error: null };
    }

    if (candidates.length > 1) {
        return {
            entry: null,
            error: `Could not recover issue #${normalizedIssueNumber} because multiple candidate issue worktrees were found: ${candidates.map((candidate) => candidate.worktreePath).join(", ")}.`,
        };
    }

    const candidate = candidates[0];
    const newestHandoff = await findNewestHandoffSinceImpl({ cwd: candidate.worktreePath }, 0);
    if (!newestHandoff?.path) {
        return {
            entry: null,
            error: `Could not recover issue #${normalizedIssueNumber} because no authoritative handoff was found in ${candidate.worktreePath}.`,
        };
    }

    const handoffText = await readFileImpl(newestHandoff.path, "utf8");
    const recovered = buildRecoveredLedgerEntryFromHandoff(
        normalizedIssueNumber,
        candidate.worktreePath,
        newestHandoff.path,
        handoffText,
        {
            branchName: candidate.branchName,
            handoffHeadSha: candidate.headSha,
            implementAgent: existingEntry?.implementAgent,
            reviewAgent: existingEntry?.reviewAgent,
            releaseAgent: existingEntry?.releaseAgent,
            prBaseBranch: existingEntry?.prBaseBranch,
        },
    );

    if (recovered.error) {
        return recovered;
    }

    writeDebugLog("ledger-recovered-from-worktree-handoff", {
        cwd: state.cwd,
        issueNumber: normalizedIssueNumber,
        worktreePath: candidate.worktreePath,
        handoffPath: newestHandoff.path,
        recoveredEntry: recovered.entry,
    });
    return recovered;
}

export async function hydrateMetadataFromLedger(state, metadata) {
    if (!state.cwd) {
        return metadata;
    }

    const issueNumber = normalizeIssueNumber(metadata.issue || metadata.issue_number);
    if (!issueNumber) {
        return metadata;
    }

    if (parseBooleanFlag(metadata.reset) || parseBooleanFlag(metadata.fresh) || parseBooleanFlag(metadata.restart)) {
        writeDebugLog("ledger-hydration-skipped-reset", {
            cwd: state.cwd,
            issueNumber,
        });
        return metadata;
    }

    const ledger = await readChainLedger(state);
    const entry = normalizeLedgerEntry(ledger?.issues?.[String(issueNumber)]);
    let resumableEntry = entry ? deriveResumableLedgerEntry(entry) : null;
    if (!resumableEntry && entry) {
        writeDebugLog("ledger-hydration-skipped-status", {
            cwd: state.cwd,
            issueNumber,
            status: entry.status ?? null,
        });
    }

    if (resumableEntry && state.branchName && resumableEntry.branchName && state.branchName !== resumableEntry.branchName) {
        writeDebugLog("ledger-hydration-skipped-branch", {
            cwd: state.cwd,
            issueNumber,
            currentBranch: state.branchName,
            ledgerBranch: resumableEntry.branchName,
        });
        resumableEntry = null;
    }

    async function validateHydratedEntry(candidateEntry) {
        if (!candidateEntry) {
            return null;
        }

        const candidateMetadata = buildHydratedMetadataFromLedgerEntry(candidateEntry);
        const candidateWorktreePath = resolveMetadataPath(
            state.sharedRepoRoot || state.worktreePath || state.cwd,
            candidateMetadata.worktree_path,
        );
        if (candidateWorktreePath) {
            candidateMetadata.worktree_path = candidateWorktreePath;
        }

        const candidateHandoffPath = resolveMetadataPath(
            candidateWorktreePath || state.worktreePath || state.cwd,
            candidateMetadata.handoff,
        );
        if (!candidateHandoffPath) {
            return null;
        }

        try {
            await stat(candidateHandoffPath);
        } catch (error) {
            if (error?.code === "ENOENT") {
                writeDebugLog("ledger-hydration-skipped-missing-handoff", {
                    cwd: state.cwd,
                    issueNumber,
                    handoffPath: candidateHandoffPath,
                });
                return null;
            }
            throw error;
        }

        return candidateMetadata;
    }

    let hydratedMetadata = await validateHydratedEntry(resumableEntry);
    if (!hydratedMetadata) {
        const recovery = await recoverChainLedgerEntryFromWorktree(state, issueNumber, {
            existingEntry: entry,
        });
        if (recovery.error) {
            writeDebugLog("ledger-hydration-recovery-failed", {
                cwd: state.cwd,
                issueNumber,
                error: recovery.error,
            });
        }
        hydratedMetadata = await validateHydratedEntry(recovery.entry);
        if (!hydratedMetadata) {
            return metadata;
        }
    }

    writeDebugLog("ledger-hydration-applied", {
        cwd: state.cwd,
        issueNumber,
        ledgerStatus: entry.status ?? null,
        resumedStatus: hydratedMetadata.stage ?? null,
        hydratedMetadata,
        explicitMetadata: metadata,
    });
    return {
        ...hydratedMetadata,
        ...metadata,
    };
}

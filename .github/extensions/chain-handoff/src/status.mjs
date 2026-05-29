import { stat } from "node:fs/promises";

import { findOpenPullRequestByBranch } from "./github.mjs";
import { normalizeLedgerEntry, readChainLedger } from "./ledger.mjs";
import { normalizeIssueNumber } from "./parser.mjs";
import { resolveMetadataPath } from "./utils.mjs";

const ATTENTION_REQUIRED_STATUSES = new Set(["blocked", "stopped", "release_pending"]);

function parseIssueNumbers(input) {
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

function pathExists(targetPath, statImpl = stat) {
    return statImpl(targetPath)
        .then(() => true)
        .catch((error) => {
            if (error?.code === "ENOENT") {
                return false;
            }
            throw error;
        });
}

function shouldCheckPullRequest(entry) {
    if (!entry?.branchName) {
        return false;
    }

    return entry.stage === "release" || entry.status === "release_pending" || entry.status === "complete" || entry.status === "stopped";
}

function defaultReasonMessage(status) {
    if (status === "launch") {
        return "CHAIN has prepared the next session launch.";
    }

    if (status === "active") {
        return "A CHAIN session is currently active.";
    }

    if (status === "waiting") {
        return "CHAIN is waiting on the next expected handoff or session launch.";
    }

    if (status === "release_pending") {
        return "Release work finished locally, but CHAIN has not verified an open PR yet.";
    }

    if (status === "stopped") {
        return "CHAIN stopped and needs an operator decision before more work continues.";
    }

    if (status === "complete") {
        return "CHAIN verified an open PR for this issue branch.";
    }

    return "CHAIN needs operator attention.";
}

function buildMissingLedgerStatus(issueNumber) {
    return {
        issueNumber,
        issueTitle: null,
        issueState: null,
        issueUrl: null,
        found: false,
        chainId: null,
        lifecycleStatus: "blocked",
        ledgerStatus: null,
        stage: null,
        chunkNumber: null,
        reviewRound: null,
        currentDepth: null,
        maxCommits: null,
        branchName: null,
        worktree: {
            path: null,
            exists: null,
        },
        handoff: {
            path: null,
            absolutePath: null,
            exists: null,
            headSha: null,
        },
        pullRequest: {
            checked: false,
            pullRequest: null,
        },
        pendingAgent: null,
        launchMethod: null,
        reasonCode: "missing_ledger_entry",
        reasonMessage: `No shared CHAIN ledger entry was found for issue #${issueNumber}.`,
        updatedAt: null,
        timestamps: {},
        needsAttention: true,
    };
}

function buildStatusSummaryLine(status) {
    if (!status.found) {
        return `- #${status.issueNumber}: no shared CHAIN ledger entry was found.`;
    }

    return `- #${status.issueNumber}${status.issueTitle ? ` ${status.issueTitle}` : ""}: ${status.lifecycleStatus} / ${status.stage || "unknown stage"}${status.branchName ? ` on ${status.branchName}` : ""}`;
}

function buildStatusDetailLines(status) {
    const detailLines = [];
    if (status.reasonMessage) {
        detailLines.push(`  reason: ${status.reasonCode || "unknown"} - ${status.reasonMessage}`);
    }
    if (status.worktree.path) {
        detailLines.push(`  worktree: ${status.worktree.exists ? "present" : "missing"} - ${status.worktree.path}`);
    }
    if (status.handoff.path) {
        detailLines.push(`  handoff: ${status.handoff.exists ? "present" : "missing"} - ${status.handoff.path}`);
    }
    if (status.pullRequest.checked) {
        if (status.pullRequest.pullRequest) {
            detailLines.push(
                `  pr: open #${status.pullRequest.pullRequest.number} - ${status.pullRequest.pullRequest.url}`,
            );
        } else {
            detailLines.push("  pr: no open pull request found");
        }
    }
    if (status.updatedAt) {
        detailLines.push(`  updated: ${status.updatedAt}`);
    }
    return detailLines;
}

export function parseChainStatusArgs(input) {
    if (input && typeof input === "object" && !Array.isArray(input)) {
        return {
            issueNumbers: parseIssueNumbers(input.issues),
            showAll: Boolean(input.all),
            json: Boolean(input.json),
        };
    }

    const tokens = Array.isArray(input)
        ? input.flatMap((value) => String(value ?? "").split(/\s+/).filter(Boolean))
        : String(input ?? "")
              .split(/\s+/)
              .filter(Boolean);

    const issueTokens = [];
    let showAll = false;
    let json = false;

    for (const token of tokens) {
        if (/^issues?$/i.test(token)) {
            continue;
        }

        if (/^--all$/i.test(token)) {
            showAll = true;
            continue;
        }

        if (/^--json$/i.test(token)) {
            json = true;
            continue;
        }

        issueTokens.push(token);
    }

    return {
        issueNumbers: parseIssueNumbers(issueTokens),
        showAll,
        json,
    };
}

export async function collectChainStatuses(controlState, input, options = {}) {
    const {
        readChainLedgerImpl = readChainLedger,
        statImpl = stat,
        findOpenPullRequestByBranchImpl = findOpenPullRequestByBranch,
    } = options;

    const args = parseChainStatusArgs(input);
    const ledger = (await readChainLedgerImpl(controlState)) ?? { version: 1, issues: {} };
    const ledgerIssues = ledger.issues && typeof ledger.issues === "object" ? ledger.issues : {};
    const availableIssueNumbers = Object.keys(ledgerIssues).sort((left, right) => Number(left) - Number(right));
    const selectedIssueNumbers =
        args.issueNumbers.length > 0 ? args.issueNumbers.map((issueNumber) => normalizeIssueNumber(issueNumber)).filter(Boolean) : availableIssueNumbers;

    const sharedRepoRoot = controlState.sharedRepoRoot || controlState.worktreePath || controlState.cwd;
    const statuses = [];

    for (const issueNumber of selectedIssueNumbers) {
        const normalizedEntry = normalizeLedgerEntry(ledgerIssues[String(issueNumber)]);
        if (!normalizedEntry) {
            statuses.push(buildMissingLedgerStatus(issueNumber));
            continue;
        }

        const worktreePath = normalizedEntry.worktreePath ? resolveMetadataPath(sharedRepoRoot, normalizedEntry.worktreePath) : null;
        const worktreeExists = worktreePath ? await pathExists(worktreePath, statImpl) : null;
        const handoffPath = normalizedEntry.handoffPath
            ? resolveMetadataPath(worktreePath || sharedRepoRoot || controlState.cwd, normalizedEntry.handoffPath)
            : null;
        const handoffExists = handoffPath ? await pathExists(handoffPath, statImpl) : null;

        const liveBlocker =
            normalizedEntry.status !== "complete" && worktreePath && worktreeExists === false
                ? {
                      reasonCode: "missing_worktree",
                      reasonMessage: `Recorded worktree path is missing: ${worktreePath}`,
                  }
                : normalizedEntry.status !== "complete" && normalizedEntry.handoffPath && handoffExists === false
                  ? {
                        reasonCode: "missing_handoff",
                        reasonMessage: `Recorded authoritative handoff is missing: ${normalizedEntry.handoffPath}`,
                    }
                  : null;

        let pullRequest = normalizedEntry.pullRequest ?? null;
        let pullRequestChecked = false;
        if (shouldCheckPullRequest(normalizedEntry)) {
            const pullRequestResult = await findOpenPullRequestByBranchImpl(
                controlState.cwd || sharedRepoRoot,
                normalizedEntry.branchName,
                1,
                options,
            );
            pullRequestChecked = true;
            if (pullRequestResult.ok) {
                pullRequest = pullRequestResult.pullRequest;
            }
        }

        const lifecycleStatus = liveBlocker ? "blocked" : normalizedEntry.status;
        const reasonCode = liveBlocker?.reasonCode ?? normalizedEntry.reasonCode ?? null;
        const reasonMessage = liveBlocker?.reasonMessage ?? normalizedEntry.reasonMessage ?? defaultReasonMessage(lifecycleStatus);
        const needsAttention =
            lifecycleStatus === "blocked" ||
            lifecycleStatus === "release_pending" ||
            (lifecycleStatus === "stopped" && !(pullRequestChecked && pullRequest));

        statuses.push({
            issueNumber: String(issueNumber),
            issueTitle: normalizedEntry.issueTitle ?? null,
            issueState: normalizedEntry.issueState ?? null,
            issueUrl: normalizedEntry.issueUrl ?? null,
            found: true,
            chainId: normalizedEntry.chainId ?? null,
            lifecycleStatus,
            ledgerStatus: normalizedEntry.status,
            stage: normalizedEntry.stage ?? null,
            chunkNumber: normalizedEntry.chunkNumber ?? null,
            reviewRound: normalizedEntry.reviewRound ?? null,
            currentDepth: normalizedEntry.currentDepth ?? null,
            maxCommits: normalizedEntry.maxCommits ?? null,
            branchName: normalizedEntry.branchName ?? null,
            worktree: {
                path: worktreePath,
                exists: worktreeExists,
            },
            handoff: {
                path: normalizedEntry.handoffPath ?? null,
                absolutePath: handoffPath,
                exists: handoffExists,
                headSha: normalizedEntry.handoffHeadSha ?? null,
            },
            pullRequest: {
                checked: pullRequestChecked,
                pullRequest,
            },
            pendingAgent: normalizedEntry.pendingAgent ?? null,
            launchMethod: normalizedEntry.launchMethod ?? null,
            reasonCode,
            reasonMessage,
            updatedAt: normalizedEntry.updatedAt ?? null,
            timestamps: normalizedEntry.timestamps ?? {},
            needsAttention,
        });
    }

    const filteredStatuses =
        args.showAll || args.issueNumbers.length > 0
            ? statuses
            : statuses.filter((status) => ATTENTION_REQUIRED_STATUSES.has(status.lifecycleStatus) && (!status.pullRequest.checked || !status.pullRequest.pullRequest));

    return {
        args,
        view: args.showAll ? "all" : args.issueNumbers.length > 0 ? "selected" : "attention",
        generatedAt: new Date().toISOString(),
        totalLedgerIssues: availableIssueNumbers.length,
        statuses: filteredStatuses,
    };
}

export function formatChainStatusSummary(payload) {
    const count = payload.statuses.length;
    if (count === 0) {
        return payload.view === "attention"
            ? "CHAIN status: no issue chains currently need attention."
            : "CHAIN status: no matching issue chains were found.";
    }

    const lines = [
        `CHAIN status (${payload.view} view, ${count} ${count === 1 ? "issue" : "issues"}):`,
    ];

    for (const status of payload.statuses) {
        lines.push(buildStatusSummaryLine(status));
        lines.push(...buildStatusDetailLines(status));
    }

    return lines.join("\n");
}

export function formatChainStatusToolResult(payload) {
    return {
        resultType: "success",
        textResultForLlm: `${formatChainStatusSummary(payload)}\n\n${JSON.stringify(payload, null, 2)}`,
    };
}
import { DEFAULT_AGENT } from "./constants.mjs";
import { refreshGitState, runCommand } from "./git.mjs";
import { logOnce } from "./logger.mjs";
import { extractIssueChainMetadata, normalizeAgentName, parseCommitBudget } from "./parser.mjs";
import { sleep } from "./utils.mjs";

export async function getIssueDetails(cwd, issueNumber, options = {}) {
    const { runCommandImpl = runCommand } = options;

    if (!cwd) {
        return {
            ok: false,
            issue: null,
            error: "missing cwd",
        };
    }

    const result = await runCommandImpl(
        "gh",
        ["issue", "view", String(issueNumber), "--json", "body,labels,number,state,title,url"],
        cwd,
    );
    if (!result.ok || !result.stdout) {
        return {
            ok: false,
            issue: null,
            error: result.stderr || result.error || `Could not read issue #${issueNumber}.`,
        };
    }

    try {
        return {
            ok: true,
            issue: JSON.parse(result.stdout),
        };
    } catch (error) {
        return {
            ok: false,
            issue: null,
            error: `Could not parse issue #${issueNumber}: ${error.message}`,
        };
    }
}

export async function findOpenPullRequestByBranch(cwd, branchName, attempts = 1, options = {}) {
    const {
        runCommandImpl = runCommand,
        sleepImpl = sleep,
    } = options;

    if (!cwd) {
        return {
            ok: false,
            pullRequest: null,
            error: "missing cwd",
        };
    }

    if (!branchName) {
        return {
            ok: false,
            pullRequest: null,
            error: "missing branch name",
        };
    }

    let lastError = null;
    for (let attemptIndex = 0; attemptIndex < attempts; attemptIndex += 1) {
        const result = await runCommandImpl(
            "gh",
            [
                "pr",
                "list",
                "--head",
                branchName,
                "--state",
                "open",
                "--limit",
                "1",
                "--json",
                "number,title,url,state,headRefName,baseRefName",
            ],
            cwd,
        );
        if (result.ok) {
            let pullRequests;
            try {
                pullRequests = result.stdout ? JSON.parse(result.stdout) : [];
            } catch (error) {
                return {
                    ok: false,
                    pullRequest: null,
                    error: `Could not parse gh pr list output: ${error.message}`,
                };
            }

            if (!Array.isArray(pullRequests)) {
                return {
                    ok: false,
                    pullRequest: null,
                    error: "gh pr list returned a non-array response.",
                };
            }

            return {
                ok: true,
                pullRequest: pullRequests[0] ?? null,
            };
        }

        lastError = result.stderr || result.error || "unknown error";
        if (attemptIndex < attempts - 1) {
            await sleepImpl(1500);
        }
    }

    return {
        ok: false,
        pullRequest: null,
        error: lastError,
    };
}

export async function findOpenPullRequestForBranch(state, attempts = 1, options = {}) {
    const {
        refreshGitStateImpl = refreshGitState,
        findOpenPullRequestByBranchImpl = findOpenPullRequestByBranch,
    } = options;

    if (!state.cwd) {
        return {
            ok: false,
            pullRequest: null,
            error: "missing cwd",
        };
    }

    await refreshGitStateImpl(state);
    if (!state.branchName) {
        return {
            ok: false,
            pullRequest: null,
            error: "missing branch name",
        };
    }

    return findOpenPullRequestByBranchImpl(state.cwd, state.branchName, attempts, options);
}

export async function ensureIssueMetadata(session, state, force = false, options = {}) {
    const {
        getIssueDetailsImpl,
        runCommandImpl = runCommand,
        logOnceImpl = logOnce,
        extractIssueChainMetadataImpl = extractIssueChainMetadata,
        parseCommitBudgetImpl = parseCommitBudget,
        normalizeAgentNameImpl = normalizeAgentName,
    } = options;

    const loadIssueDetails =
        getIssueDetailsImpl ??
        ((cwd, issueNumber) => getIssueDetails(cwd, issueNumber, { runCommandImpl }));

    if (!state.issueNumber || !state.cwd) {
        return;
    }

    if (!force && state.issueMetadataPromise) {
        await state.issueMetadataPromise;
        return;
    }

    if (!force && state.issueState) {
        return;
    }

    if (force && state.issueMetadataPromise) {
        await state.issueMetadataPromise;
    }

    const promise = (async () => {
        const result = await loadIssueDetails(state.cwd, state.issueNumber);

        if (!result.ok || !result.issue) {
            await logOnceImpl(
                session,
                state,
                `issue-metadata-error-${state.issueNumber}`,
                `CHAIN could not read issue #${state.issueNumber}: ${result.error || "unknown error"}`,
                { level: "warning" },
            );
            return;
        }

        const issueJson = result.issue;

        state.issueState = typeof issueJson.state === "string" ? issueJson.state.toUpperCase() : null;
        state.issueTitle = typeof issueJson.title === "string" ? issueJson.title : null;
        state.issueUrl = typeof issueJson.url === "string" ? issueJson.url : null;

        const derivedMetadata = extractIssueChainMetadataImpl(issueJson);
        if (state.maxCommitsSource !== "prompt") {
            const derivedMax = parseCommitBudgetImpl(derivedMetadata.max_commits || derivedMetadata.max);
            if (derivedMax != null) {
                state.maxCommits = derivedMax;
                state.maxCommitsSource = "issue";
            }
        }

        if (state.implementAgent === DEFAULT_AGENT) {
            const derivedAgent = normalizeAgentNameImpl(derivedMetadata.agent);
            if (derivedAgent) {
                state.implementAgent = derivedAgent;
            }
        }
    })();

    state.issueMetadataPromise = promise;
    try {
        await promise;
    } finally {
        if (state.issueMetadataPromise === promise) {
            state.issueMetadataPromise = null;
        }
    }
}

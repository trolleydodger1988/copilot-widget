import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_AGENT } from "../src/constants.mjs";
import { ensureIssueMetadata, findOpenPullRequestForBranch } from "../src/github.mjs";
import { createState } from "../src/state.mjs";

function createGithubState(overrides = {}) {
    return Object.assign(createState("session-1", "C:\\repo"), {
        issueNumber: "84",
        branchName: "feature/chain",
        ...overrides,
    });
}

test("findOpenPullRequestForBranch reports a missing branch name after refresh", async () => {
    const state = createGithubState({ branchName: null });

    const result = await findOpenPullRequestForBranch(state, 1, {
        refreshGitStateImpl: async () => {},
        runCommandImpl: async () => {
            throw new Error("runCommand should not be called without a branch name");
        },
    });

    assert.deepEqual(result, {
        ok: false,
        pullRequest: null,
        error: "missing branch name",
    });
});

test("findOpenPullRequestForBranch retries failed gh lookups and returns the first open PR", async () => {
    const state = createGithubState({ branchName: null });
    let attempts = 0;
    const sleepCalls = [];

    const result = await findOpenPullRequestForBranch(state, 2, {
        refreshGitStateImpl: async (currentState) => {
            currentState.branchName = "feature/chain";
        },
        runCommandImpl: async () => {
            attempts += 1;
            if (attempts === 1) {
                return { ok: false, stderr: "temporary gh failure" };
            }

            return {
                ok: true,
                stdout: JSON.stringify([
                    {
                        number: 84,
                        title: "CHAIN release PR",
                        url: "https://example.test/pr/84",
                        state: "OPEN",
                        headRefName: "feature/chain",
                        baseRefName: "main",
                    },
                ]),
            };
        },
        sleepImpl: async (ms) => {
            sleepCalls.push(ms);
        },
    });

    assert.equal(attempts, 2);
    assert.deepEqual(sleepCalls, [1500]);
    assert.deepEqual(result, {
        ok: true,
        pullRequest: {
            number: 84,
            title: "CHAIN release PR",
            url: "https://example.test/pr/84",
            state: "OPEN",
            headRefName: "feature/chain",
            baseRefName: "main",
        },
    });
});

test("findOpenPullRequestForBranch surfaces invalid gh JSON", async () => {
    const state = createGithubState();

    const result = await findOpenPullRequestForBranch(state, 1, {
        refreshGitStateImpl: async () => {},
        runCommandImpl: async () => ({
            ok: true,
            stdout: "{not valid json}",
        }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.pullRequest, null);
    assert.match(result.error, /^Could not parse gh pr list output:/);
});

test("ensureIssueMetadata populates issue fields and derived defaults from gh issue data", async () => {
    const state = createGithubState();
    const logCalls = [];

    await ensureIssueMetadata({ id: "session" }, state, false, {
        runCommandImpl: async () => ({
            ok: true,
            stdout: JSON.stringify({
                state: "open",
                title: "Refactor chain handoff",
                url: "https://example.test/issues/84",
                body: "metadata lives elsewhere",
                labels: [],
            }),
        }),
        logOnceImpl: async (...args) => {
            logCalls.push(args);
        },
        extractIssueChainMetadataImpl: () => ({
            max: "7",
            agent: "coder-pro",
        }),
    });

    assert.equal(logCalls.length, 0);
    assert.equal(state.issueState, "OPEN");
    assert.equal(state.issueTitle, "Refactor chain handoff");
    assert.equal(state.issueUrl, "https://example.test/issues/84");
    assert.equal(state.maxCommits, 7);
    assert.equal(state.maxCommitsSource, "issue");
    assert.equal(state.implementAgent, "coder-pro");
    assert.equal(state.issueMetadataPromise, null);
});

test("ensureIssueMetadata preserves prompt-owned max commits and explicit implement agents", async () => {
    const state = createGithubState({
        maxCommits: 3,
        maxCommitsSource: "prompt",
        implementAgent: "coder-custom",
    });

    await ensureIssueMetadata({ id: "session" }, state, false, {
        runCommandImpl: async () => ({
            ok: true,
            stdout: JSON.stringify({
                state: "closed",
                title: "Refactor chain handoff",
                url: "https://example.test/issues/84",
                body: "metadata lives elsewhere",
                labels: [],
            }),
        }),
        logOnceImpl: async () => {
            throw new Error("logOnce should not be called for successful issue metadata reads");
        },
        extractIssueChainMetadataImpl: () => ({
            max: "9",
            agent: "issue-derived-coder",
        }),
    });

    assert.equal(state.issueState, "CLOSED");
    assert.equal(state.maxCommits, 3);
    assert.equal(state.maxCommitsSource, "prompt");
    assert.equal(state.implementAgent, "coder-custom");
});

test("ensureIssueMetadata logs read failures and clears the in-flight promise", async () => {
    const state = createGithubState({ implementAgent: DEFAULT_AGENT });
    const logCalls = [];

    await ensureIssueMetadata({ id: "session" }, state, false, {
        runCommandImpl: async () => ({
            ok: false,
            stderr: "gh authentication failed",
        }),
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
    });

    assert.deepEqual(logCalls, [
        {
            key: "issue-metadata-error-84",
            message: "CHAIN could not read issue #84: gh authentication failed",
            options: { level: "warning" },
        },
    ]);
    assert.equal(state.issueState, null);
    assert.equal(state.issueMetadataPromise, null);
});

import assert from "node:assert/strict";
import test from "node:test";

import { startChainHandoffExtension, TERMINATION_SIGNALS } from "../src/entrypoint.mjs";
import { sessionStates } from "../src/state.mjs";

test("startChainHandoffExtension wires core session hooks and runtime handlers", async () => {
    let joinSessionOptions = null;
    const sessionHandlers = new Map();
    const fakeSession = {
        on(eventName, handler) {
            sessionHandlers.set(eventName, handler);
        },
    };

    const processHandlers = new Map();
    const fakeProcess = {
        exitCalls: [],
        on(eventName, handler) {
            processHandlers.set(eventName, handler);
        },
        exit(code) {
            this.exitCalls.push(code);
        },
    };

    const scheduledTimers = [];

    const session = await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: fakeProcess,
        setTimeoutImpl: (callback, delayMs) => {
            const timer = {
                unrefCalled: false,
                unref() {
                    this.unrefCalled = true;
                },
            };
            scheduledTimers.push({ callback, delayMs, timer });
            return timer;
        },
    });

    assert.equal(session, fakeSession);
    assert.ok(joinSessionOptions);
    assert.equal(joinSessionOptions.tools.length, 3);
    assert.equal(joinSessionOptions.tools[0].name, "chain_transition");
    assert.equal(typeof joinSessionOptions.tools[0].handler, "function");
    assert.equal(joinSessionOptions.tools[1].name, "chain_launch");
    assert.equal(typeof joinSessionOptions.tools[1].handler, "function");
    assert.equal(joinSessionOptions.tools[1].parameters.properties.max_commits.type, "integer");
    assert.equal(joinSessionOptions.tools[1].parameters.properties.max_commits.minimum, 1);
    assert.equal(joinSessionOptions.tools[1].parameters.properties.force_relaunch.type, "boolean");
    assert.equal(joinSessionOptions.tools[1].parameters.properties.relaunch_mode.type, "string");
    assert.deepEqual(joinSessionOptions.tools[1].parameters.properties.relaunch_mode.enum, ["default", "focus", "new_window"]);
    assert.equal(joinSessionOptions.tools[2].name, "chain_status");
    assert.equal(typeof joinSessionOptions.tools[2].handler, "function");

    assert.equal(joinSessionOptions.commands.length, 2);
    assert.equal(joinSessionOptions.commands[0].name, "chain");
    assert.equal(typeof joinSessionOptions.commands[0].handler, "function");
    assert.equal(joinSessionOptions.commands[1].name, "chain-status");
    assert.equal(typeof joinSessionOptions.commands[1].handler, "function");

    assert.equal(typeof joinSessionOptions.hooks.onPreToolUse, "function");
    assert.equal(typeof joinSessionOptions.hooks.onSessionStart, "function");
    assert.equal(typeof joinSessionOptions.hooks.onUserPromptSubmitted, "function");
    assert.equal(typeof joinSessionOptions.hooks.onPostToolUse, "function");
    assert.equal(typeof joinSessionOptions.hooks.onSessionEnd, "function");

    assert.equal(typeof sessionHandlers.get("session.idle"), "function");
    assert.equal(typeof sessionHandlers.get("session.background_tasks_changed"), "function");
    assert.equal(typeof sessionHandlers.get("session.shutdown"), "function");

    for (const signal of TERMINATION_SIGNALS) {
        assert.equal(typeof processHandlers.get(signal), "function");
    }
    assert.equal(typeof processHandlers.get("uncaughtException"), "function");
    assert.equal(typeof processHandlers.get("unhandledRejection"), "function");

    processHandlers.get("SIGINT")();
    assert.equal(scheduledTimers.length, 1);
    assert.equal(scheduledTimers[0].delayMs, 0);
    assert.equal(scheduledTimers[0].timer.unrefCalled, true);

    scheduledTimers[0].callback();
    assert.deepEqual(fakeProcess.exitCalls, [0]);

    processHandlers.get("SIGINT")();
    assert.equal(scheduledTimers.length, 1);
});

test("chain_launch resolves cwd from invocation context and process fallback", async () => {
    let joinSessionOptions = null;
    const launchCalls = [];
    const fakeSession = {
        on() {},
        async log() {},
    };

    await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: {
            on() {},
            cwd() {
                return "C:\\fallback-repo";
            },
        },
        parseChainLaunchArgsImpl: (args) => ({
            issueNumbers: Array.isArray(args?.issues) ? args.issues.map(String) : ["105"],
            maxCommits: args?.max_commits ?? null,
        }),
        launchIssueChainsImpl: async (state, issueNumbers, options) => {
            launchCalls.push({ cwd: state.cwd, issueNumbers, options });
            return [
                {
                    issueNumber: issueNumbers[0],
                    issueTitle: "Hot-apply saved Thinking rows preference in the active chat UI",
                    ok: true,
                    stage: "implement",
                    agent: "coder",
                    branchName: "issue/105-hot-apply-thinking-rows",
                    worktreePath: `C:\\worktrees\\issue-${issueNumbers[0]}`,
                    launchMethod: "wt.exe",
                    resumed: false,
                },
            ];
        },
    });

    const toolHandler = joinSessionOptions.tools.find((tool) => tool.name === "chain_launch")?.handler;
    assert.equal(typeof toolHandler, "function");

    await toolHandler(
        { issues: [105], max_commits: 2 },
        {
            sessionId: "tool-session-1",
            workspaceFolder: { fsPath: "C:\\repo-from-workspace-folder" },
        },
    );
    await toolHandler(
        { issues: [106] },
        {
            sessionId: "tool-session-2",
        },
    );

    assert.deepEqual(launchCalls, [
        {
            cwd: "C:\\repo-from-workspace-folder",
            issueNumbers: ["105"],
            options: { maxCommitsOverride: 2, forceRelaunch: false, relaunchMode: "default" },
        },
        {
            cwd: "C:\\fallback-repo",
            issueNumbers: ["106"],
            options: { maxCommitsOverride: null, forceRelaunch: false, relaunchMode: "default" },
        },
    ]);
});

test("/chain resolves cwd from command context and process fallback", async () => {
    let joinSessionOptions = null;
    const launchCalls = [];
    const logCalls = [];
    const fakeSession = {
        on() {},
        async log(message, options) {
            logCalls.push({ message, options });
        },
    };

    await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: {
            on() {},
            cwd() {
                return "C:\\fallback-repo";
            },
        },
        parseChainLaunchArgsImpl: () => ({
            issueNumbers: ["105"],
            maxCommits: 2,
        }),
        launchIssueChainsImpl: async (state, issueNumbers, options) => {
            launchCalls.push({ cwd: state.cwd, issueNumbers, options });
            return [
                {
                    issueNumber: issueNumbers[0],
                    issueTitle: "Hot-apply saved Thinking rows preference in the active chat UI",
                    ok: true,
                    stage: "implement",
                    agent: "coder",
                    branchName: "issue/105-hot-apply-thinking-rows",
                    worktreePath: `C:\\worktrees\\issue-${issueNumbers[0]}`,
                    launchMethod: "wt.exe",
                    resumed: false,
                },
            ];
        },
    });

    const commandHandler = joinSessionOptions.commands.find((command) => command.name === "chain")?.handler;
    assert.equal(typeof commandHandler, "function");

    await commandHandler({
        sessionId: "command-session-1",
        args: "issue 105 --max-commits 2",
        workspaceFolder: { fsPath: "C:\\repo-from-command-context" },
    });
    await commandHandler({
        sessionId: "command-session-2",
        args: "issue 105 --max-commits 2",
    });

    assert.deepEqual(launchCalls, [
        {
            cwd: "C:\\repo-from-command-context",
            issueNumbers: ["105"],
            options: { maxCommitsOverride: 2, forceRelaunch: false, relaunchMode: "default" },
        },
        {
            cwd: "C:\\fallback-repo",
            issueNumbers: ["105"],
            options: { maxCommitsOverride: 2, forceRelaunch: false, relaunchMode: "default" },
        },
    ]);
    assert.equal(logCalls.length, 2);
    assert.match(logCalls[0].message, /^CHAIN launch results:/);
    assert.equal(logCalls[0].options?.level, "info");
});

test("chain_status resolves cwd from invocation context and uses injected formatters", async () => {
    let joinSessionOptions = null;
    const statusCalls = [];
    const fakeSession = {
        on() {},
        async log() {},
    };

    await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: {
            on() {},
            cwd() {
                return "C:\\fallback-repo";
            },
        },
        collectChainStatusesImpl: async (state, args) => {
            statusCalls.push({ cwd: state.cwd, args });
            return {
                args: { json: false },
                view: "attention",
                statuses: [],
            };
        },
        formatChainStatusToolResultImpl: (payload) => ({
            resultType: "success",
            textResultForLlm: `formatted:${payload.view}`,
        }),
    });

    const toolHandler = joinSessionOptions.tools.find((tool) => tool.name === "chain_status")?.handler;
    assert.equal(typeof toolHandler, "function");

    const toolResult = await toolHandler(
        { issues: [105] },
        {
            sessionId: "tool-session-status-1",
            workspaceFolder: { fsPath: "C:\\repo-from-workspace-folder" },
        },
    );

    assert.deepEqual(statusCalls, [
        {
            cwd: "C:\\repo-from-workspace-folder",
            args: { issues: [105] },
        },
    ]);
    assert.deepEqual(toolResult, {
        resultType: "success",
        textResultForLlm: "formatted:attention",
    });
});

test("hooks resolve cwd from process fallback when context cwd is missing", async () => {
    sessionStates.clear();
    let joinSessionOptions = null;
    const fakeSession = {
        on() {},
        async log() {},
    };

    await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: {
            on() {},
            cwd() {
                return "C:\\fallback-repo";
            },
        },
    });

    await joinSessionOptions.hooks.onPreToolUse(
        {
            toolName: "view",
            toolArgs: {},
        },
        {
            sessionId: "hook-fallback-pre",
        },
    );
    assert.equal(sessionStates.get("hook-fallback-pre")?.cwd, "C:\\fallback-repo");

    await joinSessionOptions.hooks.onUserPromptSubmitted(
        {
            prompt: "hello",
        },
        {
            sessionId: "hook-fallback-user-prompt",
        },
    );
    assert.equal(sessionStates.get("hook-fallback-user-prompt")?.cwd, "C:\\fallback-repo");

    await joinSessionOptions.hooks.onPostToolUse(
        {
            toolName: "view",
            toolArgs: {},
        },
        {
            sessionId: "hook-fallback-post",
        },
    );
    assert.equal(sessionStates.get("hook-fallback-post")?.cwd, "C:\\fallback-repo");

    sessionStates.clear();
});

test("chain_launch tool handler passes forceRelaunch and relaunchMode through to launchIssueChains", async () => {
    let joinSessionOptions = null;
    const launchCalls = [];
    const fakeSession = {
        on() {},
        async log() {},
    };

    await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: {
            on() {},
            cwd() { return "C:\\fallback-repo"; },
        },
        parseChainLaunchArgsImpl: (args) => ({
            issueNumbers: Array.isArray(args?.issues) ? args.issues.map(String) : [],
            maxCommits: args?.max_commits ?? null,
            forceRelaunch: Boolean(args?.force_relaunch ?? false),
            relaunchMode: args?.relaunch_mode ?? "default",
        }),
        launchIssueChainsImpl: async (state, issueNumbers, options) => {
            launchCalls.push({ issueNumbers, options });
            return [{ issueNumber: issueNumbers[0], ok: true, stage: "implement", agent: "coder", branchName: "b", worktreePath: "p", resumed: false }];
        },
    });

    const toolHandler = joinSessionOptions.tools.find((t) => t.name === "chain_launch")?.handler;

    await toolHandler(
        { issues: [84], force_relaunch: true, relaunch_mode: "new_window" },
        { sessionId: "s1", workspaceFolder: { fsPath: "C:\\repo" } },
    );
    await toolHandler(
        { issues: [85] },
        { sessionId: "s2", workspaceFolder: { fsPath: "C:\\repo" } },
    );

    assert.deepEqual(launchCalls[0].options, { maxCommitsOverride: null, forceRelaunch: true, relaunchMode: "new_window" });
    assert.deepEqual(launchCalls[1].options, { maxCommitsOverride: null, forceRelaunch: false, relaunchMode: "default" });
});

test("/chain command passes forceRelaunch and relaunchMode flags through to launchIssueChains", async () => {
    let joinSessionOptions = null;
    const launchCalls = [];
    const logCalls = [];
    const fakeSession = {
        on() {},
        async log(message, options) { logCalls.push({ message, options }); },
    };

    await startChainHandoffExtension({
        joinSessionImpl: async (options) => {
            joinSessionOptions = options;
            return fakeSession;
        },
        processImpl: {
            on() {},
            cwd() { return "C:\\fallback-repo"; },
        },
        parseChainLaunchArgsImpl: (args) => {
            // Simulate real parseChainLaunchArgs behavior for flag detection.
            const text = String(args ?? "");
            return {
                issueNumbers: ["84"],
                maxCommits: null,
                forceRelaunch: /--force-relaunch/i.test(text),
                relaunchMode: /--relaunch-mode=new_window/i.test(text) ? "new_window" : "default",
            };
        },
        launchIssueChainsImpl: async (state, issueNumbers, options) => {
            launchCalls.push({ issueNumbers, options });
            return [{ issueNumber: issueNumbers[0], ok: true, stage: "implement", agent: "coder", branchName: "b", worktreePath: "p", resumed: false }];
        },
    });

    const commandHandler = joinSessionOptions.commands.find((c) => c.name === "chain")?.handler;

    await commandHandler({
        sessionId: "s1",
        args: "84 --force-relaunch --relaunch-mode=new_window",
        workspaceFolder: { fsPath: "C:\\repo" },
    });
    await commandHandler({
        sessionId: "s2",
        args: "84",
        workspaceFolder: { fsPath: "C:\\repo" },
    });

    assert.deepEqual(launchCalls[0].options, { maxCommitsOverride: null, forceRelaunch: true, relaunchMode: "new_window" });
    assert.deepEqual(launchCalls[1].options, { maxCommitsOverride: null, forceRelaunch: false, relaunchMode: "default" });
});

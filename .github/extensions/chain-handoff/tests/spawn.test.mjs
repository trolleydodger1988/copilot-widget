import assert from "node:assert/strict";
import test from "node:test";

import {
    launchNextSession,
    launchPreparedSessions,
    queueNextSessionLaunch,
    resolveWindowsTerminalWindowTarget,
} from "../src/spawn.mjs";
import { createState } from "../src/state.mjs";

function createSpawnState(overrides = {}) {
    return Object.assign(createState("session-1", "C:\\repo"), {
        chainArmed: true,
        issueNumber: "84",
        currentHeadSha: "abc123",
        stage: "review",
        chunkNumber: 2,
        reviewRound: 1,
        handoffFilePath: "C:\\repo\\.github\\agents\\handoffs\\HANDOFF-2026-05-18_10-00.md",
        spawnPrepared: true,
        spawnAgent: "reviewer",
        spawnPrompt: "review the handoff",
        ...overrides,
    });
}

function decodeEncodedCommand(encodedCommand) {
    return Buffer.from(encodedCommand, "base64").toString("utf16le");
}

test("launchNextSession rejects incomplete spawn state", () => {
    const state = createSpawnState({ spawnPrepared: false });

    const result = launchNextSession(state, {
        execFileSyncImpl: () => {
            throw new Error("execFileSync should not run for incomplete spawn state");
        },
    });

    assert.deepEqual(result, {
        ok: false,
        error: "spawn state was incomplete",
    });
    assert.equal(state.launchAttempted, false);
});

test("launchNextSession targets a named Windows Terminal window for issue-backed launches", () => {
    const state = createSpawnState();
    const commandCalls = [];
    const windowTarget = resolveWindowsTerminalWindowTarget(state);

    const result = launchNextSession(state, {
        execFileSyncImpl: (command, args, options) => {
            commandCalls.push({ command, args, options });
        },
        verifyLaunchVisibilityImpl: () => ({ ok: true }),
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.launchMethod, "wt.exe");
    assert.equal(state.launchSucceeded, true);
    assert.equal(state.launchError, null);
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].command, "wt.exe");
    assert.match(windowTarget, /^chain-repo-[0-9a-f]{8}-issue-84$/);
    assert.deepEqual(commandCalls[0].args.slice(0, 7), [
        "-w",
        windowTarget,
        "new-tab",
        "-d",
        state.cwd,
        "--title",
        "CHAIN reviewer - issue 84",
    ]);
    assert.deepEqual(commandCalls[0].args.slice(7, 11), ["pwsh", "-NoProfile", "-NoExit", "-EncodedCommand"]);
    assert.equal(typeof commandCalls[0].args[11], "string");
    assert.match(
        decodeEncodedCommand(commandCalls[0].args[11]),
        /copilot --yolo --allow-all --agent 'reviewer' -i 'review the handoff'/,
    );
});

test("launchNextSession falls back to the current Windows Terminal window without issue context", () => {
    const state = createSpawnState({ issueNumber: null, chainId: "chain-local" });
    const commandCalls = [];

    const result = launchNextSession(state, {
        execFileSyncImpl: (command, args, options) => {
            commandCalls.push({ command, args, options });
        },
        verifyLaunchVisibilityImpl: () => ({ ok: true }),
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result.ok, true);
    assert.equal(resolveWindowsTerminalWindowTarget(state), "0");
    assert.deepEqual(commandCalls[0].args.slice(0, 3), ["-w", "0", "new-tab"]);
});

test("launchNextSession falls back to Start-Process when wt.exe is unavailable", () => {
    const state = createSpawnState();
    const commandCalls = [];

    const result = launchNextSession(state, {
        execFileSyncImpl: (command, args, options) => {
            commandCalls.push({ command, args, options });
            if (command === "wt.exe") {
                throw new Error("wt.exe not found");
            }
        },
        verifyLaunchVisibilityImpl: () => ({ ok: true }),
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.launchMethod, "pwsh-start-process");
    assert.equal(state.launchSucceeded, true);
    assert.equal(commandCalls.length, 2);
    assert.equal(commandCalls[0].command, "wt.exe");
    assert.equal(commandCalls[1].command, "pwsh");
});

test("launchNextSession returns failure when launch visibility cannot be verified", () => {
    const state = createSpawnState();
    const debugCalls = [];

    const result = launchNextSession(state, {
        execFileSyncImpl: () => {},
        verifyLaunchVisibilityImpl: () => ({
            ok: false,
            error: "Launch command returned via wt.exe, but CHAIN could not verify a new Copilot terminal session. No launched pwsh process with the expected command line was detected.",
        }),
        writeDebugLogImpl: (event, payload) => {
            debugCalls.push({ event, payload });
        },
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.launchMethod, "wt.exe");
    assert.match(result.error, /could not verify a new Copilot terminal session/i);
    assert.equal(state.launchSucceeded, false);
    assert.match(state.launchError, /could not verify a new Copilot terminal session/i);
    assert.equal(debugCalls.some((entry) => entry.event === "launch-next-session-unverified"), true);
});

test("launchPreparedSessions only launches states that are ready for the next session", () => {
    const readyState = createSpawnState({ sessionId: "ready-session" });
    const skippedState = createSpawnState({ sessionId: "skipped-session", spawnPrepared: false });
    const launched = [];

    launchPreparedSessions({
        states: [readyState, skippedState],
        launchNextSessionImpl: (state) => {
            launched.push(state.sessionId);
            return { ok: true };
        },
    });

    assert.deepEqual(launched, ["ready-session"]);
});

test("queueNextSessionLaunch schedules a launch and logs success once it fires", async () => {
    const state = createSpawnState();
    const logCalls = [];
    let unrefCalled = false;

    queueNextSessionLaunch({ id: "session" }, state, "Ready to go.", {
        scheduleImpl: (callback) => {
            callback();
            return {
                unref() {
                    unrefCalled = true;
                },
            };
        },
        launchNextSessionImpl: () => ({ ok: true }),
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        persistChainLedgerImpl: async () => {},
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
        toPromptPathImpl: () => ".github/agents/handoffs/HANDOFF-2026-05-18_10-00.md",
    });

    await Promise.resolve();
    await Promise.resolve();

    assert.equal(state.launchScheduled, false);
    assert.equal(unrefCalled, true);
    assert.deepEqual(logCalls, [
        {
            key: "launch-queued-abc123-review-2-1-reviewer",
            message: "Ready to go. Opening the next session now from .github/agents/handoffs/HANDOFF-2026-05-18_10-00.md.",
            options: undefined,
        },
    ]);
});

test("queueNextSessionLaunch logs launch failures as warnings", async () => {
    const state = createSpawnState();
    const logCalls = [];

    queueNextSessionLaunch({ id: "session" }, state, "Ready to go.", {
        scheduleImpl: (callback) => {
            callback();
            return { unref() {} };
        },
        launchNextSessionImpl: () => ({ ok: false, error: "pwsh launch failed" }),
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        persistChainLedgerImpl: async () => {},
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
        toPromptPathImpl: () => ".github/agents/handoffs/HANDOFF-2026-05-18_10-00.md",
    });

    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(logCalls, [
        {
            key: "launch-queued-abc123-review-2-1-reviewer-failed",
            message: "Ready to go. CHAIN could not launch the next session automatically: pwsh launch failed",
            options: { level: "warning" },
        },
    ]);
});

test("queueNextSessionLaunch catches internal async errors and logs a warning", async () => {
    const state = createSpawnState();
    const logCalls = [];
    const debugCalls = [];

    queueNextSessionLaunch({ id: "session" }, state, "Ready to go.", {
        scheduleImpl: (callback) => {
            callback();
            return { unref() {} };
        },
        launchNextSessionImpl: () => ({ ok: true }),
        persistChainLedgerImpl: async () => {
            throw new Error("ledger write failed");
        },
        logOnceImpl: async (_session, _state, key, message, options) => {
            logCalls.push({ key, message, options });
        },
        writeDebugLogImpl: (event, payload) => {
            debugCalls.push({ event, payload });
        },
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
        toPromptPathImpl: () => ".github/agents/handoffs/HANDOFF-2026-05-18_10-00.md",
    });

    await Promise.resolve();
    await Promise.resolve();

    assert.deepEqual(logCalls, [
        {
            key: "launch-queued-abc123-review-2-1-reviewer-error",
            message: "Ready to go. CHAIN hit an internal error while processing the queued launch: ledger write failed",
            options: { level: "warning" },
        },
    ]);
    assert.equal(debugCalls.some((entry) => entry.event === "launch-next-session-queued-error"), true);
});

test("launchNextSession uses wt.exe focus-tab for relaunch_mode=focus and is non-fatal on failure", () => {
    const focusState = createSpawnState({ relaunchMode: "focus" });
    const commandCalls = [];
    const debugCalls = [];

    const successResult = launchNextSession(focusState, {
        execFileSyncImpl: (command, args) => {
            commandCalls.push({ command, args });
        },
        writeDebugLogImpl: (event, payload) => {
            debugCalls.push({ event, payload });
        },
        summarizeStateImpl: () => ({ sessionId: focusState.sessionId }),
        verifyLaunchVisibilityImpl: () => {
            throw new Error("verifyLaunchVisibility should not be called for focus mode");
        },
    });

    assert.equal(successResult.ok, true);
    assert.equal(successResult.launchMethod, "wt.exe-focus");
    assert.equal(successResult.relaunchMode, "focus");
    assert.equal(focusState.launchSucceeded, true);
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].command, "wt.exe");
    assert.deepEqual(commandCalls[0].args.slice(0, 3), ["-w", resolveWindowsTerminalWindowTarget(focusState), "focus-tab"]);
    assert.ok(debugCalls.some((d) => d.event === "launch-next-session-success"));

    // Non-fatal: even when wt.exe errors, focus mode should still return ok:true.
    const failState = createSpawnState({ relaunchMode: "focus" });
    const nonFatalResult = launchNextSession(failState, {
        execFileSyncImpl: () => { throw new Error("wt.exe not found"); },
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: failState.sessionId }),
        verifyLaunchVisibilityImpl: () => { throw new Error("should not be called"); },
    });

    assert.equal(nonFatalResult.ok, true);
    assert.equal(nonFatalResult.launchMethod, "wt.exe-focus-nonfatal");
    assert.equal(nonFatalResult.relaunchMode, "focus");
    assert.equal(failState.launchSucceeded, true);
});

test("launchNextSession uses -w new for relaunch_mode=new_window", () => {
    const state = createSpawnState({ relaunchMode: "new_window" });
    const commandCalls = [];

    const result = launchNextSession(state, {
        execFileSyncImpl: (command, args, options) => {
            commandCalls.push({ command, args, options });
        },
        verifyLaunchVisibilityImpl: () => ({ ok: true }),
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.launchMethod, "wt.exe-new-window");
    assert.equal(result.relaunchMode, "new_window");
    assert.equal(commandCalls.length, 1);
    assert.equal(commandCalls[0].command, "wt.exe");
    // Must use "-w new" not the named window target.
    assert.deepEqual(commandCalls[0].args.slice(0, 3), ["-w", "new", "new-tab"]);
});

test("launchNextSession new_window mode falls back to Start-Process when wt.exe unavailable", () => {
    const state = createSpawnState({ relaunchMode: "new_window" });
    const commandCalls = [];

    const result = launchNextSession(state, {
        execFileSyncImpl: (command, args, options) => {
            commandCalls.push({ command, args, options });
            if (command === "wt.exe") {
                throw new Error("wt.exe not found");
            }
        },
        verifyLaunchVisibilityImpl: () => ({ ok: true }),
        writeDebugLogImpl: () => {},
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    assert.equal(result.ok, true);
    assert.equal(result.launchMethod, "pwsh-start-process");
    assert.equal(commandCalls.length, 2);
    assert.equal(commandCalls[0].command, "wt.exe");
    assert.equal(commandCalls[1].command, "pwsh");
});

test("launchNextSession includes relaunchMode in debug payloads for non-default modes", () => {
    const state = createSpawnState({ relaunchMode: "new_window" });
    const debugCalls = [];

    launchNextSession(state, {
        execFileSyncImpl: () => {},
        verifyLaunchVisibilityImpl: () => ({ ok: true }),
        writeDebugLogImpl: (event, payload) => {
            debugCalls.push({ event, payload });
        },
        summarizeStateImpl: () => ({ sessionId: state.sessionId }),
    });

    const attemptLog = debugCalls.find((d) => d.event === "launch-next-session-attempt");
    assert.ok(attemptLog, "should log launch-next-session-attempt");
    assert.equal(attemptLog.payload.relaunchMode, "new_window");

    const successLog = debugCalls.find((d) => d.event === "launch-next-session-success");
    assert.ok(successLog, "should log launch-next-session-success");
    assert.equal(successLog.payload.relaunchMode, "new_window");
});

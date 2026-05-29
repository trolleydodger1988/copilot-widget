import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";

import { persistChainLedger } from "./ledger.mjs";
import { logOnce, writeDebugLog } from "./logger.mjs";
import { sessionStates, summarizeState } from "./state.mjs";
import { quotePowerShell, toPromptPath } from "./utils.mjs";

const LAUNCH_VISIBILITY_VERIFICATION_ATTEMPTS = 5;
const LAUNCH_VISIBILITY_VERIFICATION_DELAY_MS = 300;

function normalizeLaunchWindowNamePart(value, fallback = "repo") {
    const normalized = String(value ?? "")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");

    return normalized || fallback;
}

function normalizeRepoRootForHash(repoRoot) {
    const normalizedPath = path.normalize(String(repoRoot ?? ""));
    return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

export function resolveWindowsTerminalWindowTarget(state) {
    const issueNumber = String(state?.issueNumber ?? "").match(/\d+/)?.[0] ?? null;
    const repoRoot = state?.sharedRepoRoot || state?.cwd;
    if (!issueNumber || !repoRoot) {
        return "0";
    }

    const repoSlug = normalizeLaunchWindowNamePart(path.basename(repoRoot), "repo");
    const repoHash = createHash("sha1").update(normalizeRepoRootForHash(repoRoot)).digest("hex").slice(0, 8);
    return `chain-${repoSlug}-${repoHash}-issue-${issueNumber}`;
}

function normalizeNativeCommandOutput(output) {
    if (typeof output === "string") {
        const trimmedOutput = output.trim();
        return trimmedOutput || null;
    }

    if (Buffer.isBuffer(output)) {
        const trimmedOutput = output.toString("utf8").trim();
        return trimmedOutput || null;
    }

    return null;
}

function normalizeNativeCommandError(error) {
    if (!error) {
        return "unknown error";
    }

    return (
        normalizeNativeCommandOutput(error.stderr) ||
        normalizeNativeCommandOutput(error.stdout) ||
        (error instanceof Error ? error.message : String(error))
    );
}

function verifyLaunchVisibility({
    state,
    launchMethod,
    encodedCommand,
    execFileSyncImpl = execFileSync,
}) {
    if (process.platform !== "win32") {
        return {
            ok: true,
            skipped: true,
        };
    }

    const verifyScript = [
        "$ErrorActionPreference = 'Stop'",
        `$encodedCommand = ${quotePowerShell(encodedCommand)}`,
        `$attempts = ${LAUNCH_VISIBILITY_VERIFICATION_ATTEMPTS}`,
        `$delayMs = ${LAUNCH_VISIBILITY_VERIFICATION_DELAY_MS}`,
        "$verified = $false",
        "for ($attempt = 0; $attempt -lt $attempts; $attempt += 1) {",
        "    $match = Get-CimInstance -ClassName Win32_Process -Filter \"Name = 'pwsh.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($encodedCommand) } | Select-Object -First 1",
        "    if ($null -ne $match) {",
        "        $verified = $true",
        "        break",
        "    }",
        "    if ($attempt -lt ($attempts - 1)) {",
        "        Start-Sleep -Milliseconds $delayMs",
        "    }",
        "}",
        "if (-not $verified) {",
        "    throw 'No launched pwsh process with the expected command line was detected.'",
        "}",
    ].join("\n");

    try {
        execFileSyncImpl(
            "pwsh",
            ["-NoProfile", "-NonInteractive", "-Command", verifyScript],
            {
                cwd: state.cwd,
                stdio: ["ignore", "pipe", "pipe"],
                windowsHide: true,
            },
        );

        return {
            ok: true,
        };
    } catch (error) {
        const verificationError = normalizeNativeCommandError(error);
        return {
            ok: false,
            error: `Launch command returned via ${launchMethod}, but CHAIN could not verify a new Copilot terminal session. ${verificationError}`,
        };
    }
}

export function launchNextSession(state, options = {}) {
    const {
        execFileSyncImpl = execFileSync,
        writeDebugLogImpl = writeDebugLog,
        summarizeStateImpl = summarizeState,
        verifyLaunchVisibilityImpl = verifyLaunchVisibility,
    } = options;

    if (state.launchAttempted) {
        return {
            ok: state.launchSucceeded,
            error: state.launchError,
        };
    }

    if (!state.cwd || !state.spawnPrepared || !state.spawnAgent || !state.spawnPrompt) {
        return {
            ok: false,
            error: "spawn state was incomplete",
        };
    }

    state.launchAttempted = true;
    const relaunchMode = state.relaunchMode ?? "default";
    const forceRelaunch = state.forceRelaunch ?? false;
    const windowTarget = resolveWindowsTerminalWindowTarget(state);
    writeDebugLogImpl("launch-next-session-attempt", {
        ...summarizeStateImpl(state),
        cwd: state.cwd,
        prompt: state.spawnPrompt,
        windowTarget,
        relaunchMode,
        ...(forceRelaunch && { forceRelaunch }),
    });

    // Focus mode: best-effort attempt to surface the existing issue window.
    // Non-fatal if the window is missing or wt.exe is unavailable.
    if (relaunchMode === "focus") {
        try {
            execFileSyncImpl(
                "wt.exe",
                ["-w", windowTarget, "focus-tab"],
                {
                    cwd: state.cwd,
                    stdio: "ignore",
                    windowsHide: true,
                },
            );
            state.launchSucceeded = true;
            state.launchError = null;
            writeDebugLogImpl("launch-next-session-success", {
                ...summarizeStateImpl(state),
                launchMethod: "wt.exe-focus",
                windowTarget,
                relaunchMode,
            });
            return { ok: true, launchMethod: "wt.exe-focus", relaunchMode: "focus" };
        } catch (focusError) {
            const focusErrorMsg = normalizeNativeCommandError(focusError);
            writeDebugLogImpl("launch-next-session-focus-nonfatal", {
                ...summarizeStateImpl(state),
                error: focusErrorMsg,
                windowTarget,
                relaunchMode,
            });
            // Still treat as success: focus is best-effort.
            state.launchSucceeded = true;
            state.launchError = null;
            return { ok: true, launchMethod: "wt.exe-focus-nonfatal", relaunchMode: "focus" };
        }
    }

    const launchToken = randomUUID();
    const innerScript = [
        "$ErrorActionPreference = 'Stop'",
        `$env:CHAIN_LAUNCH_TOKEN = ${quotePowerShell(launchToken)}`,
        `Set-Location ${quotePowerShell(state.cwd)}`,
        `copilot --yolo --allow-all --agent ${quotePowerShell(state.spawnAgent)} -i ${quotePowerShell(state.spawnPrompt)}`,
    ].join("\n");

    const encodedCommand = Buffer.from(innerScript, "utf16le").toString("base64");
    try {
        let launchMethod = null;

        try {
            const windowTitle = `CHAIN ${state.spawnAgent} - issue ${state.issueNumber || state.chainId}`;
            // new_window mode opens a fresh WT window; default reuses the named per-issue window.
            const wtWindowArg = relaunchMode === "new_window" ? "new" : windowTarget;
            execFileSyncImpl(
                "wt.exe",
                [
                    "-w",
                    wtWindowArg,
                    "new-tab",
                    "-d",
                    state.cwd,
                    "--title",
                    windowTitle,
                    "pwsh",
                    "-NoProfile",
                    "-NoExit",
                    "-EncodedCommand",
                    encodedCommand,
                ],
                {
                    cwd: state.cwd,
                    stdio: "ignore",
                    windowsHide: true,
                },
            );
            launchMethod = relaunchMode === "new_window" ? "wt.exe-new-window" : "wt.exe";
        } catch (wtError) {
            writeDebugLogImpl("launch-next-session-wt-fallback", {
                ...summarizeStateImpl(state),
                error: wtError.message,
                windowTarget,
            });
            const launchScript = [
                "$ErrorActionPreference = 'Stop'",
                `$launchArgs = @('-NoProfile', '-NoExit', '-EncodedCommand', ${quotePowerShell(encodedCommand)})`,
                `Start-Process -FilePath 'pwsh' -WorkingDirectory ${quotePowerShell(state.cwd)} -ArgumentList $launchArgs -WindowStyle Normal | Out-Null`,
            ].join("\n");
            execFileSyncImpl(
                "pwsh",
                ["-NoProfile", "-NonInteractive", "-Command", launchScript],
                {
                    cwd: state.cwd,
                    stdio: "ignore",
                    windowsHide: true,
                },
            );
            launchMethod = "pwsh-start-process";
        }

        const visibilityResult = verifyLaunchVisibilityImpl({
            state,
            launchMethod,
            encodedCommand,
            execFileSyncImpl,
        });
        if (!visibilityResult.ok) {
            state.launchSucceeded = false;
            state.launchError = visibilityResult.error;
            writeDebugLogImpl("launch-next-session-unverified", {
                ...summarizeStateImpl(state),
                launchMethod,
                windowTarget,
                error: visibilityResult.error,
                relaunchMode,
            });
            return {
                ok: false,
                error: visibilityResult.error,
                launchMethod,
                ...(relaunchMode && relaunchMode !== "default" && { relaunchMode }),
            };
        }

        state.launchSucceeded = true;
        state.launchError = null;
        writeDebugLogImpl("launch-next-session-success", {
            ...summarizeStateImpl(state),
            launchMethod,
            windowTarget,
            relaunchMode,
        });
        return { ok: true, launchMethod, ...(relaunchMode && relaunchMode !== "default" && { relaunchMode }) };
    } catch (error) {
        state.launchSucceeded = false;
        state.launchError = error.message;
        writeDebugLogImpl("launch-next-session-error", {
            ...summarizeStateImpl(state),
            error: error.message,
            windowTarget,
            relaunchMode,
        });
        return { ok: false, error: error.message, ...(relaunchMode && relaunchMode !== "default" && { relaunchMode }) };
    }
}

export function launchPreparedSessions(options = {}) {
    const {
        states = sessionStates.values(),
        launchNextSessionImpl = launchNextSession,
    } = options;

    for (const state of states) {
        if (!state.chainArmed || !state.spawnPrepared || !state.spawnPrompt || !state.handoffFilePath) {
            continue;
        }

        launchNextSessionImpl(state);
    }
}

export function queueNextSessionLaunch(session, state, readyMessage, options = {}) {
    const {
        scheduleImpl = setTimeout,
        launchNextSessionImpl = launchNextSession,
        persistChainLedgerImpl = persistChainLedger,
        logOnceImpl = logOnce,
        writeDebugLogImpl = writeDebugLog,
        summarizeStateImpl = summarizeState,
        toPromptPathImpl = toPromptPath,
    } = options;

    if (state.launchScheduled || state.launchAttempted) {
        return;
    }

    state.launchScheduled = true;
    const promptPath = toPromptPathImpl(state.cwd, state.handoffFilePath);
    writeDebugLogImpl("launch-next-session-queued", {
        ...summarizeStateImpl(state),
        promptPath,
    });

    const timer = scheduleImpl(() => {
        void (async () => {
            const logKeyBase = `launch-queued-${state.currentHeadSha}-${state.stage}-${state.chunkNumber}-${state.reviewRound}-${state.spawnAgent}`;
            try {
                state.launchScheduled = false;
                const launchResult = launchNextSessionImpl(state);
                writeDebugLogImpl("launch-next-session-queued-fire", {
                    ...summarizeStateImpl(state),
                    promptPath,
                    ok: launchResult.ok,
                    error: launchResult.error ?? null,
                });

                const ledgerState = state.pendingLedgerState ?? {
                    stage: state.stage,
                    chunkNumber: state.chunkNumber,
                    reviewRound: state.reviewRound,
                    currentDepth: state.currentDepth,
                    pendingAgent: state.spawnAgent,
                };
                if (state.issueNumber) {
                    await persistChainLedgerImpl(state, {
                        status: launchResult.ok ? "launch" : "blocked",
                        stage: ledgerState.stage,
                        chunkNumber: ledgerState.chunkNumber,
                        reviewRound: ledgerState.reviewRound,
                        currentDepth: ledgerState.currentDepth,
                        pendingAgent: ledgerState.pendingAgent,
                        reasonCode: launchResult.ok ? "launch_started" : "launch_failed",
                        reasonMessage: launchResult.ok
                            ? `Launched a ${ledgerState.stage} session with ${state.spawnAgent}${launchResult.launchMethod ? ` via ${launchResult.launchMethod}` : ""}.`
                            : launchResult.stderr || launchResult.error || "CHAIN could not launch the next session automatically.",
                        launchMethod: launchResult.launchMethod ?? null,
                        timestamps: {
                            launchStartedAt: new Date().toISOString(),
                        },
                    });
                }

                if (launchResult.ok) {
                    await logOnceImpl(session, state, logKeyBase, `${readyMessage} Opening the next session now from ${promptPath}.`);
                    return;
                }

                await logOnceImpl(
                    session,
                    state,
                    `${logKeyBase}-failed`,
                    `${readyMessage} CHAIN could not launch the next session automatically: ${launchResult.stderr || launchResult.error || "unknown error"}`,
                    { level: "warning" },
                );
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                writeDebugLogImpl("launch-next-session-queued-error", {
                    ...summarizeStateImpl(state),
                    promptPath,
                    error: errorMessage,
                });

                try {
                    await logOnceImpl(
                        session,
                        state,
                        `${logKeyBase}-error`,
                        `${readyMessage} CHAIN hit an internal error while processing the queued launch: ${errorMessage}`,
                        { level: "warning" },
                    );
                } catch (logError) {
                    writeDebugLogImpl("launch-next-session-queued-error-log-failed", {
                        ...summarizeStateImpl(state),
                        promptPath,
                        error: errorMessage,
                        logError: logError instanceof Error ? logError.message : String(logError),
                    });
                }
            }
        })();
    }, 0);

    if (typeof timer?.unref === "function") {
        timer.unref();
    }
}

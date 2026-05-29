import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";

import { HANDOFF_DIRECTORY } from "./constants.mjs";
import { writeDebugLog } from "./logger.mjs";
import { parsePositiveInteger } from "./parser.mjs";
import { isHandoffFileName } from "./utils.mjs";

export async function runCommand(command, args, cwd) {
    writeDebugLog("run-command-start", { command, args, cwd });
    return new Promise((resolve) => {
        execFile(
            command,
            args,
            {
                cwd,
                windowsHide: true,
                timeout: 20000,
                maxBuffer: 1024 * 1024 * 8,
            },
            (error, stdout, stderr) => {
                writeDebugLog("run-command-finish", {
                    command,
                    args,
                    cwd,
                    ok: !error,
                    error: error?.message ?? null,
                    stdout: stdout.trim().slice(0, 400),
                    stderr: stderr.trim().slice(0, 400),
                });
                resolve({
                    ok: !error,
                    stdout: stdout.trim(),
                    stderr: stderr.trim(),
                    error: error?.message ?? null,
                });
            },
        );
    });
}

export function parseGitWorktreeList(output) {
    const entries = [];
    const lines = String(output ?? "").split(/\r?\n/);
    let currentEntry = null;

    function flushCurrentEntry() {
        if (currentEntry?.worktreePath) {
            entries.push(currentEntry);
        }
        currentEntry = null;
    }

    for (const line of lines) {
        if (!line.trim()) {
            flushCurrentEntry();
            continue;
        }

        const separatorIndex = line.indexOf(" ");
        const key = separatorIndex >= 0 ? line.slice(0, separatorIndex) : line;
        const value = separatorIndex >= 0 ? line.slice(separatorIndex + 1).trim() : "";

        if (key === "worktree") {
            flushCurrentEntry();
            currentEntry = {
                worktreePath: path.normalize(value),
                branchName: null,
                headSha: null,
                detached: false,
                prunable: false,
            };
            continue;
        }

        if (!currentEntry) {
            continue;
        }

        if (key === "branch") {
            currentEntry.branchName = value.replace(/^refs\/heads\//, "") || null;
            continue;
        }

        if (key === "HEAD") {
            currentEntry.headSha = value || null;
            continue;
        }

        if (key === "detached") {
            currentEntry.detached = true;
            continue;
        }

        if (key === "prunable") {
            currentEntry.prunable = true;
        }
    }

    flushCurrentEntry();
    return entries;
}

export async function listGitWorktrees(cwd, options = {}) {
    const { runCommandImpl = runCommand } = options;
    if (!cwd) {
        return [];
    }

    const result = await runCommandImpl("git", ["worktree", "list", "--porcelain"], cwd);
    if (!result.ok || !result.stdout) {
        return [];
    }

    return parseGitWorktreeList(result.stdout);
}

export async function initializeGitState(state) {
    if (!state.cwd) {
        return;
    }

    await refreshGitState(state);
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

export async function refreshGitState(state) {
    if (!state.cwd) {
        return;
    }

    const topLevelResult = await runCommand("git", ["rev-parse", "--show-toplevel"], state.cwd);
    if (topLevelResult.ok && topLevelResult.stdout) {
        state.worktreePath = path.normalize(topLevelResult.stdout);
    } else if (!state.worktreePath) {
        state.worktreePath = state.cwd;
    }

    const commonDirResult = await runCommand("git", ["rev-parse", "--git-common-dir"], state.cwd);
    if (commonDirResult.ok && commonDirResult.stdout) {
        const commonDir = resolveGitPath(state.cwd, commonDirResult.stdout);
        if (commonDir) {
            state.sharedRepoRoot =
                path.basename(commonDir).toLowerCase() === ".git" ? path.dirname(commonDir) : path.dirname(commonDir);
        }
    }

    if (!state.sharedRepoRoot) {
        state.sharedRepoRoot = state.worktreePath || state.cwd;
    }

    const headResult = await runCommand("git", ["rev-parse", "HEAD"], state.cwd);
    if (!headResult.ok || !headResult.stdout) {
        return;
    }

    state.currentHeadSha = headResult.stdout;
    if (!state.startHeadSha) {
        state.startHeadSha = headResult.stdout;
    }

    if (!state.branchName) {
        const branchResult = await runCommand("git", ["branch", "--show-current"], state.cwd);
        if (branchResult.ok && branchResult.stdout) {
            state.branchName = branchResult.stdout;
        }
    }

    if (state.startHeadSha === state.currentHeadSha) {
        state.commitDelta = 0;
        return;
    }

    const countResult = await runCommand(
        "git",
        ["rev-list", "--count", `${state.startHeadSha}..${state.currentHeadSha}`],
        state.cwd,
    );
    if (countResult.ok) {
        state.commitDelta = parsePositiveInteger(countResult.stdout) ?? 1;
        return;
    }

    state.commitDelta = 1;
}

export async function findNewestHandoffSince(state, minMtimeMs) {
    if (!state.cwd) {
        return null;
    }

    const handoffDirectory = path.join(state.cwd, HANDOFF_DIRECTORY);
    let entries;

    try {
        entries = await readdir(handoffDirectory, { withFileTypes: true });
    } catch (error) {
        if (error?.code === "ENOENT") {
            return null;
        }
        throw error;
    }

    let newestMatch = null;

    for (const entry of entries) {
        if (!entry.isFile() || !isHandoffFileName(entry.name)) {
            continue;
        }

        const filePath = path.join(handoffDirectory, entry.name);
        let fileStat;
        try {
            fileStat = await stat(filePath);
        } catch (error) {
            if (error?.code === "ENOENT") {
                continue;
            }
            throw error;
        }
        if (fileStat.mtimeMs < minMtimeMs) {
            continue;
        }

        if (!newestMatch || fileStat.mtimeMs > newestMatch.mtimeMs) {
            newestMatch = {
                path: filePath,
                mtimeMs: fileStat.mtimeMs,
            };
        }
    }

    return newestMatch;
}

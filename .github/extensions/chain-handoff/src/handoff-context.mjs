import { readFile } from "node:fs/promises";

import { refreshGitState, runCommand } from "./git.mjs";
import { toPromptPath } from "./utils.mjs";

export async function buildStartupHandoffContext(state, options = {}) {
    const {
        readFileImpl = readFile,
        refreshGitStateImpl = refreshGitState,
        runCommandImpl = runCommand,
    } = options;

    if (!state.startupHandoffPath) {
        return null;
    }

    if (state.startupHandoffContextLoaded) {
        return state.startupHandoffContext;
    }

    await refreshGitStateImpl(state);

    const promptPath = toPromptPath(state.cwd, state.startupHandoffPath);
    let handoffText;
    try {
        handoffText = await readFileImpl(state.startupHandoffPath, "utf8");
    } catch (error) {
        if (error?.code === "ENOENT") {
            state.startupHandoffContextLoaded = true;
            state.startupHandoffContext = [
                "Authoritative chained handoff startup context could not be loaded.",
                `Expected handoff path: ${promptPath}`,
                "The referenced handoff file no longer exists, so treat any older handoffs as stale unless the user explicitly tells you otherwise.",
            ].join("\n");
            return state.startupHandoffContext;
        }
        throw error;
    }

    const dirtyResult = await runCommandImpl("git", ["status", "--short"], state.cwd);
    const dirtySummary = dirtyResult.ok
        ? dirtyResult.stdout
            ? "dirty"
            : "clean"
        : "unknown";

    const staleReasons = [];
    if (state.startupHandoffHeadSha && state.currentHeadSha && state.startupHandoffHeadSha !== state.currentHeadSha) {
        staleReasons.push(
            `handoff HEAD ${state.startupHandoffHeadSha} does not match current HEAD ${state.currentHeadSha}`,
        );
    }

    if (dirtyResult.ok && dirtyResult.stdout) {
        staleReasons.push("the working tree already has uncommitted changes at session start");
    }

    const statusLine = staleReasons.length
        ? `STALE/CAUTION - ${staleReasons.join("; ")}`
        : "CURRENT - this is the intended baton-pass handoff for this session.";

    state.startupHandoffContextLoaded = true;
    state.startupHandoffContext = [
        "Authoritative chained handoff for this session:",
        `- Path: ${promptPath}`,
        `- Intended stage: ${state.stage}`,
        `- Chunk: ${state.chunkNumber}`,
        `- Handoff source HEAD: ${state.startupHandoffHeadSha || "unknown"}`,
        `- Current HEAD at startup: ${state.currentHeadSha || "unknown"}`,
        `- Working tree at startup: ${dirtySummary}`,
        `- Status: ${statusLine}`,
        "Ignore older HANDOFF-*.md files unless the user explicitly tells you otherwise.",
        "",
        "```md",
        handoffText,
        "```",
    ].join("\n");

    return state.startupHandoffContext;
}

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { buildStartupHandoffContext } from "../src/handoff-context.mjs";
import { createState } from "../src/state.mjs";

function createHandoffContextState(overrides = {}) {
    const cwd = path.resolve("chain-handoff-startup-context-workspace");
    return Object.assign(createState("session-1", cwd), {
        stage: "review",
        chunkNumber: 3,
        startupHandoffPath: path.join(cwd, ".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md"),
        startupHandoffHeadSha: "deadbeef",
        currentHeadSha: "deadbeef",
        ...overrides,
    });
}

test("buildStartupHandoffContext returns null when no startup handoff path exists", async () => {
    const state = createHandoffContextState({ startupHandoffPath: null });

    const result = await buildStartupHandoffContext(state, {
        refreshGitStateImpl: async () => {
            throw new Error("refreshGitState should not run without a startup handoff path");
        },
    });

    assert.equal(result, null);
    assert.equal(state.startupHandoffContextLoaded, false);
});

test("buildStartupHandoffContext reuses cached context without rereading the file", async () => {
    const state = createHandoffContextState({
        startupHandoffContextLoaded: true,
        startupHandoffContext: "cached startup handoff context",
    });

    const result = await buildStartupHandoffContext(state, {
        refreshGitStateImpl: async () => {
            throw new Error("refreshGitState should not run when the startup handoff context is cached");
        },
    });

    assert.equal(result, "cached startup handoff context");
});

test("buildStartupHandoffContext reports a missing startup handoff file and caches the warning", async () => {
    const state = createHandoffContextState();

    const result = await buildStartupHandoffContext(state, {
        refreshGitStateImpl: async () => {},
        readFileImpl: async () => {
            const error = new Error("missing");
            error.code = "ENOENT";
            throw error;
        },
    });

    assert.ok(result.includes("Authoritative chained handoff startup context could not be loaded."));
    assert.ok(result.includes("Expected handoff path: .github"));
    assert.ok(result.includes("The referenced handoff file no longer exists"));
    assert.equal(state.startupHandoffContextLoaded, true);
    assert.equal(state.startupHandoffContext, result);
});

test("buildStartupHandoffContext marks the startup handoff as current when HEAD matches and the tree is clean", async () => {
    const state = createHandoffContextState();

    const result = await buildStartupHandoffContext(state, {
        refreshGitStateImpl: async () => {},
        readFileImpl: async () => "# Fresh handoff\n- ready for review",
        runCommandImpl: async () => ({ ok: true, stdout: "" }),
    });

    assert.ok(result.includes("- Path: .github"));
    assert.ok(result.includes("- Intended stage: review"));
    assert.ok(result.includes("- Chunk: 3"));
    assert.ok(result.includes("- Handoff source HEAD: deadbeef"));
    assert.ok(result.includes("- Current HEAD at startup: deadbeef"));
    assert.ok(result.includes("- Working tree at startup: clean"));
    assert.ok(result.includes("- Status: CURRENT - this is the intended baton-pass handoff for this session."));
    assert.ok(result.includes("```md\n# Fresh handoff\n- ready for review\n```"));
    assert.equal(state.startupHandoffContextLoaded, true);
});

test("buildStartupHandoffContext marks the startup handoff as stale for HEAD mismatches and dirty trees", async () => {
    const state = createHandoffContextState({ currentHeadSha: "cafebabe" });

    const result = await buildStartupHandoffContext(state, {
        refreshGitStateImpl: async () => {},
        readFileImpl: async () => "# Potentially stale handoff",
        runCommandImpl: async () => ({ ok: true, stdout: " M extension.mjs" }),
    });

    assert.ok(
        result.includes(
            "- Status: STALE/CAUTION - handoff HEAD deadbeef does not match current HEAD cafebabe; the working tree already has uncommitted changes at session start",
        ),
    );
    assert.ok(result.includes("- Working tree at startup: dirty"));
});

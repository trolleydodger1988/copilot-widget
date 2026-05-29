import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { prepareWorktreeRuntime } from "../src/worktree-runtime.mjs";

test("prepareWorktreeRuntime provisions .env and .venv when shared artifacts exist", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-runtime-test-"));
    const sharedRepoRoot = path.join(tempRoot, "repo");
    const worktreePath = path.join(tempRoot, "repo.worktrees", "issue-84-fix-login-race");

    try {
        await mkdir(path.join(sharedRepoRoot, ".venv"), { recursive: true });
        await writeFile(path.join(sharedRepoRoot, ".env"), "CHAIN_MODE=1\n", "utf8");

        const symlinkCalls = [];
        const result = await prepareWorktreeRuntime(
            {
                sharedRepoRoot,
                cwd: sharedRepoRoot,
            },
            worktreePath,
            {
                symlinkImpl: async (sourcePath, targetPath, linkType) => {
                    symlinkCalls.push({ sourcePath, targetPath, linkType });
                },
                writeDebugLogImpl: () => {},
            },
        );

        assert.equal(result.ok, true);
        assert.deepEqual(
            result.artifacts.map((artifact) => artifact.status),
            ["linked", "linked"],
        );
        assert.equal(result.warnings.length, 0);
        assert.deepEqual(
            symlinkCalls.map((call) => call.linkType),
            ["file", "junction"],
        );
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test("prepareWorktreeRuntime falls back to copying .env when file symlinks are blocked", async () => {
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-runtime-test-"));
    const sharedRepoRoot = path.join(tempRoot, "repo");
    const worktreePath = path.join(tempRoot, "repo.worktrees", "issue-84-fix-login-race");

    try {
        await mkdir(sharedRepoRoot, { recursive: true });
        await writeFile(path.join(sharedRepoRoot, ".env"), "CHAIN_ENV=test\n", "utf8");

        const result = await prepareWorktreeRuntime(
            {
                sharedRepoRoot,
                cwd: sharedRepoRoot,
            },
            worktreePath,
            {
                symlinkImpl: async (_sourcePath, _targetPath, linkType) => {
                    if (linkType === "file") {
                        const error = new Error("symlink permission denied");
                        error.code = "EPERM";
                        throw error;
                    }
                },
                writeDebugLogImpl: () => {},
            },
        );

        assert.equal(result.ok, true);
        assert.equal(result.artifacts[0].artifact, ".env");
        assert.equal(result.artifacts[0].status, "copied");
        assert.equal(result.artifacts[1].status, "skipped-missing-source");

        const copiedEnv = await readFile(path.join(worktreePath, ".env"), "utf8");
        assert.equal(copiedEnv, "CHAIN_ENV=test\n");
    } finally {
        await rm(tempRoot, { recursive: true, force: true });
    }
});

test("prepareWorktreeRuntime validates required paths", async () => {
    const result = await prepareWorktreeRuntime(
        {
            sharedRepoRoot: "C:\\repo",
            cwd: "C:\\repo",
        },
        null,
        {
            writeDebugLogImpl: () => {},
        },
    );

    assert.equal(result.ok, false);
    assert.match(result.error, /worktree path is missing/i);
});
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { HANDOFF_DIRECTORY } from "../src/constants.mjs";
import {
    findNewestHandoffSince,
    initializeGitState,
    listGitWorktrees,
    parseGitWorktreeList,
    refreshGitState,
    runCommand,
} from "../src/git.mjs";

async function expectOk(result) {
    assert.equal(result.ok, true, result.stderr || result.error || "command failed");
    return result;
}

async function initializeRepo(cwd) {
    await expectOk(await runCommand("git", ["init"], cwd));
    await expectOk(await runCommand("git", ["config", "user.email", "chain-handoff-tests@example.com"], cwd));
    await expectOk(await runCommand("git", ["config", "user.name", "Chain Handoff Tests"], cwd));
    await writeFile(path.join(cwd, "README.md"), "initial\n", "utf8");
    await expectOk(await runCommand("git", ["add", "README.md"], cwd));
    await expectOk(await runCommand("git", ["commit", "-m", "initial"], cwd));
}

async function commitFile(cwd, fileName, contents, message) {
    await writeFile(path.join(cwd, fileName), contents, "utf8");
    await expectOk(await runCommand("git", ["add", fileName], cwd));
    await expectOk(await runCommand("git", ["commit", "-m", message], cwd));
}

test("runCommand returns trimmed stdout for successful commands", async () => {
    const result = await runCommand("node", ["-e", "process.stdout.write('ok\\n')"], process.cwd());

    assert.equal(result.ok, true);
    assert.equal(result.stdout, "ok");
    assert.equal(result.stderr, "");
    assert.equal(result.error, null);
});

test("parseGitWorktreeList parses porcelain output into structured entries", () => {
    const parsed = parseGitWorktreeList([
        "worktree C:/repo",
        "HEAD abc123",
        "branch refs/heads/main",
        "",
        "worktree C:/repo.worktrees/issue-84-fix-login-race",
        "HEAD def456",
        "branch refs/heads/issue/84-fix-login-race",
        "",
        "worktree C:/repo.worktrees/detached",
        "HEAD fedcba",
        "detached",
        "prunable gitdir file points to non-existent location",
        "",
    ].join("\n"));

    assert.deepEqual(parsed, [
        {
            worktreePath: path.normalize("C:/repo"),
            branchName: "main",
            headSha: "abc123",
            detached: false,
            prunable: false,
        },
        {
            worktreePath: path.normalize("C:/repo.worktrees/issue-84-fix-login-race"),
            branchName: "issue/84-fix-login-race",
            headSha: "def456",
            detached: false,
            prunable: false,
        },
        {
            worktreePath: path.normalize("C:/repo.worktrees/detached"),
            branchName: null,
            headSha: "fedcba",
            detached: true,
            prunable: true,
        },
    ]);
});

test("listGitWorktrees parses git worktree list porcelain output", async () => {
    const worktrees = await listGitWorktrees("C:/repo", {
        runCommandImpl: async () => ({
            ok: true,
            stdout: [
                "worktree C:/repo",
                "HEAD abc123",
                "branch refs/heads/main",
                "",
                "worktree C:/repo.worktrees/issue-84-fix-login-race",
                "HEAD def456",
                "branch refs/heads/issue/84-fix-login-race",
                "",
            ].join("\n"),
        }),
    });

    assert.deepEqual(worktrees, [
        {
            worktreePath: path.normalize("C:/repo"),
            branchName: "main",
            headSha: "abc123",
            detached: false,
            prunable: false,
        },
        {
            worktreePath: path.normalize("C:/repo.worktrees/issue-84-fix-login-race"),
            branchName: "issue/84-fix-login-race",
            headSha: "def456",
            detached: false,
            prunable: false,
        },
    ]);
});

test("findNewestHandoffSince returns the newest matching handoff file after a threshold", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-git-test-"));
    try {
        const handoffDir = path.join(tempDir, HANDOFF_DIRECTORY);
        await mkdir(handoffDir, { recursive: true });

        const olderPath = path.join(handoffDir, "HANDOFF-2026-05-18_10-00.md");
        const newerPath = path.join(handoffDir, "HANDOFF-2026-05-18_10-01.md");
        const ignoredPath = path.join(handoffDir, "notes.md");
        await writeFile(olderPath, "older\n", "utf8");
        await writeFile(newerPath, "newer\n", "utf8");
        await writeFile(ignoredPath, "ignored\n", "utf8");

        const olderTime = new Date(Date.now() - 10_000);
        const newerTime = new Date(Date.now() - 1_000);
        await utimes(olderPath, olderTime, olderTime);
        await utimes(newerPath, newerTime, newerTime);

        const newest = await findNewestHandoffSince({ cwd: tempDir }, olderTime.getTime() - 1);
        const noneAfterNewer = await findNewestHandoffSince({ cwd: tempDir }, Date.now() + 1_000);

        assert.equal(newest?.path, newerPath);
        assert.ok((newest?.mtimeMs ?? 0) >= newerTime.getTime());
        assert.equal(noneAfterNewer, null);
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test("findNewestHandoffSince treats lowercase handoff filenames as Windows-only matches", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-git-test-"));
    try {
        const handoffDir = path.join(tempDir, HANDOFF_DIRECTORY);
        await mkdir(handoffDir, { recursive: true });

        const lowercasePath = path.join(handoffDir, "handoff-2026-05-18_10-02.md");
        await writeFile(lowercasePath, "lowercase\n", "utf8");

        const newest = await findNewestHandoffSince({ cwd: tempDir }, 0);
        const expectWindowsCaseInsensitive = process.platform === "win32";
        assert.equal(newest?.path ?? null, expectWindowsCaseInsensitive ? lowercasePath : null);
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test("initializeGitState captures initial HEAD and branch metadata", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-git-test-"));
    try {
        await initializeRepo(tempDir);
        const state = {
            cwd: tempDir,
            startHeadSha: null,
            currentHeadSha: null,
            branchName: null,
            commitDelta: 99,
        };

        await initializeGitState(state);

        assert.ok(state.startHeadSha);
        assert.equal(state.currentHeadSha, state.startHeadSha);
        assert.ok(state.branchName);
        assert.equal(state.commitDelta, 0);
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test("initializeGitState resolves the worktree root from nested directories", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-git-test-"));
    try {
        await initializeRepo(tempDir);
        const nestedDir = path.join(tempDir, "agent", "nested");
        await mkdir(nestedDir, { recursive: true });
        const state = {
            cwd: nestedDir,
            worktreePath: null,
            sharedRepoRoot: null,
            startHeadSha: null,
            currentHeadSha: null,
            branchName: null,
            commitDelta: 0,
        };

        await initializeGitState(state);

        assert.equal(state.worktreePath, tempDir);
        assert.equal(state.sharedRepoRoot, tempDir);
        assert.ok(state.startHeadSha);
        assert.equal(state.currentHeadSha, state.startHeadSha);
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test("refreshGitState updates commitDelta after new commits", async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-git-test-"));
    try {
        await initializeRepo(tempDir);
        const state = {
            cwd: tempDir,
            startHeadSha: null,
            currentHeadSha: null,
            branchName: null,
            commitDelta: 0,
        };

        await initializeGitState(state);
        const initialHead = state.currentHeadSha;

        await commitFile(tempDir, "notes.txt", "next\n", "second");
        await refreshGitState(state);

        assert.ok(state.currentHeadSha);
        assert.notEqual(state.currentHeadSha, initialHead);
        assert.equal(state.commitDelta, 1);
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

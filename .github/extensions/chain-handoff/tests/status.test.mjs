import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { collectChainStatuses } from "../src/status.mjs";
import { createState } from "../src/state.mjs";

async function createWorkspace() {
	const sharedRoot = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-status-test-"));
	const worktreePath = path.join(`${sharedRoot}.worktrees`, "issue-84-fix-login-race");
	await mkdir(worktreePath, { recursive: true });
	return {
		sharedRoot,
		worktreePath,
	};
}

function createControlState(sharedRoot) {
	const state = createState("control-session", sharedRoot);
	state.sharedRepoRoot = sharedRoot;
	state.worktreePath = sharedRoot;
	return state;
}

test("collectChainStatuses reports fresh launch state without requiring a handoff", async () => {
	const { sharedRoot, worktreePath } = await createWorkspace();
	try {
		const payload = await collectChainStatuses(createControlState(sharedRoot), { issues: [84] }, {
			readChainLedgerImpl: async () => ({
				version: 1,
				issues: {
					"84": {
						issueNumber: "84",
						issueTitle: "Fix login race",
						status: "launch",
						stage: "implement",
						branchName: "issue/84-fix-login-race",
						worktreePath,
						updatedAt: "2026-05-20T12:00:00.000Z",
					},
				},
			}),
		});

		assert.equal(payload.statuses.length, 1);
		assert.equal(payload.statuses[0].lifecycleStatus, "launch");
		assert.equal(payload.statuses[0].worktree.exists, true);
		assert.equal(payload.statuses[0].handoff.exists, null);
		assert.equal(payload.statuses[0].pullRequest.checked, false);
		assert.equal(payload.statuses[0].needsAttention, false);
	} finally {
		await rm(sharedRoot, { recursive: true, force: true });
		await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
	}
});

test("collectChainStatuses preserves blocked ledger reasons", async () => {
	const { sharedRoot, worktreePath } = await createWorkspace();
	try {
		const payload = await collectChainStatuses(createControlState(sharedRoot), { issues: [84] }, {
			readChainLedgerImpl: async () => ({
				version: 1,
				issues: {
					"84": {
						issueNumber: "84",
						status: "blocked",
						stage: "review",
						branchName: "issue/84-fix-login-race",
						worktreePath,
						reasonCode: "launch_failed",
						reasonMessage: "Windows Terminal could not be started.",
					},
				},
			}),
		});

		assert.equal(payload.statuses[0].lifecycleStatus, "blocked");
		assert.equal(payload.statuses[0].reasonCode, "launch_failed");
		assert.equal(payload.statuses[0].reasonMessage, "Windows Terminal could not be started.");
		assert.equal(payload.statuses[0].needsAttention, true);
	} finally {
		await rm(sharedRoot, { recursive: true, force: true });
		await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
	}
});

test("collectChainStatuses keeps completed chains out of the default attention view", async () => {
	const { sharedRoot, worktreePath } = await createWorkspace();
	try {
		const payload = await collectChainStatuses(createControlState(sharedRoot), {}, {
			readChainLedgerImpl: async () => ({
				version: 1,
				issues: {
					"84": {
						issueNumber: "84",
						status: "complete",
						stage: "release",
						branchName: "issue/84-fix-login-race",
						worktreePath,
						pullRequest: {
							number: 84,
							url: "https://example.test/pr/84",
						},
					},
				},
			}),
			findOpenPullRequestByBranchImpl: async () => ({
				ok: true,
				pullRequest: {
					number: 84,
					url: "https://example.test/pr/84",
				},
			}),
		});

		assert.equal(payload.view, "attention");
		assert.equal(payload.statuses.length, 0);
	} finally {
		await rm(sharedRoot, { recursive: true, force: true });
		await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
	}
});

test("collectChainStatuses marks missing worktrees as blocked via live enrichment", async () => {
	const sharedRoot = await mkdtemp(path.join(os.tmpdir(), "chain-handoff-status-test-"));
	try {
		const payload = await collectChainStatuses(createControlState(sharedRoot), { issues: [84] }, {
			readChainLedgerImpl: async () => ({
				version: 1,
				issues: {
					"84": {
						issueNumber: "84",
						status: "active",
						stage: "review",
						branchName: "issue/84-fix-login-race",
						worktreePath: path.join(`${sharedRoot}.worktrees`, "issue-84-fix-login-race"),
					},
				},
			}),
		});

		assert.equal(payload.statuses[0].lifecycleStatus, "blocked");
		assert.equal(payload.statuses[0].reasonCode, "missing_worktree");
		assert.equal(payload.statuses[0].needsAttention, true);
	} finally {
		await rm(sharedRoot, { recursive: true, force: true });
		await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
	}
});

test("collectChainStatuses marks missing handoffs as blocked via live enrichment", async () => {
	const { sharedRoot, worktreePath } = await createWorkspace();
	try {
		const payload = await collectChainStatuses(createControlState(sharedRoot), { issues: [84] }, {
			readChainLedgerImpl: async () => ({
				version: 1,
				issues: {
					"84": {
						issueNumber: "84",
						status: "waiting",
						stage: "review",
						branchName: "issue/84-fix-login-race",
						worktreePath,
						handoffPath: path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-20_12-00.md"),
					},
				},
			}),
		});

		assert.equal(payload.statuses[0].lifecycleStatus, "blocked");
		assert.equal(payload.statuses[0].reasonCode, "missing_handoff");
		assert.equal(payload.statuses[0].needsAttention, true);
	} finally {
		await rm(sharedRoot, { recursive: true, force: true });
		await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
	}
});

test("collectChainStatuses enriches PR state and filters stopped chains with open PRs out of attention view", async () => {
	const { sharedRoot, worktreePath } = await createWorkspace();
	const handoffDirectory = path.join(worktreePath, ".github", "agents", "handoffs");
	await mkdir(handoffDirectory, { recursive: true });
	await writeFile(path.join(handoffDirectory, "HANDOFF-2026-05-20_12-00.md"), "handoff\n", "utf8");

	try {
		const payload = await collectChainStatuses(createControlState(sharedRoot), {}, {
			readChainLedgerImpl: async () => ({
				version: 1,
				issues: {
					"84": {
						issueNumber: "84",
						status: "stopped",
						stage: "review",
						branchName: "issue/84-fix-login-race",
						worktreePath,
						handoffPath: path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-20_12-00.md"),
					},
					"85": {
						issueNumber: "85",
						status: "release_pending",
						stage: "release",
						branchName: "issue/85-fix-pr-state",
						worktreePath,
					},
				},
			}),
			findOpenPullRequestByBranchImpl: async (_cwd, branchName) => {
				if (branchName === "issue/84-fix-login-race") {
					return {
						ok: true,
						pullRequest: {
							number: 84,
							url: "https://example.test/pr/84",
						},
					};
				}

				return {
					ok: true,
					pullRequest: null,
				};
			},
		});

		assert.equal(payload.statuses.length, 1);
		assert.equal(payload.statuses[0].issueNumber, "85");
		assert.equal(payload.statuses[0].pullRequest.checked, true);
		assert.equal(payload.statuses[0].pullRequest.pullRequest, null);
	} finally {
		await rm(sharedRoot, { recursive: true, force: true });
		await rm(`${sharedRoot}.worktrees`, { recursive: true, force: true });
	}
});

import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { CHAIN_LEDGER_FILE, HANDOFF_DIRECTORY } from "../src/constants.mjs";
import {
    buildChainContext,
    buildChainDirective,
    buildChainStartPrompt,
    buildHandoffRequestPrompt,
    buildLaunchSummary,
    buildOrchestratorContext,
    buildReviewVerdictReminderPrompt,
    buildSpawnPrompt,
} from "../src/prompt-builders.mjs";

function createPromptState(overrides = {}) {
    const cwd = path.resolve("chain-handoff-prompt-builder-workspace");
    return {
        cwd,
        issueNumber: "84",
        maxCommits: 5,
        currentDepth: 3,
        stage: "implement",
        chunkNumber: 2,
        reviewRound: 0,
        chainId: "chain-84",
        implementAgent: "coder",
        reviewAgent: "reviewer",
        releaseAgent: "chain-release",
        prBaseBranch: "feature/chain",
        handoffFilePath: path.join(cwd, ".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md"),
        handoffHeadSha: "deadbeef",
        transition: null,
        ...overrides,
    };
}

test("buildChainContext keeps implement-stage context wording stable", () => {
    const context = buildChainContext(createPromptState({ reviewRound: 2 }));

    assert.ok(context.includes("This chained session is working issue #84."));
    assert.ok(context.includes("The total coding commit budget for this issue is 5."));
    assert.ok(context.includes("The current authoritative chain state is stage=implement, chunk=2, review_round=2, depth=3, max=5."));
    assert.ok(
        context.includes(`Never create or edit ${path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE)} manually; CHAIN owns that file and persists it automatically.`),
    );
    assert.ok(context.includes("You are the implementer for chunk 2. This is review round 2 for the same chunk after reviewer feedback."));
});

test("buildChainContext keeps review-stage context wording stable", () => {
    const context = buildChainContext(createPromptState({ stage: "review" }));

    assert.ok(context.includes("You are the reviewer for chunk 2."));
    assert.ok(context.includes("Review the last coding chunk described in the injected handoff."));
    assert.ok(
        context.includes(
            "When your review is complete, call the chain_transition tool with verdict approved, changes_requested, or done and a concise summary before ending the session.",
        ),
    );
    assert.ok(
        context.includes(
            "After the verdict is recorded, the extension will request the review handoff automatically. If the verdict is done, it will then launch chain-release to finish the final PR wrap-up against feature/chain.",
        ),
    );
});

test("buildChainContext keeps release-stage context wording stable", () => {
    const context = buildChainContext(createPromptState({ stage: "release", prBaseBranch: "release/2026" }));

    assert.ok(context.includes("You are the release agent for chunk 2."));
    assert.ok(context.includes("Read the injected final review handoff before doing anything else."));
    assert.ok(context.includes("Do not modify source files or create another CHAIN handoff."));
    assert.ok(context.includes("Push the current branch and create or update a pull request against release/2026."));
});

test("buildChainDirective preserves token order and encoded metadata", () => {
    const state = createPromptState();
    const directive = buildChainDirective(state, {
        stage: "review",
        depth: 4,
        chunkNumber: 3,
        reviewRound: 1,
        reviewAgent: "reviewer-pro",
        prBaseBranch: "release/2026",
    });

    assert.equal(
        directive,
        `CHAIN issue=84 max=5 depth=4 stage=review chunk=3 review_round=1 chain=chain-84 implement_agent=coder review_agent=reviewer-pro release_agent=chain-release pr_base=release%2F2026 handoff=${encodeURIComponent(path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md"))} handoff_head=deadbeef`,
    );
});

test("buildHandoffRequestPrompt varies review handoff text by verdict", () => {
    const donePrompt = buildHandoffRequestPrompt(
        createPromptState({
            stage: "review",
            transition: { verdict: "done", summary: "Final review passed" },
            prBaseBranch: "main",
        }),
    );
    const approvedPrompt = buildHandoffRequestPrompt(
        createPromptState({
            stage: "review",
            transition: { verdict: "approved", summary: "Looks good" },
        }),
    );

    assert.ok(donePrompt.includes("The recorded review verdict is done."));
    assert.ok(donePrompt.includes("Summarize this review outcome clearly: Final review passed"));
    assert.ok(donePrompt.includes("CHAIN will launch chain-release automatically to finish the final branch wrap-up against main."));
    assert.ok(approvedPrompt.includes("The recorded review verdict is approved."));
    assert.ok(approvedPrompt.includes("Make the review handoff self-contained, include GitHub issue and PR details when available, and stop once the handoff file has been written."));
    assert.ok(!approvedPrompt.includes("CHAIN will launch chain-release automatically"));
});

test("buildReviewVerdictReminderPrompt and buildSpawnPrompt keep routing instructions stable", () => {
    const reminderPrompt = buildReviewVerdictReminderPrompt(createPromptState({ stage: "review" }));
    const reviewSpawnPrompt = buildSpawnPrompt(createPromptState(), {
        stage: "review",
        depth: 4,
        chunkNumber: 2,
        reviewRound: 0,
        implementAgent: "coder",
        reviewAgent: "reviewer",
        releaseAgent: "chain-release",
        prBaseBranch: "feature/chain",
    });
    const releaseSpawnPrompt = buildSpawnPrompt(createPromptState({ prBaseBranch: "main" }), {
        stage: "release",
        depth: 4,
        chunkNumber: 2,
        reviewRound: 0,
        implementAgent: "coder",
        reviewAgent: "reviewer",
        releaseAgent: "chain-release",
        prBaseBranch: "main",
    });

    assert.ok(reminderPrompt.includes("This review is for issue #84."));
    assert.ok(reminderPrompt.includes("call chain_transition now with verdict approved, changes_requested, or done before ending the session."));
    assert.ok(reviewSpawnPrompt.startsWith("CHAIN issue=84 max=5 depth=4 stage=review chunk=2 review_round=0"));
    assert.ok(reviewSpawnPrompt.includes(`Read ${path.join(".github", "agents", "handoffs", "HANDOFF-2026-05-18_10-00.md")} first.`));
    assert.ok(reviewSpawnPrompt.includes("You are the reviewer for chunk 2. Review only the last coding chunk from the injected handoff."));
    assert.ok(releaseSpawnPrompt.includes("You are the dedicated release agent. The final review already passed, so use the injected handoff as your authoritative release brief."));
    assert.ok(releaseSpawnPrompt.includes("Do not create another CHAIN handoff. Commit only if tracked release-wrap-up changes already exist, then push the current branch and create or update a pull request against main."));
});

test("buildChainStartPrompt, buildOrchestratorContext, and buildLaunchSummary describe the new launch flow", () => {
    const startPrompt = buildChainStartPrompt(createPromptState({ issueTitle: "Fix login race" }));
    const orchestratorContext = buildOrchestratorContext(
        createPromptState({ stage: "implement", cwd: "C:\\repo", sharedRepoRoot: "C:\\repo" }),
    );
    const launchSummary = buildLaunchSummary([
        {
            issueNumber: "84",
            issueTitle: "Fix login race",
            ok: true,
            stage: "implement",
            agent: "coder",
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            launchMethod: "wt.exe",
            resumed: false,
        },
    ]);

    assert.ok(startPrompt.startsWith("CHAIN issue=84 max=5 depth=3 stage=implement chunk=2 review_round=0"));
    assert.ok(startPrompt.includes("There is no authoritative handoff yet because this chain is starting from scratch."));
    assert.ok(orchestratorContext.includes("Use the chain_launch tool whenever the user wants to start or resume issue work in dedicated worktrees."));
    assert.ok(orchestratorContext.includes("Use the chain_status tool whenever the user wants to monitor existing issue chains or decide what needs attention next."));
    assert.ok(orchestratorContext.includes("Stay in the control plane and avoid directly editing source files from this session unless the user explicitly overrides that constraint."));
    assert.ok(orchestratorContext.includes("By default, issue worktrees live under C:\\repo.worktrees."));
    assert.ok(launchSummary.includes("CHAIN launch results:"));
    assert.ok(launchSummary.includes("started implement with coder on issue/84-fix-login-race"));
    assert.ok(!launchSummary.includes("("), "default launch should have no override notes");
});

test("buildLaunchSummary includes override notes for forceRelaunch and relaunchMode", () => {
    const forceOnlySummary = buildLaunchSummary([
        {
            issueNumber: "84",
            issueTitle: "Fix login race",
            ok: true,
            stage: "implement",
            agent: "coder",
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            launchMethod: "wt.exe",
            resumed: false,
            forceRelaunch: true,
        },
    ]);

    const modeOnlySummary = buildLaunchSummary([
        {
            issueNumber: "84",
            issueTitle: "Fix login race",
            ok: true,
            stage: "implement",
            agent: "coder",
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            launchMethod: "wt.exe-new-window",
            resumed: false,
            relaunchMode: "new_window",
        },
    ]);

    const bothSummary = buildLaunchSummary([
        {
            issueNumber: "84",
            issueTitle: "Fix login race",
            ok: true,
            stage: "implement",
            agent: "coder",
            branchName: "issue/84-fix-login-race",
            worktreePath: "C:\\repo.worktrees\\issue-84-fix-login-race",
            launchMethod: "wt.exe-new-window",
            resumed: false,
            forceRelaunch: true,
            relaunchMode: "new_window",
        },
    ]);

    assert.ok(forceOnlySummary.includes("(force_relaunch)"), "force-only summary should note force_relaunch");
    assert.ok(!forceOnlySummary.includes("relaunch_mode"), "force-only summary should not note relaunch_mode");

    assert.ok(modeOnlySummary.includes("(relaunch_mode=new_window)"), "mode-only summary should note relaunch_mode");
    assert.ok(!modeOnlySummary.includes("force_relaunch"), "mode-only summary should not note force_relaunch");

    assert.ok(bothSummary.includes("force_relaunch"), "combined summary should note force_relaunch");
    assert.ok(bothSummary.includes("relaunch_mode=new_window"), "combined summary should note relaunch_mode");
});

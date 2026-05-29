import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { DEFAULT_MAX_COMMITS } from "../src/constants.mjs";
import {
    extractIssueChainMetadata,
    normalizeAgentName,
    normalizeIssueNumber,
    normalizeStage,
    parseBooleanFlag,
    parseChainDirective,
    parseCommitBudget,
    parsePositiveInteger,
} from "../src/parser.mjs";
import {
    decodeMetadataValue,
    effectiveMaxCommits,
    isChainLedgerPath,
    isHandoffPath,
    quotePowerShell,
    resolveMetadataPath,
    resolveToolPath,
    sleep,
    toPromptPath,
} from "../src/utils.mjs";

test("parsePositiveInteger accepts zero and rejects invalid values", () => {
    assert.equal(parsePositiveInteger(null), null);
    assert.equal(parsePositiveInteger(""), null);
    assert.equal(parsePositiveInteger("0"), 0);
    assert.equal(parsePositiveInteger("12"), 12);
    assert.equal(parsePositiveInteger("-1"), null);
    assert.equal(parsePositiveInteger("abc"), null);
});

test("parseCommitBudget only accepts positive integers", () => {
    assert.equal(parseCommitBudget(null), null);
    assert.equal(parseCommitBudget("0"), null);
    assert.equal(parseCommitBudget(3), 3);
    assert.equal(parseCommitBudget("9"), 9);
});

test("parseBooleanFlag recognizes the supported truthy forms", () => {
    assert.equal(parseBooleanFlag(null), false);
    assert.equal(parseBooleanFlag(""), false);
    assert.equal(parseBooleanFlag("true"), true);
    assert.equal(parseBooleanFlag("YES"), true);
    assert.equal(parseBooleanFlag("on"), true);
    assert.equal(parseBooleanFlag("1"), true);
    assert.equal(parseBooleanFlag("false"), false);
});

test("normalizers preserve the current CHAIN scalar behavior", () => {
    assert.equal(normalizeIssueNumber("issue #84"), "84");
    assert.equal(normalizeIssueNumber("abc"), null);
    assert.equal(normalizeAgentName("  reviewer  "), "reviewer");
    assert.equal(normalizeAgentName("   "), null);
    assert.equal(normalizeStage("Implement"), "implement");
    assert.equal(normalizeStage("REVIEW"), "review");
    assert.equal(normalizeStage("release"), "release");
    assert.equal(normalizeStage("qa"), null);
});

test("parseChainDirective parses shorthand directives and decodes values", () => {
    const directive = parseChainDirective(
        "Please continue CHAIN issue=84 review-agent=reviewer pr_base=feature%2Fchain handoff=.github%5Cagents%5Chandoffs%5CHANDOFF-2026-05-16_21-48.md now",
    );

    assert.deepEqual(directive, {
        metadata: {
            issue: "84",
            review_agent: "reviewer",
            pr_base: "feature/chain",
            handoff: ".github\\agents\\handoffs\\HANDOFF-2026-05-16_21-48.md",
        },
        sanitizedPrompt: "Please continue now",
    });
});

test("parseChainDirective stops at the first invalid token and leaves the rest of the prompt intact", () => {
    const directive = parseChainDirective(
        "Please continue CHAIN issue=84 invalid-token review-agent=reviewer now",
    );

    assert.deepEqual(directive, {
        metadata: {
            issue: "84",
        },
        sanitizedPrompt: "Please continue invalid-token review-agent=reviewer now",
    });
});

test("parseChainDirective returns null when CHAIN metadata is absent", () => {
    assert.equal(parseChainDirective("Please just keep working."), null);
});

test("extractIssueChainMetadata reads issue body metadata and preserves its precedence over labels", () => {
    const metadata = extractIssueChainMetadata({
        body: [
            "Context before",
            "<!-- chain-meta",
            "max-commits: 5",
            "agent: body-agent",
            "review-agent: reviewer-pro",
            "pr-base: release/2026",
            "not-a-pair",
            "-->",
        ].join("\n"),
        labels: [{ name: "chain-max-9" }, { name: "chain-agent-label-agent" }],
    });

    assert.deepEqual(metadata, {
        max_commits: "5",
        agent: "body-agent",
        review_agent: "reviewer-pro",
        pr_base: "release/2026",
    });
});

test("extractIssueChainMetadata falls back to label-derived defaults", () => {
    const metadata = extractIssueChainMetadata({
        body: "No metadata block here",
        labels: ["chain-max-3", { name: "chain-agent-review-specialist" }, { name: "bug" }],
    });

    assert.deepEqual(metadata, {
        max_commits: "3",
        agent: "review-specialist",
    });
});

test("utility helpers keep path and encoding behavior stable", () => {
    const cwd = path.resolve("chain-handoff-test-workspace");
    const handoffPath = path.join(cwd, ".github", "agents", "handoffs", "HANDOFF-2026-05-16_21-48.md");
    const ledgerPath = path.join(cwd, ".github", "agents", "handoffs", "CHAIN-LEDGER.json");
    const casedHandoffPath = path.join(cwd, ".GITHUB", "AGENTS", "HANDOFFS", "handoff-2026-05-16_21-48.md");
    const casedLedgerPath = path.join(cwd, ".GITHUB", "AGENTS", "HANDOFFS", "chain-ledger.json");
    const insideFile = path.join(cwd, "src", "parser.mjs");
    const outsideFile = path.resolve(cwd, "..", "outside.mjs");

    assert.equal(toPromptPath(cwd, insideFile), path.join("src", "parser.mjs"));
    assert.equal(toPromptPath(cwd, outsideFile), outsideFile);
    assert.equal(quotePowerShell("it's chain time"), "'it''s chain time'");
    assert.equal(decodeMetadataValue("main%2Fbranch"), "main/branch");
    assert.equal(decodeMetadataValue("%E0%A4%A"), "%E0%A4%A");
    assert.equal(resolveMetadataPath(cwd, path.join("docs", "note.md")), path.join(cwd, "docs", "note.md"));
    assert.equal(resolveToolPath(cwd, path.join("docs", "note.md")), path.join(cwd, "docs", "note.md"));
    assert.equal(isChainLedgerPath(ledgerPath), true);
    assert.equal(isChainLedgerPath(handoffPath), false);
    assert.equal(isHandoffPath(handoffPath), true);
    assert.equal(isHandoffPath(path.join(cwd, ".github", "agents", "handoffs", "notes.md")), false);

    const expectWindowsCaseInsensitive = process.platform === "win32";
    assert.equal(isChainLedgerPath(casedLedgerPath), expectWindowsCaseInsensitive);
    assert.equal(isHandoffPath(casedHandoffPath), expectWindowsCaseInsensitive);
});

test("utility helpers keep defaults and sleep semantics", async () => {
    assert.equal(effectiveMaxCommits({}), DEFAULT_MAX_COMMITS);
    assert.equal(effectiveMaxCommits({ maxCommits: 7 }), 7);

    await assert.doesNotReject(async () => {
        await sleep(0);
    });
});
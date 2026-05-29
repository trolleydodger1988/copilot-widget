import { CHAIN_DIRECTIVE_RE } from "./constants.mjs";
import { decodeMetadataValue } from "./utils.mjs";

export function parsePositiveInteger(value) {
    if (value == null || value === "") {
        return null;
    }

    const parsed = Number.parseInt(String(value), 10);
    if (Number.isNaN(parsed) || parsed < 0) {
        return null;
    }

    return parsed;
}

export function parseCommitBudget(value) {
    const parsed = parsePositiveInteger(value);
    if (parsed == null || parsed <= 0) {
        return null;
    }

    return parsed;
}

export function parseBooleanFlag(value) {
    if (value == null || value === "") {
        return false;
    }

    const normalized = String(value).trim().toLowerCase();
    return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

export function normalizeIssueNumber(value) {
    if (!value) {
        return null;
    }

    const match = String(value).trim().match(/\d+/);
    return match ? match[0] : null;
}

export function normalizeAgentName(value) {
    if (!value) {
        return null;
    }

    const normalized = String(value).trim();
    return normalized || null;
}

export function normalizeStage(value) {
    if (!value) {
        return null;
    }

    const normalized = String(value).trim().toLowerCase();
    if (normalized === "implement" || normalized === "review" || normalized === "release") {
        return normalized;
    }

    return null;
}

export function parseChainDirective(prompt) {
    const match = CHAIN_DIRECTIVE_RE.exec(prompt);
    if (!match?.groups?.directive) {
        return null;
    }

    const directive = match.groups.directive;
    const rawDirective = directive.replace(/^\[/, "").replace(/\]$/, "").trim();
    const parts = rawDirective.split(/\s+/);
    const metadata = {};

    for (const token of parts.slice(1)) {
        const separatorIndex = token.indexOf("=");
        if (separatorIndex <= 0) {
            continue;
        }

        const key = token.slice(0, separatorIndex).trim().toLowerCase().replace(/-/g, "_");
        const value = decodeMetadataValue(token.slice(separatorIndex + 1).trim());
        if (key && value) {
            metadata[key] = value;
        }
    }

    const directiveOffset = match[0].lastIndexOf(directive);
    const start = match.index + directiveOffset;
    const end = start + directive.length;
    const sanitizedPrompt = `${prompt.slice(0, start)} ${prompt.slice(end)}`
        .replace(/\s+/g, " ")
        .trim();

    return {
        metadata,
        sanitizedPrompt,
    };
}

export function extractIssueChainMetadata(issueJson) {
    const metadata = {};
    const body = typeof issueJson?.body === "string" ? issueJson.body : "";
    const labelObjects = Array.isArray(issueJson?.labels) ? issueJson.labels : [];
    const labelNames = labelObjects
        .map((label) => {
            if (typeof label === "string") {
                return label;
            }
            if (label && typeof label.name === "string") {
                return label.name;
            }
            return "";
        })
        .filter(Boolean);

    const commentMatch = /<!--\s*chain-meta(?<block>[\s\S]*?)-->/i.exec(body);
    if (commentMatch?.groups?.block) {
        for (const rawLine of commentMatch.groups.block.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line) {
                continue;
            }

            const separatorIndex = line.indexOf(":");
            if (separatorIndex <= 0) {
                continue;
            }

            const key = line.slice(0, separatorIndex).trim().toLowerCase().replace(/-/g, "_");
            const value = line.slice(separatorIndex + 1).trim();
            if (key && value) {
                metadata[key] = value;
            }
        }
    }

    for (const labelName of labelNames) {
        const maxMatch = /^chain-max-(\d+)$/i.exec(labelName);
        if (maxMatch && metadata.max_commits == null && metadata.max == null) {
            metadata.max_commits = maxMatch[1];
        }

        const agentMatch = /^chain-agent-([a-z0-9_-]+)$/i.exec(labelName);
        if (agentMatch && metadata.agent == null) {
            metadata.agent = agentMatch[1];
        }
    }

    return metadata;
}
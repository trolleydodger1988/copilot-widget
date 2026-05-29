import path from "node:path";

import { CHAIN_LEDGER_FILE, DEFAULT_MAX_COMMITS, HANDOFF_DIRECTORY, HANDOFF_FILE_RE } from "./constants.mjs";

export function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

export function effectiveMaxCommits(state) {
    return state.maxCommits ?? DEFAULT_MAX_COMMITS;
}

export function toPromptPath(cwd, filePath) {
    if (!cwd || !filePath) {
        return filePath;
    }

    const relativePath = path.relative(cwd, filePath);
    if (!relativePath || relativePath.startsWith("..")) {
        return filePath;
    }

    return relativePath;
}

export function quotePowerShell(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
}

function normalizePathForComparison(filePath) {
    const normalizedPath = path.normalize(filePath);
    return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

const HANDOFF_FILE_RE_WINDOWS = new RegExp(HANDOFF_FILE_RE.source, "i");

export function isHandoffFileName(fileName) {
    if (!fileName || typeof fileName !== "string") {
        return false;
    }

    return (process.platform === "win32" ? HANDOFF_FILE_RE_WINDOWS : HANDOFF_FILE_RE).test(fileName);
}

export function isChainLedgerPath(filePath) {
    if (!filePath) {
        return false;
    }

    const normalizedPath = normalizePathForComparison(filePath);
    const expectedSuffix = normalizePathForComparison(path.join(HANDOFF_DIRECTORY, CHAIN_LEDGER_FILE));
    return normalizedPath.endsWith(expectedSuffix);
}

export function decodeMetadataValue(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function resolveMetadataPath(cwd, rawPath) {
    if (!rawPath) {
        return null;
    }

    if (path.isAbsolute(rawPath)) {
        return path.normalize(rawPath);
    }

    if (!cwd) {
        return path.normalize(rawPath);
    }

    return path.resolve(cwd, rawPath);
}

export function resolveToolPath(cwd, rawPath) {
    if (!rawPath || typeof rawPath !== "string") {
        return null;
    }

    if (path.isAbsolute(rawPath)) {
        return path.normalize(rawPath);
    }

    return path.resolve(cwd, rawPath);
}

export function isHandoffPath(filePath) {
    if (!filePath) {
        return false;
    }

    const normalizedPath = path.normalize(filePath);
    const comparablePath = normalizePathForComparison(normalizedPath);
    const expectedDirectory = `${normalizePathForComparison(HANDOFF_DIRECTORY)}${path.sep}`;
    return comparablePath.includes(expectedDirectory) && isHandoffFileName(path.basename(normalizedPath));
}

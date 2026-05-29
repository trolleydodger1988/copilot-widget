import { copyFile, mkdir, stat, symlink } from "node:fs/promises";
import path from "node:path";

import { writeDebugLog } from "./logger.mjs";

export const DEFAULT_WORKTREE_RUNTIME_ARTIFACTS = Object.freeze([
    {
        key: ".env",
        relativePath: ".env",
        type: "file",
        strategy: "symlink-copy",
    },
    {
        key: ".venv",
        relativePath: ".venv",
        type: "dir",
        strategy: "junction",
    },
]);

const LINK_PERMISSION_ERROR_CODES = new Set(["EPERM", "EACCES", "EINVAL", "UNKNOWN"]);

function normalizePathForComparison(targetPath) {
    const normalizedPath = path.normalize(targetPath);
    return process.platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

function isMissingPathError(error) {
    return error?.code === "ENOENT";
}

function isLinkPermissionError(error) {
    return LINK_PERMISSION_ERROR_CODES.has(error?.code);
}

async function pathExists(targetPath, statImpl = stat) {
    try {
        await statImpl(targetPath);
        return true;
    } catch (error) {
        if (isMissingPathError(error)) {
            return false;
        }

        throw error;
    }
}

async function provisionRuntimeArtifact(artifact, sharedRepoRoot, worktreePath, dependencies) {
    const {
        statImpl = stat,
        mkdirImpl = mkdir,
        symlinkImpl = symlink,
        copyFileImpl = copyFile,
    } = dependencies;

    const sourcePath = path.join(sharedRepoRoot, artifact.relativePath);
    const targetPath = path.join(worktreePath, artifact.relativePath);
    const result = {
        artifact: artifact.key,
        sourcePath,
        targetPath,
        status: "skipped",
        warning: null,
    };

    if (normalizePathForComparison(sourcePath) === normalizePathForComparison(targetPath)) {
        result.status = "skipped-same-path";
        return result;
    }

    if (!(await pathExists(sourcePath, statImpl))) {
        result.status = "skipped-missing-source";
        return result;
    }

    if (await pathExists(targetPath, statImpl)) {
        result.status = "skipped-existing-target";
        return result;
    }

    await mkdirImpl(path.dirname(targetPath), { recursive: true });

    if (artifact.strategy === "junction") {
        try {
            await symlinkImpl(sourcePath, targetPath, "junction");
            result.status = "linked";
            return result;
        } catch (error) {
            if (error?.code === "EEXIST" || (await pathExists(targetPath, statImpl))) {
                result.status = "skipped-existing-target";
                return result;
            }

            if (isLinkPermissionError(error)) {
                result.status = "skipped-link-permission";
                result.warning = `Could not link ${artifact.key} into the worktree (${error.message}).`;
                return result;
            }

            throw new Error(
                `Could not provision runtime artifact ${artifact.key} from ${sourcePath} to ${targetPath}: ${error.message}`,
            );
        }
    }

    try {
        await symlinkImpl(sourcePath, targetPath, artifact.type === "dir" ? "junction" : "file");
        result.status = "linked";
        return result;
    } catch (error) {
        if (error?.code === "EEXIST" || (await pathExists(targetPath, statImpl))) {
            result.status = "skipped-existing-target";
            return result;
        }

        if (!isLinkPermissionError(error) || artifact.type !== "file") {
            throw new Error(
                `Could not provision runtime artifact ${artifact.key} from ${sourcePath} to ${targetPath}: ${error.message}`,
            );
        }

        await copyFileImpl(sourcePath, targetPath);
        result.status = "copied";
        return result;
    }
}

export async function prepareWorktreeRuntime(controlState, worktreePath, options = {}) {
    const {
        sharedRepoRoot = controlState?.sharedRepoRoot ?? controlState?.worktreePath ?? controlState?.cwd,
        artifacts = DEFAULT_WORKTREE_RUNTIME_ARTIFACTS,
        writeDebugLogImpl = writeDebugLog,
    } = options;

    if (!worktreePath) {
        return {
            ok: false,
            error: "Could not prepare worktree runtime because the worktree path is missing.",
            artifacts: [],
            warnings: [],
        };
    }

    if (!sharedRepoRoot) {
        return {
            ok: false,
            error: "Could not prepare worktree runtime because the shared repository root is unknown.",
            artifacts: [],
            warnings: [],
        };
    }

    const artifactResults = [];
    const warnings = [];

    try {
        for (const artifact of artifacts) {
            const artifactResult = await provisionRuntimeArtifact(artifact, sharedRepoRoot, worktreePath, options);
            artifactResults.push(artifactResult);
            if (artifactResult.warning) {
                warnings.push(artifactResult.warning);
            }
        }
    } catch (error) {
        const failure = {
            ok: false,
            error: error.message,
            artifacts: artifactResults,
            warnings,
        };
        writeDebugLogImpl("worktree-runtime-prepare-error", {
            worktreePath,
            sharedRepoRoot,
            error: failure.error,
            artifacts: artifactResults,
            warnings,
        });
        return failure;
    }

    const success = {
        ok: true,
        artifacts: artifactResults,
        warnings,
    };

    writeDebugLogImpl("worktree-runtime-prepared", {
        worktreePath,
        sharedRepoRoot,
        artifacts: artifactResults,
        warnings,
    });

    return success;
}
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_COMMITS = 10;
export const DEFAULT_AGENT = "coder";
export const DEFAULT_REVIEW_AGENT = "reviewer";
export const DEFAULT_RELEASE_AGENT = "chain-release";
export const DEFAULT_PR_BASE = "main";
export const HANDOFF_DIRECTORY = path.join(".github", "agents", "handoffs");
export const CHAIN_LEDGER_FILE = "CHAIN-LEDGER.json";
export const HANDOFF_FILE_RE = /^HANDOFF-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.md$/;
export const HANDOFF_COMPLETE_RE = /implementation is considered complete pending review/i;
export const DEBUG_LOG_DIRECTORY = path.join(os.tmpdir(), "chain-handoff");
export const DEBUG_LOG_PATH = path.join(DEBUG_LOG_DIRECTORY, "extension-debug.jsonl");
export const REVIEW_VERDICT_REMINDER_MIN_SESSION_AGE_MS = 10000;
export const CHAIN_DIRECTIVE_RE =
    /(?:^|\s)(?<directive>(?:\[)?CHAIN(?:\s+[A-Za-z][\w-]*=\S+)*(?:\])?)(?=\s|$)/;
export const ALLOWED_END_REASONS = new Set(["complete", "user_exit"]);
export const STOP_END_REASONS = new Set(["abort", "error", "timeout"]);

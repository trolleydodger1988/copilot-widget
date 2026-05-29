import { appendFileSync, mkdirSync } from "node:fs";

import { DEBUG_LOG_DIRECTORY, DEBUG_LOG_PATH } from "./constants.mjs";

export function writeDebugLog(event, details = {}) {
    try {
        mkdirSync(DEBUG_LOG_DIRECTORY, { recursive: true });
        appendFileSync(
            DEBUG_LOG_PATH,
            `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...details })}\n`,
        );
    } catch {}
}

export async function logOnce(session, state, key, message, options = {}) {
    if (!session || state.loggedKeys.has(key)) {
        return;
    }

    state.loggedKeys.add(key);
    await session.log(message, options);
}

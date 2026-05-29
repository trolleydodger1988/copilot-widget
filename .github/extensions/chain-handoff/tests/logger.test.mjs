import assert from "node:assert/strict";
import test from "node:test";

import { logOnce } from "../src/logger.mjs";

test("logOnce skips missing sessions and only logs each key once", async () => {
    const state = { loggedKeys: new Set() };
    const calls = [];
    const session = {
        async log(message, options) {
            calls.push({ message, options });
        },
    };

    await logOnce(null, state, "missing-session", "ignored");
    await logOnce(session, state, "review-reminder", "First message", { level: "info" });
    await logOnce(session, state, "review-reminder", "Duplicate message", { level: "warning" });

    assert.deepEqual(calls, [{ message: "First message", options: { level: "info" } }]);
    assert.deepEqual([...state.loggedKeys], ["review-reminder"]);
});

test("logOnce allows distinct log keys for the same session state", async () => {
    const state = { loggedKeys: new Set() };
    const calls = [];
    const session = {
        async log(message, options) {
            calls.push({ message, options });
        },
    };

    await logOnce(session, state, "first", "First", { level: "info" });
    await logOnce(session, state, "second", "Second", { level: "warning" });

    assert.deepEqual(calls, [
        { message: "First", options: { level: "info" } },
        { message: "Second", options: { level: "warning" } },
    ]);
    assert.deepEqual([...state.loggedKeys], ["first", "second"]);
});

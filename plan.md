## Plan: Windows-first Copilot desk widget

Build a separate Windows-first project that uses the existing `copilot-tokens` CLI as its metrics engine, with a Python host daemon polling today-only totals and estimated cost, then pushing a compact JSON payload over Wi-Fi HTTP to a Waveshare ESP32-S3 running Arduino + LVGL v8 firmware. Keep v1 intentionally narrow: single screen, file-based config, adjustable 1-60 second refresh interval, and clean UI state boundaries so number animations can be added later without reworking the data path.

**Steps**
1. Phase 1 — freeze the v1 contract. Define the desktop-to-device payload around the metrics you selected: `totalTokens`, `estimatedCostUsd`, `window` (`today`), `generatedAt`, and a minimal health/error field so the device can distinguish valid data from backend failure. Explicitly exclude `daily_usage_pct`, `agent_status`, BLE/HID controls, touch navigation, multi-screen UI, and cross-platform support from v1.
2. Phase 1 — keep `copilot-tokens` unchanged for v1 integration. The separate project should invoke the existing CLI as a subprocess with `--json --costs --filter 0`, then parse the JSON output instead of depending on internal Node symbols. This avoids refactoring `c:\Users\harritx9\Dev\GitHub-Repos\kafumanto_copilot-tokens\copilot-tokens\src\index.js` before the widget is proven. *Blocks steps 3-6.*
3. Phase 2 — design the separate desktop project layout. Use a dedicated repo with a `backend/` folder for the Python daemon and a `firmware/` folder for PlatformIO firmware. Create it as a sibling repo to `copilot-tokens`, not as a parent repo wrapped around this existing clone. Open both folders in one VS Code multi-root workspace when you want them side-by-side. Put configuration in a PC-side config file with fields for CLI path, workspace/global storage overrides when needed, ESP32 IP/port, poll interval (validated to 1-60 seconds), and optional cache directory for pricing metadata. *Depends on 1-2.*
4. Phase 2 — implement the Python daemon plan. The daemon should: load config; validate it with Pydantic v2; invoke `copilot-tokens`; parse the JSON totals for today-only sessions; normalize cost handling when pricing is unavailable; and POST the compact payload to `http://<esp32-ip>/api/update_metrics`. Add both one-shot and loop modes so transport can be verified before the firmware UI is finished. *Depends on 3.*
5. Phase 2 — make refresh behavior adjustable without redesign. Use a validated integer interval from 1-60 seconds, default to a practical middle ground such as 30 seconds, and keep the polling loop separate from payload formatting so the cadence can change without touching parsing or transport logic. *Parallel with step 4 once config shape is fixed.*
6. Phase 2 — verify host-side integration before firmware work. First confirm the CLI command produces the expected JSON on your Windows machine. Then test the daemon against a mock HTTP receiver to confirm payload shape, cost-null behavior, today-only filtering, and failure handling. *Depends on 4-5.*
7. Phase 3 — scaffold the firmware using the Waveshare Arduino examples as the board-support reference. Base the setup on the Waveshare `Arduino-v3.3.5` example package, the documented LVGL v8.4.0 compatibility set, and board resources for the ESP32-S3 Touch AMOLED 2.16. Create a thin firmware architecture with separate concerns for board init, network server, metrics state, and UI rendering rather than copying a monolithic demo sketch. *Depends on 1 and can start after 3 while host work proceeds.*
8. Phase 3 — bring up the board hardware in the smallest possible slice. Initialize serial logging at 115200, connect to Wi-Fi using firmware constants, initialize the display/touch stack using the Waveshare-compatible Arduino/LVGL path, and render a static `Waiting for PC data...` screen. This proves the board support package and framebuffer path before any JSON handling. *Depends on 7.*
9. Phase 3 — add the firmware HTTP intake layer. Use `ESPAsyncWebServer` to expose `POST /api/update_metrics`, parse incoming JSON with `ArduinoJson`, validate required fields, and store them in a small shared metrics-state struct. Keep transport parsing separate from the LVGL screen code so future animation logic can subscribe to state changes instead of being coupled to HTTP handlers. *Depends on 8.*
10. Phase 3 — implement the single-screen UI for v1. Show total tokens, estimated cost (or `N/A` when unavailable), and last-updated status. Structure the UI update path around a stable state object and an `apply/update` boundary so you can later add your own “numbers going up” animations without rewriting the endpoint or the data model. *Depends on 9.*
11. Phase 4 — do end-to-end LAN bring-up on Windows. Put the PC and ESP32 on the same Wi-Fi network, set the device address in the backend config, run the daemon loop, and confirm the device updates on the selected interval. Prefer a DHCP reservation or other stable local addressing so the PC config file does not drift every reboot. *Depends on 6 and 10.*
12. Phase 4 — document the operating procedure for the separate project. Write concise setup docs for Windows: how to install or locate `copilot-tokens`, how to point the daemon at VS Code storage when autodetection is not enough, how to configure the ESP32 IP, how to flash the board, and how to verify that today-only totals and estimated costs are flowing correctly. *Depends on 11.*
13. Optional follow-on — once the widget proves useful, decide whether to upstream a small library/API export into `copilot-tokens` for cleaner non-CLI reuse. This is explicitly not required for v1. *After 1-12.*

**Relevant files**
- `c:\Users\harritx9\Dev\GitHub-Repos\kafumanto_copilot-tokens\copilot-tokens\src\index.js` — current metrics engine; reuse via CLI invocation (`--json --costs --filter 0`) instead of refactoring for v1.
- `c:\Users\harritx9\Dev\GitHub-Repos\kafumanto_copilot-tokens\copilot-tokens\bin\copilot-tokens` — stable executable entrypoint for subprocess integration.
- `c:\Users\harritx9\Dev\GitHub-Repos\kafumanto_copilot-tokens\copilot-tokens\README.md` — reference for current CLI flags and operational behavior.
- `c:\Users\harritx9\Dev\GitHub-Repos\kafumanto_copilot-tokens\copilot-tokens\docs\project_plan_arch.md` — reuse the host/device split, but adapt it from monorepo-in-this-repo to a separate companion project.
- `<new-widget-repo>\backend\main.py` — planned Python daemon entrypoint for polling and POSTing telemetry.
- `<new-widget-repo>\backend\config.py` or `<new-widget-repo>\backend\config.json` — planned PC-side configuration source for CLI path, interval, and ESP32 address.
- `<new-widget-repo>\backend\schemas\metrics.py` — planned Pydantic model for the device payload contract.
- `<new-widget-repo>\firmware\platformio.ini` — planned PlatformIO environments and dependency declarations for the Waveshare board.
- `<new-widget-repo>\firmware\include\lv_conf.h` — planned LVGL v8 configuration.
- `<new-widget-repo>\firmware\src\main.cpp` — planned firmware bootstrap, Wi-Fi, and loop orchestration.
- `<new-widget-repo>\firmware\src\ui_engine.cpp` and `<new-widget-repo>\firmware\src\ui_engine.h` — planned single-screen rendering layer with future animation hooks.
- `<new-widget-repo>\firmware\src\metrics_state.h` — planned state boundary between HTTP ingestion and UI updates.

**Verification**
1. On Windows, run the existing CLI manually with today-only JSON output and confirm the totals are the exact values you want the device to display.
2. Run the Python daemon in one-shot mode against a mock HTTP receiver and verify payload shape, null-cost behavior, and interval validation.
3. Flash the firmware and confirm serial output shows successful Wi-Fi join and HTTP endpoint startup.
4. Send a manual sample POST to the ESP32 endpoint and verify the screen updates before wiring in the real daemon.
5. Run the full daemon loop and confirm the screen updates repeatedly on the configured interval between 1 and 60 seconds.
6. Disconnect or misconfigure one side intentionally and confirm the device shows a sane stale/error state instead of freezing silently.

**Decisions**
- Transport: Wi-Fi HTTP POST to the ESP32.
- Host implementation: Python daemon that shells out to the existing `copilot-tokens` CLI.
- Metrics in scope for v1: total tokens and estimated cost only.
- Display window: today only.
- Firmware UX scope: single display screen only.
- Host platform: Windows only for v1.
- Repo boundary: build a separate companion project rather than expanding this repo directly.
- Consumption model: call the existing CLI and parse JSON output; no upstream library export required for v1.
- Config style: PC config file plus firmware constants.
- Refresh cadence: user-adjustable 1-60 seconds.
- Animation scope: preserve clean hooks/state boundaries, but animation implementation itself is user-owned and out of scope for v1.
- Deliberately excluded from v1: BLE, HID shortcuts, touch navigation, multi-screen UI, on-device provisioning, percentage/budget gauges, Copilot activity heuristics, and cross-platform host support.

**Further Considerations**
1. Prefer a stable device address (DHCP reservation or hostname) so the Windows config stays simple; dynamic discovery is avoidable scope for v1.
2. If estimated cost frequently comes back unavailable for unmatched models, show `N/A` on the device and keep tokens as the primary signal rather than inventing a fallback number.
3. If the separate project becomes durable, revisit an upstream `copilot-tokens` API export later to remove the subprocess boundary cleanly.

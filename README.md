# copilot-widget

Windows-first companion project for an ESP32-S3 desk widget that consumes metrics from the sibling `copilot-tokens` repository.

## Planned layout

- `backend/` — Python daemon that runs `copilot-tokens` and POSTs telemetry to the device
- `firmware/` — PlatformIO firmware for the Waveshare ESP32-S3 Touch AMOLED 2.16

Open `..\copilot-widget.code-workspace` to work on this repo and `copilot-tokens` side-by-side in VS Code.

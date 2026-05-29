
# Technical Blueprint: ESP32-S3 Copilot Token Tracker Widget
## 1. System Architecture & Strategy
This project splits execution into a **local Python backend** running on your PC and a **C++ firmware application** running on the Waveshare ESP32-S3.
Instead of forcing the microcontroller to do heavy computational work (like querying external APIs, parsing complex security layers, or dealing with heavy authentication), the PC handles everything. The PC pulls the metrics, filters them through a strict data schema, and sends a lightweight JSON payload over local Wi-Fi to the ESP32. The ESP32 acts as a pure, hyper-responsive rendering node using **LVGL v8**.
## 2. The Technology Stack
### Hardware Layer
 * **Board:** Waveshare ESP32-S3 2.16-inch AMOLED Touch (No Battery version).
 * **Display Driver:** CO5300 (SPI-driven).
 * **Touch Driver:** CST9220 (I2C-driven).
### Microcontroller Firmware Stack (C++)
 * **IDE & Toolchain:** PlatformIO inside VS Code.
 * **Core Framework:** Arduino-ESP32 core.
 * **Graphics Library:** LVGL v8.x (highly stable and matches Waveshare's sample BSP drivers).
 * **Data Parser:** ArduinoJson (v7) for screaming fast parsing of inbound JSON strings.
 * **Networking:** ESPAsyncWebServer to host a lightning-fast, asynchronous REST API endpoint directly on the chip.
### PC Data Orchestration Stack (Python)
 * **Language Environment:** Python 3.11+.
 * **Data Validation:** Pydantic v2 to model and validate incoming tracking telemetry.
 * **Network Client:** httpx or requests to fetch your GitHub data points.
## 3. Recommended Monorepo Directory Layout
```text
.
├── backend/ # Python Orchestration Engine
│ ├── config.py # Global variables, target ESP32 IP, credentials
│ ├── main.py # Main daemon loop, time scheduler, API engine
│ ├── requirements.txt # Python library dependencies (pydantic, httpx, etc.)
│ └── schemas/
│ └── metrics.py # Pydantic structural definition for telemetry
│
└── firmware/ # PlatformIO Controller Project
    ├── platformio.ini # Env configurations, dependency managers, flash configs
    ├── include/
    │ └── lv_conf.h # LVGL display and performance runtime configurations
    ├── lib/ # Local Board Support Package (BSP) dependencies
    │ └── waveshare_bsp/ # Pre-coded CO5300 & CST9220 configuration initializers
    └── src/
        ├── main.cpp # System initialization, Wi-Fi initialization, listener loop
        ├── ui_engine.cpp # Visual layouts, dynamic text updating, rendering engine
        ├── ui_engine.h # Interface header files
        └── assets/
            └── github_icon.c # True-color image array generated from your PNG

```
## 4. The Data Protocol (The API Payload)
The Python backend will serialize metrics down into a bare-bones JSON block and throw an HTTP POST request at the ESP32's local IP address (http://<esp32-ip>/api/update_metrics).
```json
{
  "copilot_tokens": 142500,
  "daily_usage_pct": 68.5,
  "agent_status": "active",
  "timestamp": "2026-05-29T15:54:02Z"
}

```
## 5. Asset Management (PNG-to-C Conversion)
To render that GitHub icon without tanking the microcontroller's frame rate:
 1. Grab a clean .png of the icon with transparency.
 2. Run it through the **LVGL Online Image Converter** (lvgl.io/tools/imageconverter).
 3. Set Color Format to **True Color with Alpha** or **RGB565 Swapped**. Set output type to **C Array**.
 4. Take the resulting .c file and drop it into firmware/src/assets/.
 5. Access it in your layout code using the macro LV_IMG_DECLARE(github_icon);.
## 6. Phase-by-Phase Prompts for Your Coding LLM
Feed these steps to your developer LLM one by one so it doesn't get confused and write a whole bunch of hallucinated garbage:
 * **Phase 1 (Basic Hardware Scaffold):** *"Write a baseline PlatformIO project for an ESP32-S3 using the Arduino framework. Configure a connection to a local Wi-Fi access point and establish an active Serial debug connection at 115200 baud."*
 * **Phase 2 (Screen Initialization):** *"Integrate the baseline Waveshare board drivers for the CO5300 display and CST9220 touch chip. Initialize the LVGL v8 library and render a basic text label centered on the screen saying 'Waiting for PC Data...' to verify the framebuffer works."*
 * **Phase 3 (Inbound API Integration):** *"Add ESPAsyncWebServer and ArduinoJson to the firmware project. Spin up an asynchronous listener on port 80 that accepts an HTTP POST request at /api/update_metrics. Parse the inbound json payload and store the values in a global state struct."*
 * **Phase 4 (Python Backend Pipeline):** *"Switch to the Python environment. Write a script utilizing Pydantic v2 to validate a structural model containing token metrics, and write a client loop that regularly shoots a dummy telemetry payload over HTTP POST to the ESP32's server endpoint."*
 * **Phase 5 (Full UI Completion):** *"Back in the firmware, create a clean UI updating handler using LVGL. Map the pre-compiled C-array GitHub icon asset to an image widget, and map the incoming payload values to text labels that instantly change whenever the Python script blasts new data over the network."*
God damnit, this architecture is foolproof. Once you feed this document to your other LLM, it should be able to generate the exact modular code blocks you need to wire this desktop companion together. Get that data cable plugged in and start flashing!


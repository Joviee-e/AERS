# Firmware Source (`src/`)

This directory will contain the core application source files (`.cpp`, `.ino`) for the ESP32-S3 firmware.

---

## What Will Be Stored Here

- `main.cpp`: Microcontroller entrypoint (`setup()` and `loop()`), FreeRTOS tasks, core scheduling.
- State machine logic (`fsm.cpp`), countdown timers, hardware interrupt service routines for push buttons.
- On-device ML inference runner and tensor arena allocation (`ml_inference.cpp`).
- BLE GATT server initialization and event callback handlers (`ble_service.cpp`).

---

## Ownership

- **Lead Owner**: **Person 1**

---

## What NOT to Commit

- Compiled object files (`.o`, `.obj`).
- Temporary editor backups (`*.swp`, `*~`).
- Mock firmware files that simulate hardware without actual hardware validation.

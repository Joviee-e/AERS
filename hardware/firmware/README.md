# Embedded Firmware — ESP32-S3

This directory contains the firmware running directly on the on-vehicle ESP32-S3 microcontroller. The firmware handles high-speed sensor polling, on-device TinyML accident inference, secondary verification heuristics, the countdown/cancel finite state machine, peripheral alert controls (buzzer/LEDs), and BLE peripheral communication.

---

## 1. Responsibilities

- **Sensor Data Ingestion**: Poll the MPU6050 (accelerometer and gyroscope) at 50–100 Hz over I2C.
- **On-Device Inference**: Run the quantized TinyML model (TensorFlow Lite for Microcontrollers) using a sliding time-window buffer.
- **Secondary Verification**: Cross-verify detected anomalies against secondary metrics (e.g., severe tilt angle persisting > 1.5s and zero subsequent movement) to eliminate false positives like speed bumps or aggressive braking.
- **Alert & Countdown FSM**: Manage system states:
  - `STATE_NORMAL`: Standard riding telemetry monitoring.
  - `STATE_WARNING`: Potential anomaly observed, preliminary check.
  - `STATE_COUNTDOWN`: High-confidence impact detected. Activate audible buzzer cadence and flashing LEDs for a fixed grace period (e.g., 15 seconds).
  - `STATE_ACCIDENT`: Countdown expired without cancellation. Transmit confirmed accident signal via BLE.
  - `STATE_CANCELLED`: Push button pressed or BLE `CANCEL` command received. Clear alert state.
- **BLE Peripheral Service**: Broadcast status characteristics and listen for control commands from the rider's smartphone.

---

## 2. Directory Layout

- `src/`: Main C++ / Arduino firmware source code (`main.cpp`, state machine implementations).
- `include/`: Global configuration headers, state enumerations, pin mappings, and model weight headers.
- `lib/`: Modular drivers and peripheral wrappers (e.g., MPU6050 I2C wrapper, buzzer/LED controller, BLE server manager).

---

## 3. Subsystem Ownership

- **Lead Owner**: **Person 1** (Embedded Firmware & TinyML)
- **Collaborator**: Person 2 (Coordination on BLE GATT services, UUIDs, and packet structures)

---

## 4. What NOT to Commit

- Build outputs: `.pio/`, `build/`, `.espressif/`, `*.bin`, `*.elf`, `*.hex`.
- Secret keys or hardcoded Wi-Fi/cloud credentials (keep firmware production-ready and agnostic).
- Heavy non-firmware assets.

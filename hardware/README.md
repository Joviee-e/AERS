# Hardware Subsystem — AERS

This directory contains hardware specifications, bills of materials (BOM), pinout documentation, wiring schematics, and component unit tests for the AERS on-vehicle hardware module.

---

## 1. Hardware Concept & Bill of Materials

The current prototype hardware is built with the following components:

- **Microcontroller**: ESP32-S3 Development Board (HW678 variant, dual-core Xtensa LX7, 2.4 GHz Wi-Fi & BLE 5.0).
- **IMU Sensor**: MPU6050 (GY-521 breakout board, 3-axis accelerometer + 3-axis gyroscope via I2C).
- **Audio Feedback**: 5V / 3.3V Active Buzzer for acoustic countdown alerting and state transitions.
- **Visual Feedback**: LEDs (Red for Alert/Countdown, Green for Normal/Ready, Blue/Yellow for BLE status).
- **Current-Limiting Resistors**:
  - `220Ω` resistors (for LED current limiting).
  - `1kΩ` resistors (for signal protection/dividers if needed).
  - `10kΩ` resistors (for pull-up/pull-down on push buttons and I2C lines if required).
- **User Input**: Tactile Push Buttons (for hardware manual countdown CANCEL / emergency test).
- **Prototyping & Connections**: Breadboards and premium male-to-male / male-to-female jumper wires.

> [!IMPORTANT]
> **Pin Verification Notice**:
> The exact I2C GPIO pins must be verified against the actual HW678 ESP32-S3 board before wiring. While default ESP32-S3 I2C pins are often GPIO 8 (SDA) and GPIO 9 (SCL), or GPIO 4 (SDA) and GPIO 5 (SCL), board-specific silk-screen labels and ESP-IDF/Arduino board pin definitions must be confirmed using an I2C scanner sketch.

---

## 2. Directory Layout

- `firmware/`: ESP32-S3 firmware source code, platform configurations, header definitions, and peripheral libraries.
- `wiring/`: Breadboard connection diagrams, pinout mapping tables, and hardware schematic references.
- `tests/`: Hardware component unit tests (I2C scanner, buzzer cadence test, button debouncing, LED blinkers).

---

## 3. Subsystem Ownership

- **Lead Owner**: **Person 1** (Embedded Firmware & Hardware Integration)
- **Collaborator**: Person 2 (Jointly testing BLE peripheral communication)

---

## 4. Repository Guidelines: What NOT to Commit

- Do **NOT** commit compiled binary artifacts (`.bin`, `.elf`, `.hex`, `.o`).
- Do **NOT** commit IDE or toolchain temporary files (`.pio/`, `.espressif/`, `build/`).
- Do **NOT** commit proprietary CAD software locks or unnecessary large binary assets.
- Do **NOT** commit unverified electrical designs or high-current wiring diagrams without team review.

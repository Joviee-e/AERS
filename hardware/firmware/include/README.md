# Firmware Include Headers (`include/`)

This directory will contain the header files (`.h`, `.hpp`) defining system configurations, pin assignments, and constants.

---

## What Will Be Stored Here

- `pin_config.h`: GPIO pin assignments for I2C (SDA, SCL), Buzzer, LEDs, and Buttons.
- `system_config.h`: Timing thresholds, sampling frequencies (50/100 Hz), countdown durations (e.g., 15s).
- `ble_protocol.h`: BLE service and characteristic UUIDs, message definitions, status enums.
- `model_data.h`: Quantized C-byte array containing trained TinyML neural network weights.

---

## Ownership

- **Lead Owner**: **Person 1**

---

## What NOT to Commit

- Hardcoded Wi-Fi passwords, private encryption keys, or API tokens.

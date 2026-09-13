# Firmware Libraries & Drivers (`lib/`)

This directory will contain modular hardware abstraction layers, sensor driver wrappers, and third-party or custom embedded libraries.

---

## What Will Be Stored Here

- Sensor driver abstractions (e.g., custom MPU6050 driver or wrappers over I2Cdevlib/Adafruit_MPU6050).
- Peripheral drivers (e.g., non-blocking buzzer pattern generator, software button debouncer).
- Circular buffer / sliding window data structures for IMU time-series buffering.

---

## Ownership

- **Lead Owner**: **Person 1**

---

## What NOT to Commit

- Library dependency caches downloaded automatically by PlatformIO (`.piolibdeps/`).
- Bloated third-party binary libraries without open source licenses.

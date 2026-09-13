# Hardware Unit Tests

This directory contains standalone test sketches and validation routines used to verify each physical component before integrating it into the core firmware.

---

## 1. Test Sketches to Store Here

1. **`i2c_scanner`**:
   - Scans the I2C bus across all standard addresses (`0x01` to `0x7F`).
   - Verifies the MPU6050 response at address `0x68` (AD0 pin pulled low) or `0x69` (AD0 pulled high).
   - Validates correct GPIO pin assignment on the HW678 ESP32-S3 board.
2. **`mpu6050_raw_stream`**:
   - Reads raw accelerometer (Ax, Ay, Az) and gyroscope (Gx, Gy, Gz) registers.
   - Tests sensitivity range settings (±2g, ±4g, ±8g, ±16g; ±250°/s to ±2000°/s).
3. **`buzzer_cadence_test`**:
   - Validates active buzzer operation at varying beeping cadences (slow warning beep vs rapid emergency countdown beep).
4. **`button_debounce_test`**:
   - Tests push button signal stability, interrupt triggering, and software debouncing.
5. **`led_status_test`**:
   - Cycles through all status LEDs to confirm proper resistance, brightness, and pin assignment.

---

## 2. Ownership

- **Lead Owner**: **Person 1**

---

## 3. What NOT to Commit

- Compiled binaries or temporary build caches.
- Scripts containing hardware-specific hacks not documented in the main schematics.

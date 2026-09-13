# Hardware Wiring & Pinout Specifications

This directory contains breadboard hookup diagrams, pin mapping charts, and electrical schematics for interconnecting the ESP32-S3 microcontroller with peripherals.

---

## 1. Pin Connection Mapping (Provisional Concept)

| Component | Component Pin | ESP32-S3 Pin | Notes |
|---|---|---|---|
| **MPU6050 (GY-521)** | VCC | 3.3V | Power supply (do not connect 5V if 3.3V logic) |
| | GND | GND | Common ground |
| | SCL | *To be verified* | Default I2C clock (e.g., GPIO 9 or GPIO 5) |
| | SDA | *To be verified* | Default I2C data (e.g., GPIO 8 or GPIO 4) |
| | INT | GPIO (Optional) | Hardware interrupt on motion (future enhancement) |
| **Active Buzzer** | Positive (+) | GPIO (PWM/Digital) | Controlled via NPN transistor or directly if low current |
| | Negative (-) | GND | Ground return |
| **Status LEDs** | Red Anode (+) | GPIO (Alert) | In series with 220Ω resistor to GND |
| | Green Anode (+)| GPIO (Normal) | In series with 220Ω resistor to GND |
| | Blue Anode (+) | GPIO (BLE) | In series with 220Ω resistor to GND |
| **Push Button** | Terminal A | GPIO (Cancel) | Pulled UP internally or with external 10kΩ resistor |
| | Terminal B | GND | Active LOW logic |

> [!WARNING]
> **I2C Pin Verification Requirement**:
> The exact I2C GPIO pins must be verified against the actual HW678 ESP32-S3 board before wiring. Because different ESP32-S3 board layouts route default hardware I2C to different pins (e.g., GPIO 4/5 vs GPIO 8/9 vs GPIO 17/18), Person 1 must run an I2C scanner sketch (`hardware/tests/`) to verify device ACK at address `0x68` (or `0x69`) before fixing pins in documentation.

---

## 2. Ownership

- **Lead Owner**: **Person 1**

---

## 3. What NOT to Commit

- Unverified wiring diagrams that risk short circuits.
- Very large raw CAD design suites; export lightweight SVG or PNG diagrams instead.

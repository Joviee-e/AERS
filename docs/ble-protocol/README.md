# BLE Communication Protocol Specification

> [!WARNING]
> **PROVISIONAL — MUST BE FINALIZED WITH PERSON 2**:
> This document represents a preliminary interface definition. The exact BLE GATT service architecture, UUIDs, message encoding, acknowledgements, and reconnection behavior must be jointly finalized by **Person 1** and **Person 2**.

---

## 1. Overview

The BLE link provides short-range wireless telemetry and bidirectional control between the ESP32-S3 microcontroller mounted on the motorcycle and the rider's companion smartphone.

- **ESP32-S3 Role**: BLE Peripheral (GATT Server)
- **Smartphone Role**: BLE Central (GATT Client)

---

## 2. Provisional Protocol Messages

### Downlink: ESP32 → Smartphone (Notifications / Indications)

The ESP32-S3 notifies the mobile application of internal state machine transitions:

| Message String | State Description | Mobile App Expected Reaction |
|---|---|---|
| `STATUS:NORMAL` | Nominal riding; no anomalies detected. | Maintain connection heartbeat; display green status icon. |
| `STATUS:WARNING` | Minor anomaly or tilt detected; verifying. | Prepare UI; brief audio chime. |
| `STATUS:COUNTDOWN` | Crash impact detected. Grace countdown active. | Pop full-screen countdown UI, sound siren, acquire GPS coordinates immediately. |
| `STATUS:ACCIDENT` | Countdown concluded without cancellation. | Post accident payload with GPS to Supabase immediately. |
| `STATUS:CANCELLED` | Alert cancelled via hardware button or BLE command. | Dismiss countdown UI; silence alarms; return to normal view. |

### Uplink: Smartphone → ESP32 (Write Requests / Commands)

The mobile phone transmits commands to the ESP32-S3:

| Command String | Description | ESP32 Expected Reaction |
|---|---|---|
| `CANCEL` | Rider pressed "I'M OK / CANCEL" in the phone UI. | Abort countdown immediately, silence buzzer, reset state machine to `STATUS:NORMAL`, emit `STATUS:CANCELLED`. |
| `STATUS?` | Mobile app querying current hardware state. | Respond immediately with current status (e.g., `STATUS:NORMAL`). |
| `PING` | Connection liveness probe. | Respond with `PONG` or current status to verify link integrity. |

---

## 3. Items Requiring Joint Finalization (Person 1 & Person 2)

The following architectural and implementation details must be formally agreed upon by **Person 1** and **Person 2**:

1. **BLE Device Advertising Name**:
   - Proposed placeholder: `AERS-Device` or `AERS-CrashSensor`.
2. **Service UUID**:
   - Standard 128-bit custom UUID to be designated (e.g., `4fafc201-1fb5-459e-8fcc-c5c9c331914b`).
3. **Characteristic UUIDs**:
   - Status Characteristic (Read / Notify): `...-0001`
   - Command Characteristic (Write with Response / Write without Response): `...-0002`
4. **Message Format & Serialization**:
   - String ASCII vs. Binary Byte-Enum (e.g., `0x01 = NORMAL`, `0x02 = WARNING`, `0x03 = COUNTDOWN`, etc.).
5. **Acknowledgement & Handshake Behavior**:
   - Whether the ESP32 requires explicit ACK from the phone before locking in `STATUS:ACCIDENT`.
6. **Timeout & Disconnection Behavior**:
   - What happens if BLE disconnects while in `STATUS:COUNTDOWN` (e.g., auto-escalation vs local audible alert).

---

## 4. Ownership

- **Co-Leads**: **Person 1** (Firmware BLE Server) & **Person 2** (Mobile BLE Client)

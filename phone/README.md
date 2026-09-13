# Mobile Subsystem — Rider Companion Application

This directory contains the companion mobile application for the AERS system, acting as the bridge between the on-vehicle ESP32-S3 hardware and the cloud backend.

---

## 1. System Responsibilities

In the AERS prototype architecture, the rider's smartphone is responsible for:

1. **BLE Connection**:
   - Acts as a BLE Central device, establishing and maintaining an active connection with the ESP32-S3 peripheral upon ride initiation.
   - Monitors RSSI and handles automatic reconnection if signal drops.
2. **Receiving ESP32 Status**:
   - Subscribes to notifications on the ESP32 status characteristic.
   - Listens for transitions between `STATUS:NORMAL`, `STATUS:WARNING`, `STATUS:COUNTDOWN`, `STATUS:ACCIDENT`, and `STATUS:CANCELLED`.
3. **Sending Commands (Cancellation & Inquiries)**:
   - Emits commands such as `CANCEL`, `STATUS?`, and `PING` back to the ESP32-S3.
4. **Location Sensing (GPS)**:
   - Polls high-accuracy GPS coordinates (latitude, longitude, altitude, accuracy) immediately upon entering the `COUNTDOWN` or `ACCIDENT` state.
5. **Internet / Backend Communication**:
   - Acts as the cellular data gateway over HTTPS, transmitting structured emergency payloads to Supabase.
6. **Rider User Interface**:
   - Visual dashboard indicating hardware connection status and battery/sensor health.
   - High-visibility full-screen countdown screen with audible alarms and a large "I'M OK / CANCEL" touch button.
   - Configuration UI for managing emergency contact numbers and medical profile info.

---

## 2. Directory Layout

- `app/`: Mobile application source code (Flutter, React Native, or Native Android).
- `docs/`: UI wireframes, flowcharts, BLE state machine diagrams, and user journey maps.

---

## 3. Subsystem Ownership

- **Lead Owner**: **Person 2** (Mobile Application & BLE Integration)
- **Collaborator**: Person 1 (BLE protocol synchronization) and Person 3 (Supabase API integration)

---

## 4. What NOT to Commit

- Android keystore files (`*.keystore`, `*.jks`).
- iOS signing certificates, provisioning profiles, or developer keys.
- Production `google-services.json` or `GoogleService-Info.plist` with real API keys.
- Build caches and output binaries (`.gradle/`, `build/`, `*.apk`, `*.aab`, `DerivedData/`, `Pods/`).

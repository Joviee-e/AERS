# Testing & Verification Protocols

This directory contains test strategies, simulation procedures, and integration test protocols for the AERS platform.

---

## 1. Multi-Stage Testing Strategy

Testing is conducted in four progressive phases:

```
[ Phase 1: Hardware Component Tests ]
  ├── I2C scanner, MPU6050 calibration, buzzer cadence, button interrupts
  └── Lead: Person 1
        ↓
[ Phase 2: On-Device ML & Firmware FSM Tests ]
  ├── Simulated drop/tilt table experiments, threshold validation
  ├── Countdown timer accuracy, hardware button cancel behavior
  └── Lead: Person 1
        ↓
[ Phase 3: Mobile & BLE Integration Tests ]
  ├── BLE advertising, pairing, reconnection under range attenuation
  ├── Real-time notification latency, mobile UI cancellation responsiveness
  ├── GPS accuracy and lock speed under background state
  └── Leads: Person 1 & Person 2
        ↓
[ Phase 4: End-to-End Cloud & Dispatch Pipeline Tests ]
  ├── End-to-end incident triggering (Simulated crash -> BLE -> Phone -> Supabase -> n8n)
  ├── SMS delivery verification via sandbox telephony numbers
  ├── Automated voice call verification and TTS message articulation
  ├── Emergency dashboard real-time map plotting
  └── Leads: Person 3 & Person 4 (with Person 1 & 2)
```

---

## 2. Controlled Crash Simulation Protocol

To safely validate crash detection without physical vehicular collisions:
- **Tilt Bench Testing**: Rotate the sensor rig beyond 65° from vertical and observe state transition to `STATUS:WARNING` and `STATUS:COUNTDOWN`.
- **Drop Cushion Test**: Drop the hardware assembly from 0.5 meters onto a padded surface to create an acceleration shock vector ($> 3\text{G}$) followed by zero velocity.
- **Cancellation Verification**: Test physical push-button press within the 15-second grace window, verifying that no cloud alerts or SMS messages are dispatched.
- **Expiry Verification**: Allow the 15-second timer to elapse, confirming instantaneous transmission to the mobile app and subsequent cloud workflows.

---

## 3. Subsystem Ownership

- Maintained jointly by **Person 1**, **Person 2**, **Person 3**, and **Person 4**.

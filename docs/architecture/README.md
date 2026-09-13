# System Architecture Specifications

This document outlines the high-level system architecture, subsystem boundaries, and data flows of the Accident Emergency Response System (AERS).

---

## 1. System Block Diagram

```
+-------------------------------------------------------------------------+
|                          VEHICLE SUBSYSTEM                              |
|                                                                         |
|  +--------------------+             +--------------------------------+  |
|  |   MPU6050 (IMU)    |  I2C (50Hz) |          ESP32-S3              |  |
|  | Accel & Gyroscope  |------------>| - On-device TinyML Inference   |  |
|  +--------------------+             | - Secondary Verification       |  |
|                                     | - Countdown FSM (15s grace)    |  |
|  +--------------------+             | - Hardware Cancel Button       |  |
|  | Buzzer & LEDs      |<------------| - BLE Peripheral Server        |  |
|  +--------------------+             +--------------------------------+  |
+-----------------------------------------------------|-------------------+
                                                      | BLE (GATT)
                                                      v
+-------------------------------------------------------------------------+
|                           MOBILE SUBSYSTEM                              |
|                                                                         |
|  +-------------------------------------------------------------------+  |
|  |                        Rider Smartphone App                       |  |
|  | - BLE Central Client (Receives status, sends CANCEL)              |  |
|  | - High-accuracy GPS Polling (Lat, Long, Alt upon alert)           |  |
|  | - UI Countdown Display & Touch Cancellation                       |  |
|  | - Cellular Gateway (HTTPS / TLS)                                  |  |
|  +-------------------------------------------------------------------+  |
+-----------------------------------------------------|-------------------+
                                                      | HTTPS / REST API
                                                      v
+-------------------------------------------------------------------------+
|                           CLOUD BACKEND                                 |
|                                                                         |
|  +-------------------------------------------------------------------+  |
|  |                            Supabase                               |  |
|  | - PostgreSQL Database (Accident records, Riders, Contacts)        |  |
|  | - Row-Level Security (RLS)                                        |  |
|  | - Supabase Storage (Future crash photos/evidence)                 |  |
|  | - Database Webhook / Edge Function Trigger                        |  |
|  +-------------------------------------------------------------------+  |
+-----------------------------------------------------|-------------------+
                                                      | Webhook (JSON)
                                                      v
+-------------------------------------------------------------------------+
|                     EMERGENCY DISPATCH & DASHBOARD                      |
|                                                                         |
|  +------------------------------+     +------------------------------+  |
|  |             n8n              |     |     Emergency Dashboard      |  |
|  | - SMS Dispatch (Twilio)      |---->| - Real-time Incident Map     |  |
|  | - Automated Voice Call (TTS) |     | - Rider Medical Profile      |  |
|  | - Escalation & Retry Logic   |     | - Response Status Tracking   |  |
|  +------------------------------+     +------------------------------+  |
+-------------------------------------------------------------------------+
```

---

## 2. Integration Boundaries

### Boundary 1: ESP32 ↔ Rider Phone (BLE Communication)
- **Protocol**: Bluetooth Low Energy (BLE 5.0).
- **Role**: ESP32 is GATT Server (Peripheral); Phone is GATT Client (Central).
- **Characteristics**: Notifies status updates (`STATUS:NORMAL`, `STATUS:COUNTDOWN`, `STATUS:ACCIDENT`, etc.); accepts write commands (`CANCEL`, `STATUS?`, `PING`).

### Boundary 2: Phone ↔ Supabase ↔ n8n (Cloud Emergency Pipeline)
- **Phone to Supabase**: Authenticated HTTPS REST POST inserting into `accident_events`.
- **Supabase to n8n**: Database trigger fires an HTTP webhook payload to n8n.
- **n8n to Responders**: Telephony APIs (SMS / Voice) and live dashboard updates.

---

## 3. Subsystem Ownership

- Maintained jointly by **Person 1**, **Person 2**, **Person 3**, and **Person 4**.

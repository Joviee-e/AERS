# AERS — Accident Emergency Response System

> A smart two-wheeler accident detection and emergency response system using ESP32-S3, MPU6050, on-device machine learning, mobile GPS, Supabase, and n8n.

*Note: This project is an academic engineering mini-project prototype.*

---

## 1. Project Overview

The **Accident Emergency Response System (AERS)** is designed to minimize emergency response time during motorcycle and two-wheeler accidents. High casualty rates in two-wheeler collisions are frequently exacerbated by delayed medical assistance caused by incapacitated riders unable to call for help.

AERS tackles this challenge by combining on-device edge intelligence with mobile communication:
- An **on-vehicle hardware module** continuously monitors movement dynamics using an inertial measurement unit (IMU) and an embedded microcontroller.
- A **lightweight machine learning model running on the ESP32-S3** detects anomalous impact and tilt events in real time without relying on cloud connectivity.
- A **multi-stage verification and countdown mechanism** prevents false alarms by allowing the rider to cancel alerts via a physical push button or mobile interface.
- If uncancelled, the system leverages the rider's smartphone via **Bluetooth Low Energy (BLE)** to capture real-time GPS coordinates and transmit the emergency payload over cellular data to **Supabase**.
- Cloud orchestration powered by **n8n** automatically triggers emergency workflows, dispatching immediate SMS alerts, automated voice phone calls to emergency contacts, and updating a real-time responder dashboard.

---

## 2. System Architecture

### Architectural Flow

```
MPU6050 (6-Axis IMU)
  ↓ [I2C raw sensor data]
ESP32-S3 (On-Vehicle Microcontroller)
  ↓
On-Device ML (Edge Inference)
  ↓
Secondary Verification (Tilt / Zero-Movement Confirmation)
  ↓
Countdown / Cancel (Buzzer + LED + Physical/App Cancel Button)
  ↓ [BLE Notification]
Mobile App (Rider's Smartphone)
  ↓ [GPS Coordinates + Cellular Data via HTTPS]
Supabase (PostgreSQL, Auth & Storage)
  ↓ [Database Webhook / Edge Function]
n8n (Workflow Orchestration)
  ↓
Emergency Notifications (SMS + Automated Voice Calls) & Emergency Dashboard
```

### Main Integration Boundaries

1. **ESP32 ↔ Phone (`BLE Communication`)**:
   - The ESP32 acts as a BLE peripheral advertising device state (`STATUS:NORMAL`, `STATUS:WARNING`, `STATUS:COUNTDOWN`, `STATUS:ACCIDENT`, `STATUS:CANCELLED`).
   - The phone connects as a central client, monitors countdowns, and can issue a `CANCEL` or status inquiry back to the ESP32.
2. **Phone ↔ Supabase ↔ n8n (`Cloud & Dispatch Pipeline`)**:
   - The phone ingests BLE alerts, grabs high-precision GPS coordinates, and publishes the incident payload securely to Supabase.
   - Supabase persists the event with Row-Level Security (RLS) and triggers an n8n webhook to execute multi-channel alerts (SMS, automated voice calls, and dashboard push).

### Fundamental Architectural Rules

1. **Primary accident detection ML runs ON THE ESP32**: Inference is strictly local; the edge microcontroller does not depend on cloud latency or network availability to detect a crash.
2. **ML training happens offline**: Dataset preprocessing, model architecture design, and training take place on Google Colab or a local workstation. The trained model is quantized and converted to C arrays (TensorFlow Lite for Microcontrollers) for flashing.
3. **Supabase does NOT run the accident detection ML**: Supabase functions strictly as the relational database, authentication provider, storage repository, and webhook trigger.
4. **The phone provides GPS and internet connectivity in the prototype**: Dedicated onboard GPS and GSM/LTE modules are omitted to minimize hardware cost and complexity during initial prototyping.
5. **Camera is optional/later**: A camera module (ESP32-CAM or SPI camera) will be integrated in future phases solely for accident scene evidence and visual context, **not** for primary accident detection.
6. **Dedicated GPS/GSM hardware is NOT part of the current prototype**: All telemetry transport and geolocations originate from the rider's paired smartphone.
7. **Camera and microSD integration will be added later**: MicroSD card blackbox logging and image capture will follow initial end-to-end validation.
8. **No fake implementations or simulated hardware**: Code and interfaces must represent verified hardware connections and real implementations.

---

## 3. Main Components

| Component | Technology / Platform | Description |
|---|---|---|
| **Vehicle Hardware** | ESP32-S3, MPU6050, Buzzer, LEDs, Buttons | Senses motion, executes on-device inference, signals audio/visual warnings, provides hardware cancel button. |
| **Edge ML Engine** | TensorFlow Lite for Microcontrollers / TinyML | Evaluates 6-axis acceleration and gyroscope time windows for high-confidence crash detection. |
| **Mobile Application** | Flutter / React Native / Native Android | Maintains BLE connection, polls GPS coordinates upon accident trigger, presents rider countdown UI, acts as internet gateway. |
| **Backend & Storage** | Supabase (PostgreSQL, Edge Functions, RLS) | Stores rider profiles, emergency contacts, incident records, and evidence metadata with strict security. |
| **Notification Engine** | n8n | Automates SMS notifications, initiates automated voice calls with incident location, handles retry logic and status tracking. |
| **Responder Dashboard**| Web Dashboard (HTML/CSS/JS or Framework) | Live interface for emergency responders or family members displaying map coordinates and incident history. |

---

## 4. Repository Structure

```
AERS/
├── hardware/                  # Physical hardware schematics, firmware, and unit tests
│   ├── firmware/              # ESP32-S3 firmware codebase
│   │   ├── src/               # Firmware source files (.cpp, .ino)
│   │   ├── include/           # Header files (.h)
│   │   ├── lib/               # Custom drivers and peripheral wrappers
│   │   └── README.md          # Firmware architecture and build guidelines
│   ├── wiring/                # Pinout maps, breadboard diagrams, and schematics
│   │   └── README.md          # Pin definitions and wiring rules
│   ├── tests/                 # Unit tests (I2C scanner, buzzer, button debounce)
│   │   └── README.md          # Hardware test procedures
│   └── README.md              # Hardware bill of materials and overview
│
├── ml/                        # Machine learning development pipeline
│   ├── dataset/               # Sensor sample schemas, collection guidelines, data splits
│   │   └── README.md          # Data collection protocol
│   ├── notebooks/             # Jupyter & Google Colab exploration and training notebooks
│   │   └── README.md          # Notebook documentation and Colab run instructions
│   ├── training/              # Training scripts, hyperparameter configs, evaluation
│   │   └── README.md          # Training procedures
│   ├── models/                # Quantized model exports (.tflite, .h C-arrays)
│   │   └── README.md          # Model registry and metadata
│   └── README.md              # ML lifecycle, windowing, and deployment pipeline
│
├── phone/                     # Companion mobile smartphone application
│   ├── app/                   # Mobile app source code
│   │   └── README.md          # Mobile application setup and build instructions
│   ├── docs/                  # UI wireframes, flowcharts, and state specifications
│   │   └── README.md          # Mobile app documentation and UX flow
│   └── README.md              # Mobile gateway responsibilities and BLE integration
│
├── backend/                   # Cloud backend infrastructure (Supabase)
│   ├── supabase/              # Supabase CLI configuration and migrations
│   │   └── README.md          # Supabase setup guide
│   ├── database/              # SQL schemas, tables, views, and RLS security policies
│   │   └── README.md          # Database schema documentation
│   ├── functions/             # Supabase Edge Functions and webhook triggers
│   │   └── README.md          # Edge Functions guide
│   └── README.md              # Backend architecture and API responsibility
│
├── n8n/                       # Workflow automation engine
│   ├── workflows/             # Exported sanitized n8n workflow definitions (JSON)
│   │   └── README.md          # Workflow definitions and setup
│   └── README.md              # Alert orchestration, SMS/Call routing, and fallback logic
│
├── dashboard/                 # Emergency responder web dashboard
│   └── README.md              # Dashboard design, live map integration, and usage
│
├── docs/                      # Central engineering documentation
│   ├── architecture/          # In-depth architectural designs and block diagrams
│   │   └── README.md          # System architecture specifications
│   ├── api/                   # REST/Webhook schema specifications
│   │   └── README.md          # API endpoints and payload formats
│   ├── ble-protocol/          # BLE GATT service specifications and state machine
│   │   └── README.md          # BLE protocol specification (Provisional)
│   ├── database/              # Relational models and entity diagrams
│   │   └── README.md          # Data models and ER design
│   ├── testing/               # End-to-end testing plans and simulation scenarios
│   │   └── README.md          # System verification protocol
│   └── README.md              # Documentation directory index
│
├── .gitignore                 # Comprehensive repository exclusion rules
└── README.md                  # Project root README
```

---

## 5. Team Responsibilities

| Team Member | Domain | Core Responsibilities |
|---|---|---|
| **Person 1** | **Embedded Hardware & TinyML** | ESP32-S3 firmware, MPU6050 integration, buttons, LEDs, active buzzer, sensor data collection, ML model training & on-device deployment, accident detection logic, BLE peripheral implementation, hardware integration; camera and SD card integration in future phases. |
| **Person 2** | **Mobile Companion Application** | Mobile app development, BLE communication with ESP32-S3, phone GPS polling, cellular internet communication, rider user interface, countdown visualization, cancellation and status synchronization. |
| **Person 3** | **Cloud Backend & Database** | Supabase setup and management, PostgreSQL database schema design, rider/emergency contacts management, accident records tracking, future evidence storage, backend APIs / Edge Functions, Row-Level Security (RLS). |
| **Person 4** | **Automation & Emergency Ops** | n8n workflow implementation, emergency response automation, SMS alert dispatch, automated voice calls (IVR), retry and failure handling, emergency status tracking, emergency web dashboard. |

---

## 6. Development Status

| Milestone / Component | Status | Notes |
|---|---|---|
| **Repository Setup** | Completed | Initial clean directory structure and documentation initialized |
| **Hardware Procurement** | Completed | ESP32-S3, MPU6050, breadboards, resistors, buzzer, LEDs available |
| **Hardware Unit Testing** | In Progress | Component verification and I2C pin confirmation underway |
| **Sensor Data Collection**| Pending | Real-world riding vs impact/fall dataset collection to be initiated |
| **ML Model Training** | Pending | Data preprocessing, windowing, and TFLite model optimization |
| **ESP32 Firmware** | Pending | Core state machine, MPU6050 reader, and TinyML runtime |
| **Mobile Application** | Pending | BLE scanner, GPS integration, countdown screen |
| **Supabase Backend** | Pending | Database tables, RLS policies, and Edge Functions |
| **n8n Automation** | Pending | Webhook triggers, Twilio / SMS / Voice call workflows |
| **Emergency Dashboard** | Pending | Responder map interface and incident viewer |
| **Full End-to-End Integration** | Pending | Coordinated integration between ESP32, Phone, Cloud, and Alerting |
| **Camera Module Integration** | Future Extension | Optional accident scene capture for evidence context |
| **MicroSD Card Blackbox** | Future Extension | Onboard flight-recorder style high-rate telemetry logging |

---

## 7. Future Extensions

1. **Camera Module Integration (ESP32-CAM / SPI Camera)**:
   - Capture post-impact photos or short video loops.
   - Transmit imagery to Supabase Storage as accident evidence metadata to assess damage severity.
2. **MicroSD Card Blackbox Telemetry**:
   - Continuous cyclic logging of 6-axis IMU metrics at 100 Hz to an onboard SD card for post-incident crash forensics.
3. **Dedicated Onboard GPS & GSM/LTE Fallback**:
   - Secondary satellite positioning and SIM800L/A7670 cellular backup directly on the vehicle if the phone is thrown or battery depleted.
4. **Advanced Multi-Sensor Impact Fusion**:
   - Integrating force-sensitive resistors (FSRs) in the helmet/chassis and pressure sensors for multi-point impact confirmation.

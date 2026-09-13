# API & Payload Specifications

> [!WARNING]
> **PROVISIONAL SPECIFICATION**:
> The schema and API payload formats defined in this document are **PROVISIONAL**. **Person 3** will finalize the actual production database schema, Edge Function signatures, and REST/GraphQL endpoints.

---

## 1. Conceptual Accident Event Payload

When the companion mobile application detects that a countdown has concluded without cancellation (or receives `STATUS:ACCIDENT` from the ESP32), it transmits the following JSON payload to Supabase:

```json
{
  "event_id": "a8098c1a-f86e-11da-bd1a-00112444be1e",
  "rider_id": "b328a6f4-2c4d-4b8a-a45e-998811223344",
  "timestamp": "2026-09-14T10:30:00.000Z",
  "latitude": 12.971598,
  "longitude": 77.594566,
  "confidence": 0.94,
  "severity": "HIGH",
  "status": "DETECTED",
  "evidence_path": null,
  "created_at": "2026-09-14T10:30:02.120Z"
}
```

---

## 2. Field Definitions

| Field Name | Type | Description |
|---|---|---|
| `event_id` | `UUID` / `String` | Globally unique identifier generated for each accident occurrence. |
| `rider_id` | `UUID` / `String` | Foreign key reference pointing to the registered rider's profile. |
| `timestamp` | `ISO 8601 String` | Precise UTC time when the accident anomaly was initially triggered. |
| `latitude` | `Float` (Double) | WGS84 latitude coordinate acquired by the mobile phone GPS. |
| `longitude` | `Float` (Double) | WGS84 longitude coordinate acquired by the mobile phone GPS. |
| `confidence` | `Float` (0.00–1.00)| Probability confidence score output by the on-device TinyML model. |
| `severity` | `String` (Enum) | Qualitative crash severity: `LOW`, `MEDIUM`, `HIGH`, `CRITICAL`. |
| `status` | `String` (Enum) | Lifecycle state: `DETECTED`, `COUNTDOWN`, `CONFIRMED`, `CANCELLED`, `RESOLVED`. |
| `evidence_path`| `String` (Nullable) | URI path to post-accident camera imagery stored in Supabase Storage (null in current prototype). |
| `created_at` | `ISO 8601 String` | Server receipt timestamp in Supabase. |

---

## 3. n8n Inbound Webhook Payload Format

Supabase Edge Functions forward an enriched payload to n8n containing both incident specifics and emergency contact details:

```json
{
  "event": {
    "event_id": "a8098c1a-f86e-11da-bd1a-00112444be1e",
    "timestamp": "2026-09-14T10:30:00.000Z",
    "latitude": 12.971598,
    "longitude": 77.594566,
    "maps_url": "https://maps.google.com/?q=12.971598,77.594566",
    "severity": "HIGH",
    "confidence": 0.94
  },
  "rider": {
    "rider_id": "b328a6f4-2c4d-4b8a-a45e-998811223344",
    "full_name": "Alex Rider",
    "blood_type": "O+",
    "medical_notes": "No known allergies"
  },
  "emergency_contacts": [
    {
      "name": "Jane Rider",
      "relationship": "Spouse",
      "phone_number": "+919876543210",
      "priority": 1
    },
    {
      "name": "Robert Rider",
      "relationship": "Father",
      "phone_number": "+919876543211",
      "priority": 2
    }
  ]
}
```

---

## 4. Ownership

- **Lead Owner**: **Person 3** (Database & API design)
- **Collaborator**: Person 2 (Mobile submission client) and Person 4 (n8n ingestion)

---

## 5. What NOT to Commit

- Live Supabase API keys, bearer tokens, or real user phone numbers in documentation examples.

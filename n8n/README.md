# Emergency Automation Subsystem — n8n Workflows

This directory contains automated workflow definitions, webhook handlers, notification connectors, and telephony dispatch pipelines orchestrated using n8n.

---

## 1. System Responsibilities

n8n acts as the automated emergency dispatch engine for the AERS system:

1. **Receiving Inbound Accident Webhooks**:
   - Ingests validated accident event payloads from Supabase Edge Functions / webhooks containing rider details, GPS coordinates, and incident timestamp.
2. **Multi-Channel Emergency Notification Workflow**:
   - Dispatches instant **SMS alerts** with Google Maps location links to all registered emergency contacts.
   - Triggers **automated voice phone calls** (via Twilio Voice, IVR, or equivalent telephony API) reciting dynamic synthesized speech with rider name, accident notification, and precise location.
3. **Retry & Fallback Logic**:
   - Implements intelligent fallback handling: if an automated voice call is unanswered or fails, immediately retries or cascades to secondary emergency contacts and public emergency helpline integrations.
4. **Incident Status Tracking & Feedback**:
   - Updates Supabase with dispatch statuses (`SMS_SENT`, `CALL_DELIVERED`, `CALL_FAILED`, `CALL_BUSY`).
5. **Emergency Dashboard Integration**:
   - Pushes real-time alerts to the responder web dashboard via WebSockets or webhook endpoints to display active incidents on live maps.

---

## 2. Directory Layout

- `workflows/`: Exported, sanitized n8n workflow definitions in JSON format.

---

## 3. Subsystem Ownership

- **Lead Owner**: **Person 4** (Automation, Telephony & Emergency Ops)
- **Collaborator**: Person 3 (Supabase webhook coordination) and Person 4 (Dashboard synchronization)

---

## 4. What NOT to Commit (CRITICAL SECURITY RULES)

- **NEVER** commit n8n credentials or API keys (e.g., Twilio Account SID, Auth Token, SendGrid/SMS keys).
- Exported workflow JSON files **must have credentials sanitized/stripped** before committing.
- Personal phone numbers or private webhook tokens must never be hardcoded into workflow JSON files.

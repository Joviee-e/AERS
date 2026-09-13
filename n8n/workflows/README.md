# Sanitized Workflow Exports (`workflows/`)

This directory stores sanitized JSON export files of the n8n workflows.

---

## 1. Planned Workflows

1. `accident_dispatch_pipeline.json`:
   - Primary emergency workflow triggered by Supabase webhook.
   - Parses GPS coordinates, formats emergency SMS text, invokes Twilio SMS node.
   - Initiates Twilio automated voice call node with Text-to-Speech (TTS).
2. `retry_and_escalation_handler.json`:
   - Monitors call disposition callbacks.
   - If unanswered after $N$ rings, cascades to secondary emergency contacts.
3. `status_updater.json`:
   - Writes notification delivery receipts back into Supabase database.

---

## 2. Ownership

- **Lead Owner**: **Person 4**

---

## 3. What NOT to Commit (STRICT CREDENTIAL RULE)

- **Do NOT commit credentials in workflow JSON**: n8n embeds credentials by reference; ensure all credential reference IDs and secret parameters are stripped or set to dummy placeholders (`"dummy_credential"`) before committing.
- Personal phone numbers must be replaced with placeholder variables (`+1234567890`).

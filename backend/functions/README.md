# Supabase Edge Functions (`functions/`)

This directory will store serverless Edge Functions (TypeScript / Deno) deployed to Supabase.

---

## 1. Planned Functions

- `notify_emergency/`:
  - Receives database trigger payload upon new `accident_events` insertion.
  - Formats emergency details and issues an authenticated HTTP POST request to trigger the n8n automation webhook.
- `resolve_incident/`:
  - Handles incident status updates (e.g., rider confirms false alarm or responders mark scene clear).

---

## 2. Ownership

- **Lead Owner**: **Person 3**

---

## 3. What NOT to Commit

- Secret environment variables or hardcoded webhook secrets.
- Production `.env` files.

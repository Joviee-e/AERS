# Backend Subsystem — Supabase Cloud Infrastructure

This directory contains cloud infrastructure configurations, relational database definitions, Edge Functions, and security rules for the AERS backend powered by Supabase.

---

## 1. System Responsibilities

Supabase serves as the centralized, secure data backend for the AERS platform:

1. **Accident Event Storage**:
   - Stores real-time accident event payloads ingested from the rider companion phone app (coordinates, timestamp, confidence, severity, status).
2. **Rider & Emergency Contact Profiles**:
   - Manages registered riders, their primary/secondary emergency contacts (names, phone numbers, relationships), and critical medical metadata (blood type, allergies).
3. **Evidence Metadata**:
   - Stores references, URLs, and timestamps for post-accident visual evidence uploaded in future phases (e.g., camera imagery).
4. **Backend Security & APIs**:
   - Enforces PostgreSQL Row-Level Security (RLS) policies so riders can only read and modify their own records.
   - Provides authenticated REST/GraphQL API endpoints for the mobile application and dashboard.
5. **Webhook Dispatch to n8n**:
   - Executes database webhooks or Supabase Edge Functions on `INSERT` of new `accident_events` to instantly trigger n8n emergency workflows.

---

## 2. Directory Layout

- `supabase/`: Local Supabase CLI configuration, migration scripts, and seed files.
- `database/`: Raw SQL schemas, DDL scripts, table definitions, and RLS policies.
- `functions/`: Supabase Edge Functions (Deno / TypeScript) handling payload transformation and webhook forwarding.

---

## 3. Subsystem Ownership

- **Lead Owner**: **Person 3** (Database, Authentication, Storage & APIs)
- **Collaborator**: Person 4 (Webhook coordination with n8n) and Person 2 (Mobile API client integration)

---

## 4. What NOT to Commit (CRITICAL SECURITY RULES)

- **NEVER** commit Supabase `service_role` keys.
- **NEVER** commit database master passwords or connection strings.
- **NEVER** commit production `.env` files containing live credentials.
- **NEVER** commit private encryption certificates or auth tokens.

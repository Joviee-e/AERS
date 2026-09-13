# Database Schemas & Security (`database/`)

This directory contains standalone SQL definitions, table schemas, triggers, and Row-Level Security (RLS) policies for PostgreSQL.

---

## 1. Planned Schema Definitions

- `riders.sql`: User profile table, medical notes, vehicle metadata.
- `emergency_contacts.sql`: Contact table with rider foreign key, phone number, priority order.
- `accident_events.sql`: Core incident log table with geolocation, ML confidence, severity, and event status.
- `evidence.sql`: Photo/video evidence records referencing Supabase Storage buckets.
- `rls_policies.sql`: Row-Level Security declarations guaranteeing rider data isolation.

---

## 2. Ownership

- **Lead Owner**: **Person 3**

---

## 3. What NOT to Commit

- Unsanitized production SQL dumps containing real user PII.
- Hardcoded admin bypass credentials.

# Database Architecture & Entity Models

This directory contains the relational entity-relationship models, schema designs, and data access policies for the AERS PostgreSQL database hosted on Supabase.

---

## 1. Relational Entity Overview

```
+-------------------+          +------------------------+
|      riders       | 1      N |   emergency_contacts   |
|-------------------|----------|------------------------|
| id (PK, UUID)     |          | id (PK, UUID)          |
| auth_id (FK Auth) |          | rider_id (FK -> riders)|
| full_name         |          | contact_name           |
| phone_number      |          | phone_number           |
| blood_type        |          | relationship           |
| medical_notes     |          | priority_order         |
| created_at        |          +------------------------+
+-------------------+
          | 1
          |
          | N
+---------------------------------------+
|            accident_events            |
|---------------------------------------|
| id (PK, UUID)                         |
| rider_id (FK -> riders)               |
| timestamp (TIMESTAMPTZ)               |
| latitude (DOUBLE PRECISION)           |
| longitude (DOUBLE PRECISION)          |
| confidence (NUMERIC)                  |
| severity (VARCHAR)                    |
| status (VARCHAR)                      |
| evidence_path (TEXT)                  |
| created_at (TIMESTAMPTZ)              |
+---------------------------------------+
          | 1
          |
          | N (Optional future extension)
+---------------------------------------+
|             evidence_logs             |
|---------------------------------------|
| id (PK, UUID)                         |
| event_id (FK -> accident_events)      |
| storage_url (TEXT)                    |
| media_type (IMAGE / VIDEO)            |
| captured_at (TIMESTAMPTZ)             |
+---------------------------------------+
```

---

## 2. Row-Level Security (RLS) Principles

1. **Riders Isolation**:
   - Authenticated riders may only read, update, or delete their own profile and associated emergency contacts (`auth.uid() = riders.auth_id`).
2. **Accident Creation**:
   - The companion phone app can insert new incident records linked to the authenticated rider.
3. **Emergency Dispatcher & Webhook Access**:
   - Secure service-role triggers have elevated access to fetch contact information and dispatch emergency calls via n8n.

---

## 3. Ownership

- **Lead Owner**: **Person 3** (Database & Supabase Engineer)

---

## 4. What NOT to Commit

- Live database dumps containing real contact info or medical records.
- SQL scripts with embedded plaintext passwords.

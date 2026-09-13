# Supabase CLI & Configurations (`supabase/`)

This directory will store configurations and migration files managed via the Supabase CLI.

---

## 1. What Will Be Stored Here

- `config.toml`: Supabase project configuration for local development.
- `migrations/`: Version-controlled SQL migration scripts documenting chronological schema evolution.
- `seed.sql`: Sanitized sample seed data for local testing (dummy riders and emergency contacts).

---

## 2. Ownership

- **Lead Owner**: **Person 3**

---

## 3. What NOT to Commit

- Local Supabase session caches (`.supabase/`, `supabase/.temp/`).
- Database dumps containing real personal phone numbers or production data.
- Live project API keys or access tokens.

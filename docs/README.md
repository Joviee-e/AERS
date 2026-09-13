# Central Engineering Documentation

This directory contains architectural specifications, interface control documents (ICDs), protocol definitions, database models, and test plans for the AERS project.

---

## Documentation Index

- [`architecture/`](architecture/README.md): System architecture, end-to-end data flows, and hardware-software interaction models.
- [`ble-protocol/`](ble-protocol/README.md): **Provisional BLE Protocol Specification** between the ESP32-S3 and the companion mobile app.
- [`api/`](api/README.md): **Provisional API & Webhook Specifications** between mobile app, Supabase, and n8n.
- [`database/`](database/README.md): Relational database models, entity-relationship diagrams, and table schemas.
- [`testing/`](testing/README.md): End-to-end testing plans, simulation scenarios, and verification protocols.

---

## Ownership & Maintenance

Documentation is collaboratively maintained by all team members according to their respective subsystems:
- Embedded & ML: **Person 1**
- Mobile & BLE: **Person 2**
- Backend & Database: **Person 3**
- Automation & Dashboard: **Person 4**

---

## What NOT to Commit

- Live production credentials, private keys, or actual sensitive patient/user data.

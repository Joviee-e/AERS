# Emergency Responder Dashboard

This directory contains the web-based emergency monitoring console for campus security, hospital dispatchers, or family members.

---

## 1. System Responsibilities

The Emergency Dashboard provides a real-time command center interface:

- **Live Incident Feed**: Displays incoming accident events in real time as they are confirmed.
- **Geographic Mapping**: Plots accident GPS coordinates onto an interactive map (e.g., Leaflet / Mapbox / OpenStreetMap).
- **Rider Profile & Telemetry**: Shows rider medical notes, emergency contact dispatch status, and ML crash severity metrics.
- **Evidence Viewer**: In future extensions, displays captured camera snapshots from the accident scene.
- **Incident Resolution Controls**: Allows dispatchers or operators to acknowledge incidents, update response statuses (`DISPATCHED`, `EN_ROUTE`, `RESOLVED`), and log response notes.

---

## 2. Technology Stack & Planned Artifacts

- Modern lightweight web interface (Vanilla HTML/CSS/JS or modern frontend framework).
- Map visualization using Leaflet / OpenStreetMap.
- Real-time event streaming via Supabase Realtime subscriptions.

---

## 3. Subsystem Ownership

- **Lead Owner**: **Person 4**
- **Collaborator**: Person 3 (Supabase API integration)

---

## 4. What NOT to Commit

- API keys for proprietary map providers or live Supabase credentials.
- Node build caches (`node_modules/`, `dist/`).

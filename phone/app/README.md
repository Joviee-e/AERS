# Mobile App Source (`app/`)

This directory will store the source code for the rider's companion mobile application.

---

## 1. What Will Be Stored Here

- Application entry point, navigation graph, and routing.
- BLE client service managing device scanning, connection life-cycles, service discovery, and characteristic notifications.
- GPS geolocation service requesting runtime permissions and background location fixes.
- HTTP client / Supabase SDK integration for publishing accident events.
- UI screens:
  - Connection & Pairing Screen
  - Live Ride Status Screen
  - Full-Screen Emergency Countdown & Cancellation Screen
  - Emergency Contacts & Rider Profile Settings Screen

---

## 2. Framework Recommendation

- **Flutter** or **React Native** or **Native Android (Kotlin)** depending on Person 2's implementation choice.

---

## 3. Ownership

- **Lead Owner**: **Person 2**

---

## 4. What NOT to Commit

- Local properties (`local.properties`), Gradle caches, generated build folders.
- Private signing keys and release keystores.
- Hardcoded production secrets or live database connection strings.

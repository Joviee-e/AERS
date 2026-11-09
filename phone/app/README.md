# Mobile App Source (`app/`)

This directory contains the source code for the rider's companion mobile application implemented using Flutter. It connects to the on-vehicle ESP32-S3 via Bluetooth Low Energy (BLE), tracks GPS coordinates, triggers emergency countdown/cancellation alerts, and records incident history.

---

## 1. What Is Stored Here

- **Application entry point, navigation, and routing**: `lib/main.dart`
- **BLE client service**: `lib/services/ble_service.dart` managing scanning, connecting, and communications with the ESP32.
- **GPS geolocation service**: `lib/services/location_service.dart` requesting runtime permissions and retrieving high-accuracy location fixes.
- **Emergency alert service**: `lib/services/emergency_alert_service.dart` preparing emergency payloads.
- **Local event storage service**: `lib/services/event_storage_service.dart` persisting accident events with `shared_preferences`.
- **UI screens & widgets**:
  - `lib/screens/home_screen.dart`: Primary rider dashboard with live status cards, BLE scan & connect bottom sheet, location status, and full-screen emergency alert & countdown overlay.
  - `lib/screens/event_history_screen.dart`: Detailed log of past accident events.
  - `lib/widgets/status_card.dart`: Reusable status cards for BLE connection, GPS, and system health.
- **Data models**:
  - `lib/models/accident_event.dart`
  - `lib/models/emergency_alert.dart`
- **Platform configuration**:
  - `android/`: Android-specific native wrapper, build configurations (`build.gradle.kts`), and manifest permissions (`BLUETOOTH_SCAN`, `BLUETOOTH_CONNECT`, `BLUETOOTH_ADVERTISE`, `ACCESS_FINE_LOCATION`, `ACCESS_COARSE_LOCATION`).
  - `ios/`, `linux/`, `macos/`, `web/`, `windows/`: Platform runner configurations.
- **Automated tests**:
  - `test/widget_test.dart`

---

## 2. Framework & Dependencies

- **Framework**: Flutter (Dart SDK `^3.13.4` or compatible)
- **Key Dependencies**:
  - `flutter_blue_plus`: Bluetooth Low Energy communication with the ESP32-S3.
  - `geolocator`: GPS positioning and runtime permission acquisition.
  - `shared_preferences`: Local persistent storage for incident event history.
  - `cupertino_icons`: iOS-style icons support.

---

## 3. Getting Started

### Prerequisites

- Flutter SDK (version 3.13.4+ or compatible stable channel)
- Android SDK (API 34+ recommended)
- Java 17

### Installation & Build Commands

1. **Navigate to the app directory**:
   ```bash
   cd phone/app
   ```

2. **Install dependencies**:
   ```bash
   flutter pub get
   ```

3. **Run unit and widget tests**:
   ```bash
   flutter test
   ```

4. **Run the application**:
   ```bash
   flutter run
   ```

5. **Build APK**:
   ```bash
   flutter build apk
   ```

---

## 4. Ownership

- **Lead Owner**: **Person 2** (Mobile Application & BLE Integration)

---

## 5. What NOT to Commit

- Local properties (`local.properties`), Gradle caches, generated build folders (`build/`, `.dart_tool/`).
- Private signing keys and release keystores (`*.keystore`, `*.jks`).
- Hardcoded production secrets or live database connection strings.

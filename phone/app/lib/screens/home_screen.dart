import '../models/emergency_alert.dart';
import '../services/emergency_alert_service.dart';
import 'dart:async';

import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';

import '../models/accident_event.dart';
import '../services/location_service.dart';
import '../services/event_storage_service.dart';
import '../services/ble_service.dart';
import 'event_history_screen.dart';

class AersHomePage extends StatefulWidget {
  const AersHomePage({super.key});

  @override
  State<AersHomePage> createState() => _AersHomePageState();
}

class _AersHomePageState extends State<AersHomePage> {
  Timer? _timer;

  // ==============================
  // SYSTEM STATE
  // ==============================

  String systemStatus = 'NORMAL';
  String eventStatus = 'No active accident';

  // ==============================
  // GPS STATE
  // ==============================

  String gpsStatus = 'Location not available';
  double? latitude;
  double? longitude;
  bool isGettingLocation = false;

  // ==============================
  // BLE STATE
  // ==============================

  final BleService _bleService = BleService();

  bool isBleScanning = false;
  bool isBleConnected = false;
  String bleStatus = 'Offline';

  // ==============================
  // ACCIDENT EVENTS
  // ==============================

  final List<AccidentEvent> accidentEvents = [];

  // ==============================
  // ACCIDENT VERIFICATION
  // ==============================

  int countdown = 10;
  bool accidentDetected = false;
  bool alertSent = false;

  // ==============================
  // INITIALIZATION
  // ==============================

  @override
  void initState() {
    super.initState();

    _getCurrentLocation();
    _loadSavedEvents();
  }

  Future<void> _loadSavedEvents() async {
    final savedEvents = await EventStorageService.loadEvents();

    if (!mounted) return;

    setState(() {
      accidentEvents
        ..clear()
        ..addAll(savedEvents);
    });
  }

  // ==============================
  // BLE SCANNING
  // ==============================

  Future<void> _scanForBleDevices() async {
    if (isBleScanning) return;

    setState(() {
      isBleScanning = true;
      bleStatus = 'Scanning...';
      isBleConnected = false;
    });

    try {
      final devices = await _bleService.scanForDevices();

      if (!mounted) return;

      setState(() {
        isBleScanning = false;

        if (devices.isEmpty) {
          bleStatus = 'ESP32 not found';
          isBleConnected = false;
        } else {
          bleStatus = '${devices.length} BLE device(s) found';
          isBleConnected = false;
        }
      });

      if (devices.isNotEmpty) {
        _showBleDevices(devices);
      }
    } catch (e) {
      if (!mounted) return;

      setState(() {
        isBleScanning = false;
        bleStatus = 'Hardware connection pending';
        isBleConnected = false;
      });

      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Unable to scan for Bluetooth devices.'),
        ),
      );
    }
  }

  // ==============================
  // SHOW BLE DEVICES
  // ==============================

  void _showBleDevices(List<dynamic> devices) {
    showModalBottomSheet(
      context: context,
      showDragHandle: true,
      builder: (context) {
        return SafeArea(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(18, 8, 18, 24),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                const Text(
                  'Nearby BLE Devices',
                  style: TextStyle(
                    fontSize: 20,
                    fontWeight: FontWeight.bold,
                  ),
                ),

                const SizedBox(height: 6),

                Text(
                  'Select an ESP32 device to connect.',
                  style: TextStyle(
                    color: Colors.grey.shade600,
                  ),
                ),

                const SizedBox(height: 16),

                ...devices.map(
                      (result) {
                    final device = result.device;

                    return ListTile(
                      contentPadding: EdgeInsets.zero,
                      leading: const CircleAvatar(
                        child: Icon(Icons.bluetooth),
                      ),
                      title: Text(
                        device.platformName.isNotEmpty
                            ? device.platformName
                            : 'Unknown BLE Device',
                      ),
                      subtitle: Text(
                        device.remoteId.toString(),
                      ),
                      trailing: const Icon(
                        Icons.arrow_forward_ios,
                        size: 16,
                      ),
                      onTap: () async {
                        Navigator.pop(context);

                        await _connectToBleDevice(device);
                      },
                    );
                  },
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  // ==============================
  // BLE CONNECTION
  // ==============================

  Future<void> _connectToBleDevice(dynamic device) async {
    setState(() {
      bleStatus = 'Connecting...';
      isBleScanning = false;
    });

    try {
      await _bleService.connect(device);

      if (!mounted) return;

      setState(() {
        isBleConnected = true;
        bleStatus = 'ESP32 connected';
      });

      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('BLE device connected successfully.'),
        ),
      );
    } catch (e) {
      if (!mounted) return;

      setState(() {
        isBleConnected = false;
        bleStatus = 'Connection failed';
      });

      ScaffoldMessenger.of(context).showSnackBar(
        const SnackBar(
          content: Text('Unable to connect to BLE device.'),
        ),
      );
    }
  }

  // ==============================
  // GPS
  // ==============================

  Future<void> _getCurrentLocation() async {
    if (isGettingLocation) return;

    setState(() {
      isGettingLocation = true;
      gpsStatus = 'Getting location...';
    });

    try {
      final Position position =
      await LocationService.getCurrentLocation();

      if (!mounted) return;

      setState(() {
        latitude = position.latitude;
        longitude = position.longitude;
        gpsStatus = 'Location acquired';
        isGettingLocation = false;
      });
    } catch (e) {
      if (!mounted) return;

      setState(() {
        gpsStatus = 'Location unavailable';
        isGettingLocation = false;
      });

      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e.toString().replaceFirst('Exception: ', ''),
          ),
        ),
      );
    }
  }

  // ==============================
  // SYSTEM COLOR
  // ==============================

  Color get systemColor {
    if (alertSent) {
      return Colors.red;
    }

    if (accidentDetected) {
      return Colors.orange;
    }

    return Colors.green;
  }

  // ==============================
  // SIMULATE ACCIDENT
  // ==============================

  void simulateAccident() {
    _timer?.cancel();

    setState(() {
      accidentDetected = true;
      alertSent = false;
      countdown = 10;

      systemStatus = 'ACCIDENT DETECTED';
      eventStatus = 'Accident verification in progress';
    });

    _startCountdown();
  }

  // ==============================
  // COUNTDOWN
  // ==============================

  void _startCountdown() {
    _timer = Timer.periodic(
      const Duration(seconds: 1),
          (timer) {
        if (!mounted) {
          timer.cancel();
          return;
        }

        if (countdown > 1) {
          setState(() {
            countdown--;
          });
        } else {
          timer.cancel();
          _verifyAccident();
        }
      },
    );
  }

  // ==============================
  // VERIFY ACCIDENT
  // ==============================

  Future<void> _verifyAccident() async {
    setState(() {
      accidentDetected = false;
      alertSent = true;

      systemStatus = 'ALERT SENT';
      eventStatus = 'Accident verified and emergency alert sent';
    });

    if (latitude != null && longitude != null) {
      final EmergencyAlert alert =
      EmergencyAlertService.createAlert(
        latitude: latitude!,
        longitude: longitude!,
        severity: 'HIGH',
        confidence: 0.94,
      );

      accidentEvents.add(
        AccidentEvent(
          timestamp: alert.timestamp,
          severity: alert.severity,
          confidence: alert.confidence,
          latitude: alert.latitude,
          longitude: alert.longitude,
          responseStatus: 'Alert transmitted',
        ),
      );

      await EventStorageService.saveEvents(
        accidentEvents,
      );

      debugPrint('========== AERS EMERGENCY ALERT ==========');
      debugPrint(alert.formattedPayload);
      debugPrint('==========================================');
    }
  }
  // ==============================
  // CANCEL ACCIDENT
  // ==============================

  void cancelAccident() {
    _timer?.cancel();

    setState(() {
      accidentDetected = false;
      alertSent = false;
      countdown = 10;

      systemStatus = 'NORMAL';
      eventStatus = 'Alert cancelled by rider';
    });
  }

  // ==============================
  // RESET SYSTEM
  // ==============================

  void resetSystem() {
    _timer?.cancel();

    setState(() {
      accidentDetected = false;
      alertSent = false;
      countdown = 10;

      systemStatus = 'NORMAL';
      eventStatus = 'No active accident';
    });
  }

  // ==============================
  // EVENT HISTORY
  // ==============================

  void openEventHistory() {
    Navigator.push(
      context,
      MaterialPageRoute(
        builder: (context) => EventHistoryScreen(
          events: accidentEvents,
        ),
      ),
    );
  }

  // ==============================
  // DISPOSE
  // ==============================

  @override
  void dispose() {
    _timer?.cancel();
    _bleService.dispose();
    super.dispose();
  }

  // ==============================
  // BUILD
  // ==============================

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: const Color(0xFFF8F7F5),

      appBar: AppBar(
        backgroundColor: Colors.white,
        elevation: 0,
        centerTitle: false,
        titleSpacing: 20,
        title: Row(
          children: [
            Container(
              padding: const EdgeInsets.all(9),
              decoration: BoxDecoration(
                color: Colors.red.shade50,
                borderRadius: BorderRadius.circular(12),
              ),
              child: Icon(
                Icons.shield_outlined,
                color: Colors.red.shade700,
                size: 24,
              ),
            ),
            const SizedBox(width: 12),
            const Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  'AERS',
                  style: TextStyle(
                    fontSize: 21,
                    fontWeight: FontWeight.bold,
                  ),
                ),
                Text(
                  'Rider Safety System',
                  style: TextStyle(
                    fontSize: 11,
                    color: Colors.grey,
                  ),
                ),
              ],
            ),
          ],
        ),
      ),

      body: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(18, 18, 18, 30),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const Text(
              'Accident Emergency Response System',
              style: TextStyle(
                fontSize: 22,
                fontWeight: FontWeight.bold,
              ),
            ),

            const SizedBox(height: 5),

            Text(
              'Real-time rider monitoring and emergency response',
              style: TextStyle(
                fontSize: 13,
                color: Colors.grey.shade600,
              ),
            ),

            const SizedBox(height: 20),

            // SYSTEM STATUS
            Container(
              padding: const EdgeInsets.all(20),
              decoration: BoxDecoration(
                color: systemColor.withOpacity(0.08),
                borderRadius: BorderRadius.circular(20),
                border: Border.all(
                  color: systemColor.withOpacity(0.20),
                ),
              ),
              child: Column(
                children: [
                  Container(
                    width: 58,
                    height: 58,
                    decoration: BoxDecoration(
                      color: systemColor.withOpacity(0.12),
                      shape: BoxShape.circle,
                    ),
                    child: Icon(
                      alertSent || accidentDetected
                          ? Icons.warning_amber_rounded
                          : Icons.shield_outlined,
                      size: 32,
                      color: systemColor,
                    ),
                  ),

                  const SizedBox(height: 12),

                  Text(
                    'SYSTEM STATUS',
                    style: TextStyle(
                      fontSize: 12,
                      fontWeight: FontWeight.bold,
                      color: Colors.grey.shade700,
                      letterSpacing: 1,
                    ),
                  ),

                  const SizedBox(height: 5),

                  Text(
                    systemStatus,
                    style: TextStyle(
                      fontSize: 25,
                      fontWeight: FontWeight.bold,
                      color: systemColor,
                    ),
                  ),

                  const SizedBox(height: 4),

                  Text(
                    alertSent
                        ? 'Emergency response initiated'
                        : accidentDetected
                        ? 'Verification required'
                        : 'System ready',
                    style: TextStyle(
                      fontSize: 12,
                      color: Colors.grey.shade600,
                    ),
                  ),
                ],
              ),
            ),

            const SizedBox(height: 24),

            const Text(
              'CONNECTION STATUS',
              style: TextStyle(
                fontSize: 12,
                fontWeight: FontWeight.bold,
                letterSpacing: 1,
              ),
            ),

            const SizedBox(height: 10),

            // ESP32 / BLE
            _BleConnectionCard(),

            const SizedBox(height: 10),

            // GPS
            _GpsCard(),

            const SizedBox(height: 10),

            // INTERNET
            _ConnectionCard(
              icon: Icons.wifi_rounded,
              title: 'Internet',
              subtitle: alertSent
                  ? 'Alert transmitted'
                  : 'Demo mode',
              statusColor: alertSent
                  ? Colors.green
                  : Colors.orange,
              statusText: alertSent
                  ? 'ONLINE'
                  : 'DEMO',
            ),

            const SizedBox(height: 24),

            // ACCIDENT DETECTED
            if (accidentDetected)
              Container(
                padding: const EdgeInsets.all(22),
                decoration: BoxDecoration(
                  color: Colors.orange.shade50,
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: Colors.orange.shade200,
                  ),
                ),
                child: Column(
                  children: [
                    Container(
                      width: 65,
                      height: 65,
                      decoration: BoxDecoration(
                        color: Colors.orange.shade100,
                        shape: BoxShape.circle,
                      ),
                      child: Icon(
                        Icons.warning_amber_rounded,
                        color: Colors.orange.shade800,
                        size: 38,
                      ),
                    ),

                    const SizedBox(height: 14),

                    Text(
                      'ACCIDENT DETECTED',
                      style: TextStyle(
                        fontSize: 20,
                        fontWeight: FontWeight.bold,
                        color: Colors.orange.shade800,
                      ),
                    ),

                    const SizedBox(height: 7),

                    const Text(
                      'A possible accident has been detected.',
                      textAlign: TextAlign.center,
                    ),

                    const SizedBox(height: 3),

                    Text(
                      'Cancel if this is a false alarm.',
                      style: TextStyle(
                        color: Colors.grey.shade700,
                        fontSize: 13,
                      ),
                    ),

                    const SizedBox(height: 20),

                    Container(
                      width: 105,
                      height: 105,
                      decoration: BoxDecoration(
                        color: Colors.white,
                        shape: BoxShape.circle,
                        border: Border.all(
                          color: Colors.orange.shade300,
                          width: 4,
                        ),
                      ),
                      child: Center(
                        child: Text(
                          '$countdown',
                          style: const TextStyle(
                            fontSize: 46,
                            fontWeight: FontWeight.bold,
                          ),
                        ),
                      ),
                    ),

                    const SizedBox(height: 8),

                    const Text(
                      'seconds remaining',
                      style: TextStyle(fontSize: 13),
                    ),

                    const SizedBox(height: 20),

                    SizedBox(
                      width: double.infinity,
                      child: OutlinedButton.icon(
                        onPressed: cancelAccident,
                        icon: const Icon(Icons.close),
                        label: const Text('CANCEL ALERT'),
                        style: OutlinedButton.styleFrom(
                          foregroundColor: Colors.red.shade700,
                          side: BorderSide(
                            color: Colors.red.shade300,
                          ),
                          padding: const EdgeInsets.symmetric(
                            vertical: 15,
                          ),
                          shape: RoundedRectangleBorder(
                            borderRadius:
                            BorderRadius.circular(14),
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),

            // ACCIDENT VERIFIED
            if (alertSent)
              Container(
                padding: const EdgeInsets.all(22),
                decoration: BoxDecoration(
                  color: Colors.green.shade50,
                  borderRadius: BorderRadius.circular(20),
                  border: Border.all(
                    color: Colors.green.shade200,
                  ),
                ),
                child: Column(
                  children: [
                    Container(
                      width: 65,
                      height: 65,
                      decoration: BoxDecoration(
                        color: Colors.green.shade100,
                        shape: BoxShape.circle,
                      ),
                      child: Icon(
                        Icons.check_rounded,
                        color: Colors.green.shade700,
                        size: 40,
                      ),
                    ),

                    const SizedBox(height: 14),

                    Text(
                      'ACCIDENT VERIFIED',
                      style: TextStyle(
                        fontSize: 20,
                        fontWeight: FontWeight.bold,
                        color: Colors.red.shade700,
                      ),
                    ),

                    const SizedBox(height: 6),

                    Text(
                      'Emergency response initiated',
                      style: TextStyle(
                        color: Colors.grey.shade700,
                      ),
                    ),

                    const SizedBox(height: 20),

                    _InfoRow(
                      label: 'Severity',
                      value: 'HIGH',
                    ),

                    _InfoRow(
                      label: 'ML Confidence',
                      value: '94%',
                    ),

                    _InfoRow(
                      label: 'Location',
                      value: latitude != null &&
                          longitude != null
                          ? '${latitude!.toStringAsFixed(6)}, '
                          '${longitude!.toStringAsFixed(6)}'
                          : 'Unavailable',
                    ),

                    _InfoRow(
                      label: 'Response',
                      value: 'Alert transmitted',
                    ),
                  ],
                ),
              ),

            const SizedBox(height: 18),

            // CURRENT EVENT
            Container(
              padding: const EdgeInsets.all(18),
              decoration: BoxDecoration(
                color: Colors.white,
                borderRadius: BorderRadius.circular(18),
                border: Border.all(
                  color: Colors.grey.shade200,
                ),
              ),
              child: Column(
                children: [
                  Text(
                    'CURRENT EVENT',
                    style: TextStyle(
                      fontSize: 11,
                      fontWeight: FontWeight.bold,
                      color: Colors.grey.shade600,
                      letterSpacing: 1,
                    ),
                  ),

                  const SizedBox(height: 8),

                  Text(
                    eventStatus,
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 15,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              ),
            ),

            const SizedBox(height: 18),

            // EVENT HISTORY
            OutlinedButton.icon(
              onPressed: openEventHistory,
              icon: const Icon(Icons.history),
              label: Text(
                'EVENT HISTORY'
                    '${accidentEvents.isNotEmpty ? '  •  ${accidentEvents.length}' : ''}',
              ),
              style: OutlinedButton.styleFrom(
                foregroundColor: Colors.red.shade700,
                side: BorderSide(
                  color: Colors.red.shade200,
                ),
                padding: const EdgeInsets.symmetric(
                  vertical: 16,
                ),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(15),
                ),
              ),
            ),

            const SizedBox(height: 12),

            // SIMULATE ACCIDENT
            if (!accidentDetected && !alertSent)
              SizedBox(
                width: double.infinity,
                child: ElevatedButton.icon(
                  onPressed: simulateAccident,
                  icon: const Icon(
                    Icons.warning_amber_rounded,
                  ),
                  label: const Text(
                    'SIMULATE ACCIDENT',
                  ),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: Colors.red.shade700,
                    foregroundColor: Colors.white,
                    padding: const EdgeInsets.symmetric(
                      vertical: 17,
                    ),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(15),
                    ),
                  ),
                ),
              ),

            // RESET
            if (alertSent)
              SizedBox(
                width: double.infinity,
                child: ElevatedButton.icon(
                  onPressed: resetSystem,
                  icon: const Icon(Icons.refresh),
                  label: const Text('RESET SYSTEM'),
                  style: ElevatedButton.styleFrom(
                    backgroundColor: Colors.grey.shade800,
                    foregroundColor: Colors.white,
                    padding: const EdgeInsets.symmetric(
                      vertical: 17,
                    ),
                    shape: RoundedRectangleBorder(
                      borderRadius: BorderRadius.circular(15),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  // ==========================================
  // BLE CONNECTION CARD
  // ==========================================

  Widget _BleConnectionCard() {
    final Color statusColor = isBleConnected
        ? Colors.green
        : isBleScanning
        ? Colors.orange
        : Colors.red;

    final String statusText = isBleConnected
        ? 'CONNECTED'
        : isBleScanning
        ? 'SCANNING'
        : 'OFFLINE';

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: Colors.grey.shade200,
        ),
      ),
      child: Column(
        children: [
          Row(
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: statusColor.withOpacity(0.08),
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(
                  Icons.bluetooth,
                  color: statusColor,
                ),
              ),

              const SizedBox(width: 12),

              Expanded(
                child: Column(
                  crossAxisAlignment:
                  CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'ESP32 / Bluetooth',
                      style: TextStyle(
                        fontWeight: FontWeight.bold,
                        fontSize: 15,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      bleStatus,
                      style: TextStyle(
                        color: statusColor,
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),

              Container(
                padding: const EdgeInsets.symmetric(
                  horizontal: 9,
                  vertical: 5,
                ),
                decoration: BoxDecoration(
                  color: statusColor.withOpacity(0.08),
                  borderRadius: BorderRadius.circular(20),
                ),
                child: Text(
                  statusText,
                  style: TextStyle(
                    color: statusColor,
                    fontSize: 9,
                    fontWeight: FontWeight.bold,
                  ),
                ),
              ),
            ],
          ),

          const SizedBox(height: 10),

          SizedBox(
            width: double.infinity,
            child: OutlinedButton.icon(
              onPressed:
              isBleScanning ? null : _scanForBleDevices,
              icon: isBleScanning
                  ? const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                ),
              )
                  : const Icon(
                Icons.bluetooth_searching,
                size: 18,
              ),
              label: Text(
                isBleScanning
                    ? 'Scanning for devices...'
                    : 'Scan for ESP32',
              ),
              style: OutlinedButton.styleFrom(
                foregroundColor: Colors.red.shade700,
                side: BorderSide(
                  color: Colors.red.shade200,
                ),
                padding: const EdgeInsets.symmetric(
                  vertical: 12,
                ),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(12),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  // ==========================================
  // GPS CARD
  // ==========================================

  Widget _GpsCard() {
    final bool acquired = gpsStatus == 'Location acquired';

    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: Colors.grey.shade200,
        ),
      ),
      child: Column(
        children: [
          Row(
            children: [
              Container(
                width: 44,
                height: 44,
                decoration: BoxDecoration(
                  color: acquired
                      ? Colors.green.shade50
                      : Colors.orange.shade50,
                  borderRadius: BorderRadius.circular(12),
                ),
                child: Icon(
                  Icons.location_on,
                  color: acquired
                      ? Colors.green.shade700
                      : Colors.orange.shade700,
                ),
              ),

              const SizedBox(width: 12),

              Expanded(
                child: Column(
                  crossAxisAlignment:
                  CrossAxisAlignment.start,
                  children: [
                    const Text(
                      'GPS Location',
                      style: TextStyle(
                        fontWeight: FontWeight.bold,
                        fontSize: 15,
                      ),
                    ),
                    const SizedBox(height: 3),
                    Text(
                      gpsStatus,
                      style: TextStyle(
                        color: acquired
                            ? Colors.green.shade700
                            : Colors.orange.shade700,
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ],
                ),
              ),

              Container(
                width: 10,
                height: 10,
                decoration: BoxDecoration(
                  color: acquired
                      ? Colors.green
                      : Colors.orange,
                  shape: BoxShape.circle,
                ),
              ),
            ],
          ),

          if (latitude != null && longitude != null) ...[
            const SizedBox(height: 14),

            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: Colors.grey.shade50,
                borderRadius: BorderRadius.circular(12),
              ),
              child: Row(
                children: [
                  Icon(
                    Icons.my_location,
                    size: 18,
                    color: Colors.red.shade700,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Text(
                      '${latitude!.toStringAsFixed(6)}, '
                          '${longitude!.toStringAsFixed(6)}',
                      style: const TextStyle(
                        fontWeight: FontWeight.w600,
                        fontSize: 13,
                      ),
                    ),
                  ),
                ],
              ),
            ),
          ],

          const SizedBox(height: 10),

          SizedBox(
            width: double.infinity,
            child: TextButton.icon(
              onPressed:
              isGettingLocation ? null : _getCurrentLocation,
              icon: isGettingLocation
                  ? const SizedBox(
                width: 16,
                height: 16,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                ),
              )
                  : const Icon(
                Icons.refresh,
                size: 18,
              ),
              label: Text(
                isGettingLocation
                    ? 'Updating location...'
                    : 'Refresh GPS location',
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ==========================================
// CONNECTION CARD
// ==========================================

class _ConnectionCard extends StatelessWidget {
  final IconData icon;
  final String title;
  final String subtitle;
  final Color statusColor;
  final String statusText;

  const _ConnectionCard({
    required this.icon,
    required this.title,
    required this.subtitle,
    required this.statusColor,
    required this.statusText,
  });

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(16),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(16),
        border: Border.all(
          color: Colors.grey.shade200,
        ),
      ),
      child: Row(
        children: [
          Container(
            width: 44,
            height: 44,
            decoration: BoxDecoration(
              color: statusColor.withOpacity(0.08),
              borderRadius: BorderRadius.circular(12),
            ),
            child: Icon(
              icon,
              color: statusColor,
            ),
          ),

          const SizedBox(width: 12),

          Expanded(
            child: Column(
              crossAxisAlignment:
              CrossAxisAlignment.start,
              children: [
                Text(
                  title,
                  style: const TextStyle(
                    fontWeight: FontWeight.bold,
                    fontSize: 15,
                  ),
                ),
                const SizedBox(height: 3),
                Text(
                  subtitle,
                  style: TextStyle(
                    color: statusColor,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ],
            ),
          ),

          Container(
            padding: const EdgeInsets.symmetric(
              horizontal: 9,
              vertical: 5,
            ),
            decoration: BoxDecoration(
              color: statusColor.withOpacity(0.08),
              borderRadius: BorderRadius.circular(20),
            ),
            child: Text(
              statusText,
              style: TextStyle(
                color: statusColor,
                fontSize: 9,
                fontWeight: FontWeight.bold,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

// ==========================================
// INFORMATION ROW
// ==========================================

class _InfoRow extends StatelessWidget {
  final String label;
  final String value;

  const _InfoRow({
    required this.label,
    required this.value,
  });

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const EdgeInsets.symmetric(
        vertical: 7,
      ),
      child: Row(
        crossAxisAlignment:
        CrossAxisAlignment.start,
        children: [
          Expanded(
            child: Text(
              label,
              style: const TextStyle(
                fontWeight: FontWeight.bold,
              ),
            ),
          ),

          const SizedBox(width: 10),

          Expanded(
            child: Text(
              value,
              textAlign: TextAlign.right,
            ),
          ),
        ],
      ),
    );
  }
}
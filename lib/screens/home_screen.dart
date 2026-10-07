import 'dart:async';

import 'package:flutter/material.dart';
import 'package:geolocator/geolocator.dart';

import '../models/accident_event.dart';
import '../services/location_service.dart';
import '../services/event_storage_service.dart';
import '../widgets/status_card.dart';
import 'event_history_screen.dart';

class AersHomePage extends StatefulWidget {
  const AersHomePage({super.key});

  @override
  State<AersHomePage> createState() => _AersHomePageState();
}

class _AersHomePageState extends State<AersHomePage> {
  Timer? _timer;

  // -----------------------------
  // SYSTEM STATE
  // -----------------------------

  String systemStatus = 'NORMAL';
  String eventStatus = 'No active accident';

  // -----------------------------
  // GPS STATE
  // -----------------------------

  String gpsStatus = 'Location not available';
  double? latitude;
  double? longitude;
  bool isGettingLocation = false;

  // -----------------------------
  // ACCIDENT EVENTS
  // -----------------------------

  final List<AccidentEvent> accidentEvents = [];

  // -----------------------------
  // ACCIDENT VERIFICATION
  // -----------------------------

  int countdown = 10;

  bool accidentDetected = false;
  bool alertSent = false;

  // -----------------------------
  // INITIALIZATION
  // -----------------------------

  @override
  void initState() {
    super.initState();

    _getCurrentLocation();
    _loadSavedEvents();
  }

  Future<void> _loadSavedEvents() async {
    final savedEvents =
    await EventStorageService.loadEvents();

    if (!mounted) return;

    setState(() {
      accidentEvents.clear();
      accidentEvents.addAll(savedEvents);
    });
  }

  // -----------------------------
  // GPS
  // -----------------------------

  Future<void> _getCurrentLocation() async {
    setState(() {
      isGettingLocation = true;
      gpsStatus = 'Getting location...';
    });

    try {
      final Position position =
      await LocationService.getCurrentLocation();

      setState(() {
        latitude = position.latitude;
        longitude = position.longitude;
        gpsStatus = 'Location acquired';
        isGettingLocation = false;
      });
    } catch (e) {
      setState(() {
        gpsStatus = 'Location unavailable';
        isGettingLocation = false;
      });

      if (!mounted) return;

      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e.toString().replaceFirst('Exception: ', ''),
          ),
        ),
      );
    }
  }

  // -----------------------------
  // SYSTEM COLOR
  // -----------------------------

  Color get systemColor {
    if (alertSent) {
      return Colors.red;
    }

    if (accidentDetected) {
      return Colors.orange;
    }

    return Colors.green;
  }

  // -----------------------------
  // SIMULATE ACCIDENT
  // -----------------------------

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

  // -----------------------------
  // COUNTDOWN
  // -----------------------------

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

  // -----------------------------
  // VERIFY ACCIDENT
  // -----------------------------

  Future<void> _verifyAccident() async {
    setState(() {
      accidentDetected = false;
      alertSent = true;

      systemStatus = 'ALERT SENT';
      eventStatus =
      'Accident verified and emergency alert sent';
    });

    // Save the accident event only if GPS coordinates
    // are available.
    if (latitude != null && longitude != null) {
      accidentEvents.add(
        AccidentEvent(
          timestamp: DateTime.now(),
          severity: 'HIGH',
          confidence: 0.94,
          latitude: latitude!,
          longitude: longitude!,
          responseStatus: 'Alert transmitted',
        ),
      );

      await EventStorageService.saveEvents(
        accidentEvents,
      );
    }
  }

  // -----------------------------
  // CANCEL ACCIDENT
  // -----------------------------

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

  // -----------------------------
  // RESET SYSTEM
  // -----------------------------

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

  // -----------------------------
  // OPEN EVENT HISTORY
  // -----------------------------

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

  // -----------------------------
  // DISPOSE
  // -----------------------------

  @override
  void dispose() {
    _timer?.cancel();
    super.dispose();
  }

  // -----------------------------
  // UI
  // -----------------------------

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(
        title: const Text(
          'AERS',
          style: TextStyle(
            fontWeight: FontWeight.bold,
          ),
        ),
        centerTitle: true,
      ),

      body: SingleChildScrollView(
        padding: const EdgeInsets.all(20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [

            // ---------------------------------
            // TITLE
            // ---------------------------------

            const Text(
              'Accident Emergency Response System',
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 20,
                fontWeight: FontWeight.bold,
              ),
            ),

            const SizedBox(height: 25),

            // ---------------------------------
            // SYSTEM STATUS
            // ---------------------------------

            Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  children: [

                    Icon(
                      alertSent
                          ? Icons.warning_amber_rounded
                          : accidentDetected
                          ? Icons.warning_amber_rounded
                          : Icons.shield_outlined,
                      size: 60,
                      color: systemColor,
                    ),

                    const SizedBox(height: 12),

                    const Text(
                      'SYSTEM STATUS',
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.bold,
                      ),
                    ),

                    const SizedBox(height: 6),

                    Text(
                      systemStatus,
                      textAlign: TextAlign.center,
                      style: TextStyle(
                        fontSize: 24,
                        fontWeight: FontWeight.bold,
                        color: systemColor,
                      ),
                    ),
                  ],
                ),
              ),
            ),

            const SizedBox(height: 20),

            // ---------------------------------
            // ESP32
            // ---------------------------------

            const StatusCard(
              icon: Icons.bluetooth,
              title: 'ESP32',
              status: 'Disconnected',
              statusColor: Colors.red,
            ),

            const SizedBox(height: 12),

            // ---------------------------------
            // GPS
            // ---------------------------------

            StatusCard(
              icon: Icons.location_on,
              title: 'GPS',
              status: gpsStatus,
              statusColor:
              gpsStatus == 'Location acquired'
                  ? Colors.green
                  : Colors.orange,
            ),

            // ---------------------------------
            // GPS COORDINATES
            // ---------------------------------

            if (latitude != null && longitude != null)
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Row(
                    children: [

                      const Icon(
                        Icons.my_location,
                      ),

                      const SizedBox(width: 12),

                      Expanded(
                        child: Text(
                          'Lat: ${latitude!.toStringAsFixed(6)}\n'
                              'Lng: ${longitude!.toStringAsFixed(6)}',
                          style: const TextStyle(
                            fontWeight: FontWeight.w600,
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),

            const SizedBox(height: 12),

            // ---------------------------------
            // INTERNET
            // ---------------------------------

            StatusCard(
              icon: Icons.wifi,
              title: 'Internet',
              status: alertSent
                  ? 'Alert transmitted'
                  : 'Demo mode',
              statusColor: alertSent
                  ? Colors.green
                  : Colors.orange,
            ),

            const SizedBox(height: 25),

            // ---------------------------------
            // ACCIDENT DETECTION / COUNTDOWN
            // ---------------------------------

            if (accidentDetected)
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: Column(
                    children: [

                      const Icon(
                        Icons.warning_amber_rounded,
                        color: Colors.orange,
                        size: 50,
                      ),

                      const SizedBox(height: 10),

                      const Text(
                        'ACCIDENT DETECTED',
                        style: TextStyle(
                          fontSize: 20,
                          fontWeight: FontWeight.bold,
                          color: Colors.orange,
                        ),
                      ),

                      const SizedBox(height: 8),

                      const Text(
                        'Please cancel if this is a false alarm.',
                        textAlign: TextAlign.center,
                      ),

                      const SizedBox(height: 15),

                      Text(
                        '$countdown',
                        style: const TextStyle(
                          fontSize: 55,
                          fontWeight: FontWeight.bold,
                        ),
                      ),

                      const Text(
                        'seconds remaining',
                        style: TextStyle(
                          fontSize: 14,
                        ),
                      ),

                      const SizedBox(height: 15),

                      SizedBox(
                        width: double.infinity,
                        child: ElevatedButton.icon(
                          onPressed: cancelAccident,
                          icon: const Icon(Icons.close),
                          label: const Text(
                            'CANCEL ALERT',
                          ),
                          style: ElevatedButton.styleFrom(
                            padding: const EdgeInsets.all(15),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),

            // ---------------------------------
            // ACCIDENT VERIFIED
            // ---------------------------------

            if (alertSent)
              Card(
                child: Padding(
                  padding: const EdgeInsets.all(20),
                  child: Column(
                    children: [

                      const Icon(
                        Icons.check_circle,
                        color: Colors.green,
                        size: 55,
                      ),

                      const SizedBox(height: 10),

                      const Text(
                        'ACCIDENT VERIFIED',
                        style: TextStyle(
                          fontSize: 20,
                          fontWeight: FontWeight.bold,
                          color: Colors.red,
                        ),
                      ),

                      const SizedBox(height: 8),

                      const Text(
                        'Emergency alert sent successfully.',
                        textAlign: TextAlign.center,
                        style: TextStyle(
                          fontSize: 16,
                        ),
                      ),

                      const SizedBox(height: 18),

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
                            : 'Location unavailable',
                      ),

                      _InfoRow(
                        label: 'Response',
                        value: 'Alert transmitted',
                      ),
                    ],
                  ),
                ),
              ),

            const SizedBox(height: 20),

            // ---------------------------------
            // CURRENT EVENT
            // ---------------------------------

            Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  children: [

                    const Text(
                      'CURRENT EVENT',
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.bold,
                      ),
                    ),

                    const SizedBox(height: 10),

                    Text(
                      eventStatus,
                      textAlign: TextAlign.center,
                      style: const TextStyle(
                        fontSize: 17,
                      ),
                    ),
                  ],
                ),
              ),
            ),

            const SizedBox(height: 20),

            // ---------------------------------
            // EVENT HISTORY
            // ---------------------------------

            OutlinedButton.icon(
              onPressed: openEventHistory,
              icon: const Icon(Icons.history),
              label: const Text('EVENT HISTORY'),
              style: OutlinedButton.styleFrom(
                padding: const EdgeInsets.all(16),
              ),
            ),

            const SizedBox(height: 12),

            // ---------------------------------
            // SIMULATE ACCIDENT
            // ---------------------------------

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
                    padding: const EdgeInsets.all(16),
                  ),
                ),
              ),

            // ---------------------------------
            // RESET SYSTEM
            // ---------------------------------

            if (alertSent)
              SizedBox(
                width: double.infinity,
                child: ElevatedButton.icon(
                  onPressed: resetSystem,
                  icon: const Icon(Icons.refresh),
                  label: const Text(
                    'RESET SYSTEM',
                  ),
                  style: ElevatedButton.styleFrom(
                    padding: const EdgeInsets.all(16),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

// ---------------------------------
// INFORMATION ROW
// ---------------------------------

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
        children: [

          Expanded(
            child: Text(
              label,
              style: const TextStyle(
                fontWeight: FontWeight.bold,
              ),
            ),
          ),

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
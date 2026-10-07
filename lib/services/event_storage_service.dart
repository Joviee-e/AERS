import 'dart:convert';

import 'package:shared_preferences/shared_preferences.dart';

import '../models/accident_event.dart';

class EventStorageService {
  static const String _eventsKey = 'aers_accident_events';

  static Future<void> saveEvents(
      List<AccidentEvent> events,
      ) async {
    final prefs = await SharedPreferences.getInstance();

    final encodedEvents = events.map((event) {
      return jsonEncode({
        'timestamp': event.timestamp.toIso8601String(),
        'severity': event.severity,
        'confidence': event.confidence,
        'latitude': event.latitude,
        'longitude': event.longitude,
        'responseStatus': event.responseStatus,
      });
    }).toList();

    await prefs.setStringList(
      _eventsKey,
      encodedEvents,
    );
  }

  static Future<List<AccidentEvent>> loadEvents() async {
    final prefs = await SharedPreferences.getInstance();

    final storedEvents =
        prefs.getStringList(_eventsKey) ?? [];

    return storedEvents.map((item) {
      final data =
      jsonDecode(item) as Map<String, dynamic>;

      return AccidentEvent(
        timestamp: DateTime.parse(
          data['timestamp'] as String,
        ),
        severity: data['severity'] as String,
        confidence: (data['confidence'] as num).toDouble(),
        latitude: (data['latitude'] as num).toDouble(),
        longitude: (data['longitude'] as num).toDouble(),
        responseStatus:
        data['responseStatus'] as String,
      );
    }).toList();
  }

  static Future<void> clearEvents() async {
    final prefs = await SharedPreferences.getInstance();

    await prefs.remove(_eventsKey);
  }
}
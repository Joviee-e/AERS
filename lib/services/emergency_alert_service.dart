import '../models/emergency_alert.dart';

class EmergencyAlertService {
  static EmergencyAlert createAlert({
    required double latitude,
    required double longitude,
    String severity = 'HIGH',
    double confidence = 0.94,
  }) {
    return EmergencyAlert(
      eventId: 'AERS-${DateTime.now().millisecondsSinceEpoch}',
      timestamp: DateTime.now(),
      severity: severity,
      confidence: confidence,
      latitude: latitude,
      longitude: longitude,
      responseStatus: 'Alert prepared',
    );
  }
}
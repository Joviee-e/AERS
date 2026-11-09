class EmergencyAlert {
  final String eventId;
  final DateTime timestamp;
  final String severity;
  final double confidence;
  final double latitude;
  final double longitude;
  final String responseStatus;

  EmergencyAlert({
    required this.eventId,
    required this.timestamp,
    required this.severity,
    required this.confidence,
    required this.latitude,
    required this.longitude,
    required this.responseStatus,
  });

  Map<String, dynamic> toJson() {
    return {
      'eventId': eventId,
      'timestamp': timestamp.toIso8601String(),
      'severity': severity,
      'confidence': confidence,
      'latitude': latitude,
      'longitude': longitude,
      'responseStatus': responseStatus,
    };
  }

  String get formattedPayload {
    return '''
{
  "eventId": "$eventId",
  "timestamp": "${timestamp.toIso8601String()}",
  "severity": "$severity",
  "confidence": $confidence,
  "latitude": $latitude,
  "longitude": $longitude,
  "responseStatus": "$responseStatus"
}
''';
  }
}
class AccidentEvent {
  final DateTime timestamp;
  final String severity;
  final double confidence;
  final double latitude;
  final double longitude;
  final String responseStatus;

  AccidentEvent({
    required this.timestamp,
    required this.severity,
    required this.confidence,
    required this.latitude,
    required this.longitude,
    required this.responseStatus,
  });
}
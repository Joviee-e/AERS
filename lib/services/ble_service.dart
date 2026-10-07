import 'dart:async';

import 'package:flutter_blue_plus/flutter_blue_plus.dart';

class BleService {
  BluetoothDevice? connectedDevice;

  StreamSubscription<List<ScanResult>>? _scanSubscription;
  StreamSubscription<BluetoothConnectionState>? _connectionSubscription;

  bool get isConnected => connectedDevice != null;

  /// Starts scanning for nearby BLE devices.
  Future<List<ScanResult>> scanForDevices({
    Duration timeout = const Duration(seconds: 5),
  }) async {
    final List<ScanResult> results = [];

    await _scanSubscription?.cancel();

    _scanSubscription = FlutterBluePlus.scanResults.listen(
          (scanResults) {
        for (final result in scanResults) {
          final alreadyAdded = results.any(
                (item) => item.device.remoteId == result.device.remoteId,
          );

          if (!alreadyAdded) {
            results.add(result);
          }
        }
      },
    );

    await FlutterBluePlus.startScan(
      timeout: timeout,
    );

    await Future.delayed(timeout);

    await FlutterBluePlus.stopScan();

    return results;
  }

  /// Connects the phone to an ESP32 BLE device.
  Future<void> connect(BluetoothDevice device) async {
    await _connectionSubscription?.cancel();

    connectedDevice = device;

    _connectionSubscription =
        device.connectionState.listen((state) {
          if (state == BluetoothConnectionState.disconnected) {
            connectedDevice = null;
          }
        });

    try {
      await device.connect(
        license: License.nonprofit,
        autoConnect: false,
      );
    } catch (e) {
      connectedDevice = null;
      rethrow;
    }
  }

  /// Disconnects from the currently connected ESP32.
  Future<void> disconnect() async {
    final device = connectedDevice;

    if (device != null) {
      await device.disconnect();
    }

    connectedDevice = null;
  }

  /// Releases BLE resources.
  Future<void> dispose() async {
    await _scanSubscription?.cancel();
    await _connectionSubscription?.cancel();

    _scanSubscription = null;
    _connectionSubscription = null;
  }
}
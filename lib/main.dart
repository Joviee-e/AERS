import 'package:flutter/material.dart';

void main() {
  runApp(const AersApp());
}

class AersApp extends StatelessWidget {
  const AersApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'AERS',
      theme: ThemeData(
        colorScheme: ColorScheme.fromSeed(
          seedColor: Colors.red,
        ),
        useMaterial3: true,
      ),
      home: const AersHomePage(),
    );
  }
}

class AersHomePage extends StatelessWidget {
  const AersHomePage({super.key});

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

            // Project title
            const Text(
              'Accident Emergency Response System',
              textAlign: TextAlign.center,
              style: TextStyle(
                fontSize: 20,
                fontWeight: FontWeight.bold,
              ),
            ),

            const SizedBox(height: 25),

            // Main system status
            Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  children: const [
                    Icon(
                      Icons.shield_outlined,
                      size: 60,
                      color: Colors.green,
                    ),

                    SizedBox(height: 12),

                    Text(
                      'SYSTEM STATUS',
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.bold,
                      ),
                    ),

                    SizedBox(height: 6),

                    Text(
                      'NORMAL',
                      style: TextStyle(
                        fontSize: 26,
                        fontWeight: FontWeight.bold,
                        color: Colors.green,
                      ),
                    ),
                  ],
                ),
              ),
            ),

            const SizedBox(height: 20),

            // ESP32 connection
            _StatusCard(
              icon: Icons.bluetooth,
              title: 'ESP32',
              status: 'Disconnected',
              statusColor: Colors.red,
            ),

            const SizedBox(height: 12),

            // GPS status
            _StatusCard(
              icon: Icons.location_on,
              title: 'GPS',
              status: 'Not available',
              statusColor: Colors.red,
            ),

            const SizedBox(height: 12),

            // Internet status
            _StatusCard(
              icon: Icons.wifi,
              title: 'Internet',
              status: 'Not connected',
              statusColor: Colors.red,
            ),

            const SizedBox(height: 25),

            // Current event
            Card(
              child: Padding(
                padding: const EdgeInsets.all(20),
                child: Column(
                  children: const [
                    Text(
                      'CURRENT EVENT',
                      style: TextStyle(
                        fontSize: 14,
                        fontWeight: FontWeight.bold,
                      ),
                    ),

                    SizedBox(height: 10),

                    Text(
                      'No active accident',
                      style: TextStyle(
                        fontSize: 18,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}


/// Reusable status card used for ESP32, GPS and Internet.
class _StatusCard extends StatelessWidget {
  final IconData icon;
  final String title;
  final String status;
  final Color statusColor;

  const _StatusCard({
    required this.icon,
    required this.title,
    required this.status,
    required this.statusColor,
  });

  @override
  Widget build(BuildContext context) {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Row(
          children: [

            Icon(
              icon,
              size: 32,
            ),

            const SizedBox(width: 16),

            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    title,
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.bold,
                    ),
                  ),

                  const SizedBox(height: 4),

                  Text(
                    status,
                    style: TextStyle(
                      color: statusColor,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ],
              ),
            ),

            Icon(
              Icons.circle,
              size: 14,
              color: statusColor,
            ),
          ],
        ),
      ),
    );
  }
}
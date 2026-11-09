import 'package:flutter/material.dart';
import 'screens/home_screen.dart';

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
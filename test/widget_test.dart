import 'package:flutter_test/flutter_test.dart';

import 'package:app/main.dart';

void main() {
  testWidgets('AERS app loads', (WidgetTester tester) async {
    await tester.pumpWidget(const AersApp());

    expect(find.text('AERS'), findsOneWidget);
  });
}
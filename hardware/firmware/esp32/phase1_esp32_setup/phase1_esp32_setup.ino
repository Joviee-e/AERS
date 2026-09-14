void setup() {
  Serial.begin(115200);

  delay(1000);

  Serial.println();
  Serial.println("================================");
  Serial.println("AERS ESP32-S3 PHASE 1 TEST");
  Serial.println("ESP32 software setup successful");
  Serial.println("================================");
}

void loop() {
  Serial.println("AERS ESP32 is running...");
  delay(2000);
}
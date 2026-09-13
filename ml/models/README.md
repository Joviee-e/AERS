# Trained Model Registry (`models/`)

This directory will store exported, quantized model binaries and C-header weight arrays ready for deployment onto the ESP32-S3 microcontroller.

---

## 1. Expected Artifacts

- `model_vX.tflite`: Quantized INT8 TensorFlow Lite model file.
- `model_vX.h`: C-byte array generated via `xxd -i model.tflite` containing model weights and tensor structure.
- `model_metadata.json`: Documentation of training parameters, accuracy, model size, and date trained.

> [!NOTE]
> Currently empty. Models will be placed here once real data collection and evaluation milestones are completed.

---

## 2. Ownership

- **Lead Owner**: **Person 1**

---

## 3. What NOT to Commit

- Uncompressed heavy checkpoints (`.ckpt`, `.h5` files > 20 MB).
- Unquantized 32-bit floating point models that exceed microcontroller RAM limits.

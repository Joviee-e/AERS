# Machine Learning Pipeline — TinyML Crash Detection

This directory contains the machine learning lifecycle for training an on-device accident detection model for the AERS system.

> [!IMPORTANT]
> **Status Notice**:
> Do **NOT** create or commit a machine learning model at this stage. This directory contains only the structural blueprint and documentation for the ML pipeline. Real sensor data must be gathered and validated before model training commences.

---

## 1. Machine Learning Lifecycle Architecture

```
[ Sensor Data Collection ]
  ├── Normal Riding (Cruising, Turning, Speed Bumps, Rough Roads, Hard Braking)
  └── Simulated Impact/Fall (Controlled tilt, drop, abrupt deceleration)
        ↓
[ Preprocessing & Filtering ]
  ├── Low-pass Butterworth filtering (high-frequency noise rejection)
  └── Axis normalization & calibration offset removal
        ↓
[ Windowing (Sliding Window Buffer) ]
  ├── Window length: 1.0 – 2.0 seconds (e.g., 64 or 128 samples at 50 Hz)
  └── Overlap stride: 50% overlap for continuous time-series monitoring
        ↓
[ Feature Extraction / Input Shaping ]
  ├── Statistical features (Mean, Std Dev, Min, Max, Energy, Zero-Crossing Rate, Jerk)
  └── OR 2D Tensor shape (Samples × 6 Axes) for 1D-CNN / Depthwise Separable Conv
        ↓
[ Model Training & Optimization ]
  ├── Google Colab / Local Workstation training
  ├── Architectures: Dense MLP or 1D-CNN (TinyML compliant)
  └── Regularization: Dropout, Batch Normalization, Weight Decay
        ↓
[ Evaluation & Validation ]
  ├── Metrics: Precision, Recall, F1-score, ROC-AUC
  └── False positive mitigation: Heavy penalty on misclassifying potholes/bumps as crashes
        ↓
[ Model Quantization & Conversion ]
  ├── Post-Training Quantization (PTQ) to INT8 via TensorFlow Lite
  └── Export to flatbuffer `.tflite`
        ↓
[ ESP32 Embedded Deployment ]
  ├── Convert `.tflite` flatbuffer to C-byte array header (`xxd -i model.tflite > model_data.h`)
  └── Run inference using TensorFlow Lite for Microcontrollers (TFLM) on ESP32-S3
```

---

## 2. Pipeline Phase Details

### Phase 1: Data Collection
- Accelerometer (g) and Gyroscope (°/s) data will be recorded across 6 axes: $A_x, A_y, A_z, G_x, G_y, G_z$.
- Class 0 (Non-Accident): Smooth riding, idling at red lights, sudden emergency braking, speed bumps, potholes, uneven cobblestone roads, sharp turns.
- Class 1 (Accident): High-G direct impact, lateral slide/fall (low-side / high-side), bike rollover with prolonged abnormal tilt angle.

### Phase 2: Preprocessing
- Removal of static sensor biases determined during initial stationary calibration.
- Noise reduction using digital low-pass filtering to eliminate engine vibration harmonics.

### Phase 3: Windowing
- Continuous sensor streaming is segmented using fixed-size sliding windows (e.g., 64 samples at 50 Hz = 1.28 seconds).
- 50% overlap between adjacent windows ensures impact peaks falling on window boundaries are not split and missed.

### Phase 4: Feature Extraction / Representation
- Time-domain and frequency-domain feature sets (magnitude vector $A_{mag} = \sqrt{A_x^2 + A_y^2 + A_z^2}$, rotational energy $G_{mag}$, jerk $dA/dt$), or direct temporal feeds into a lightweight 1D Convolutional Neural Network.

### Phase 5: Model Training
- Executed on Google Colab or local developer machine.
- Strict limit on parameter count (< 30,000 parameters) and RAM footprint (< 40 KB tensor arena) to ensure seamless execution on the ESP32-S3.

### Phase 6: Evaluation
- Strict focus on minimizing **False Positives** (reporting an accident when none occurred) to avoid dispatching panic alerts for simple road irregularities.
- Comprehensive test set validation against unseen road conditions.

### Phase 7: Model Conversion & Quantization
- Converting FP32 weights to INT8 representations using TensorFlow Lite converter.
- Validating quantized accuracy against full-precision floating-point baselines.

### Phase 8: Deployment to ESP32-S3
- Exporting model binary as a C byte array (`model_data.h`).
- Linking into `hardware/firmware/include/` and invoking via TFLM inference engine.

---

## 3. Directory Layout

- `dataset/`: Collection schemas, data format guidelines, and metadata.
- `notebooks/`: Jupyter and Colab notebooks for exploration and training.
- `training/`: Reusable Python training scripts, data loaders, and export tools.
- `models/`: Exported quantized models (`.tflite`) and C-array headers (`.h`).

---

## 4. Subsystem Ownership

- **Lead Owner**: **Person 1**
- **Collaborators**: All team members (assisting in raw sensor data collection under diverse conditions)

---

## 5. What NOT to Commit

- Multi-gigabyte uncompressed raw sensor recordings (host externally on Google Drive or S3, keep sample subsets or manifests here).
- Heavy training checkpoint files (`.ckpt`, `.pth`, `.h5` > 50 MB).
- Virtual environment directories (`venv/`, `.venv/`).
- Actual unvalidated dummy models.

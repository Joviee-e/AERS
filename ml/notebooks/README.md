# Machine Learning Notebooks (`notebooks/`)

This directory will store Jupyter (`.ipynb`) notebooks used for exploratory data analysis (EDA), feature engineering, visualization, and cloud-based training in Google Colab.

---

## 1. Planned Notebooks

1. `01_exploratory_data_analysis.ipynb`:
   - Inspect IMU time series waveforms.
   - Frequency spectrum analysis (FFT) of road vibrations vs crash shocks.
2. `02_feature_engineering_and_windowing.ipynb`:
   - Implement sliding window segmentation.
   - Extract time-domain and frequency-domain feature sets.
3. `03_model_training_and_evaluation.ipynb`:
   - Model architecture experimentation (Dense Neural Network vs 1D-CNN).
   - Precision/Recall tuning and confusion matrix generation.
4. `04_quantization_and_tflite_export.ipynb`:
   - INT8 post-training quantization.
   - Size and latency benchmarking.
   - Conversion to C-byte arrays (`model_data.h`).

---

## 2. Ownership

- **Lead Owner**: **Person 1**

---

## 3. What NOT to Commit

- Notebook checkpoints (`.ipynb_checkpoints/`).
- Notebooks with large embedded base64 image outputs or gigabyte-scale data dumps.

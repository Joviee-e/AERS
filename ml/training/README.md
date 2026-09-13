# Model Training Scripts (`training/`)

This directory will store reproducible Python training modules, dataset loader utilities, and command-line scripts for model training.

---

## 1. Planned Scripts

- `data_loader.py`: Windowing generator, dataset batching, and train/val/test splitting.
- `train.py`: Main CLI training script accepting arguments (epochs, batch size, learning rate).
- `evaluate.py`: Standalone evaluation script outputting confusion matrix and classification reports.
- `export_tflite.py`: Automated quantization pipeline converting Keras/PyTorch models to TensorFlow Lite.

---

## 2. Ownership

- **Lead Owner**: **Person 1**

---

## 3. What NOT to Commit

- Python virtual environments (`venv/`, `.venv/`).
- Python cache directories (`__pycache__/`, `*.pyc`).

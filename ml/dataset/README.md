# ML Dataset (`dataset/`)

This directory contains data schemas, sample data headers, recording manifests, and guidelines for collecting IMU sensor datasets for crash detection.

---

## 1. Expected Data Format

Each recorded session should be saved as a CSV file with the following column headers:

```csv
timestamp_ms,ax,ay,az,gx,gy,gz,label
1020,0.02,0.98,0.12,0.5,-1.2,0.3,0
```

- `timestamp_ms`: Relative milliseconds from recording start.
- `ax, ay, az`: Accelerometer readings in units of G ($1\text{G} \approx 9.81\text{ m/s}^2$).
- `gx, gy, gz`: Gyroscope readings in degrees per second (°/s).
- `label`:
  - `0`: Normal riding (cruising, turning, braking, bumps).
  - `1`: Accident event (high-impact collision, rollover, fall).

---

## 2. Data Collection Protocol

- Sensor sampling rate must be locked to **50 Hz** (20 ms interval) or **100 Hz** (10 ms interval).
- Data files should be split into `train`, `validation`, and `test` directories.
- Real-world riding sessions should cover varied road types (smooth asphalt, cobblestones, speed breakers, potholes).

---

## 3. Ownership

- **Lead Owner**: **Person 1**

---

## 4. What NOT to Commit

- Massive raw video files or gigabyte-scale uncompressed CSV files.
- Unlabeled or corrupted recordings.

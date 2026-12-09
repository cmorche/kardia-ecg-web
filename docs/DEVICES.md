# Supported Devices & Connection Guide

## 1. KardiaMobile 6L (`AC-019`) — 6-Lead Mode (BLE)

1. **Free the Single BLE Bond:** Quit the official Kardia mobile app (or temporarily toggle off phone Bluetooth). The 6L stores only **one active BLE bond**.
   - If your browser stalls with *Insufficient Authentication* (`ATT Error 5`), forget the 6L in your phone's Bluetooth settings, remove the **CR2016 coin cell** for ~15 seconds to clear the bond, reinsert the battery, and pair directly with your computer/device.
2. **Wake Immediately Before Connecting:** The 6L has no power button and only advertises briefly when touched. Rest your thumbs on the two top metal electrodes right before clicking **Connect 6L & Record**, and accept any OS Bluetooth pairing prompt.
3. **Orientation & Electrode Contact:**
   - Keep the center triangle symbol pointing upright/away from your torso so **Left Hand** touches the left pad (`LA`) and **Right Hand** touches the right pad (`RA`). Reversing the bar inverts `Lead I` and `aVR`.
   - Press the underside 3rd electrode gently against bare skin on your **left knee or inner left ankle (`LL`)** for 30 seconds.

### Linux + BlueZ Tip
- In Chrome/Chromium/Brave on Linux, enable `chrome://flags/#enable-experimental-web-platform-features`.
- Pair and trust the device once via desktop Bluetooth settings or `bluetoothctl` if Web Bluetooth requires an encrypted bond for the vendor `ac06000x` characteristics.

---

## 2. KardiaMobile 6L — 1-Lead Hand-to-Hand Posture

If bare knee/ankle contact isn't convenient, you can rest the 6L on a table and touch only the two top electrodes:
- **Channel 1 (`Lead I`)** records cleanly.
- **Channel 2 (`Lead II`)** floats near ADC rail (`> ±20,000` raw counts), which the app automatically detects—flagging the bottom-electrode open circuit and falling back to **Lead I** for beat detection and strip inspection.
- Choose **Single-Lead Continuous (`3 × 10 s`)** when exporting a PDF/SVG report from a hand-to-hand capture.

---

## 3. KardiaMobile Classic (`AC-009`) — 19 kHz Ultrasonic FM

1. Place the `AC-009` card **`2–5 cm`** from your phone or laptop microphone (facing the mic port).
2. Click **Record 19 kHz Audio** and grant Microphone permission.
3. Rest two fingers of each hand lightly on the left and right metal pads—the card activates automatically and emits an inaudible `19.0 kHz` FM carrier (`±200 Hz/mV`).
4. Watch the **Carrier Lock SNR** bar turn green (`> +8 dB`); hold still until the countdown auto-stops (default `30 s`).
5. **Tip:** If your OS forces aggressive voice noise suppression that attenuates `19 kHz`, record a raw `48 kHz` uncompressed `.wav` externally and drag-and-drop it onto the page.

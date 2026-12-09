/**
 * Kardia ECG Suite — Unified Signal Processing, Median-Beat & Automated Overview Engine (dsp.js)
 *
 * Credits & Open-Source Attribution:
 *   - ShaneBreazeale/kardia-rs (MIT OR Apache-2.0):
 *     https://github.com/ShaneBreazeale/kardia-rs
 *     Aligned median-beat delineation, Bazett + Fridericia QTc, Einthoven orthogonal P/QRS/T
 *     frontal axes, confidence-gated technical quality, and research rhythm-similarity framing.
 *   - joshuamcateer/kardiadecode & KardiaDecode v1.7:
 *     https://github.com/joshuamcateer/kardiadecode
 *     19 kHz ultrasonic FM (200 Hz/mV) quadrature demodulation, Welch FFT, filtfilt & db4 wavelet.
 *   - Skjld-labs/kardia-ecg-reader-macos-public:
 *     https://github.com/Skjld-labs/kardia-ecg-reader-macos-public
 *
 * Experimental research & educational signal processing — NOT for clinical diagnosis or treatment.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.KardiaDSP = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  const TARGET_FM_ECG_FS = 600;
  const PROVISIONAL_6L_COUNTS_PER_MV = 6553.6;
  const SQRT_3 = Math.sqrt(3);

  // =========================================================================
  // Statistical Helpers, Radix-2 FFT & Welch PSD
  // =========================================================================

  function medianArray(arr) {
    const n = arr.length;
    if (!n) return 0;
    const copy = Float64Array.from(arr);
    copy.sort();
    const mid = n >> 1;
    return (n & 1) ? copy[mid] : 0.5 * (copy[mid - 1] + copy[mid]);
  }

  function approxPercentile(arr, p, maxSamples) {
    const limit = maxSamples || 4096;
    const n = arr.length;
    if (!n) return 0;
    const step = Math.max(1, Math.floor(n / limit));
    const subLen = Math.ceil(n / step);
    const sub = new Float32Array(subLen);
    for (let i = 0, j = 0; i < n; i += step, j++) sub[j] = arr[i];
    sub.sort();
    return sub[Math.min(subLen - 1, Math.max(0, Math.floor(subLen * p)))];
  }

  function fftRadix2(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1;
      const ang = (-2 * Math.PI) / len;
      const wLenRe = Math.cos(ang);
      const wLenIm = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let wRe = 1.0, wIm = 0.0;
        for (let j = 0; j < half; j++) {
          const uRe = re[i + j];
          const uIm = im[i + j];
          const idxH = i + j + half;
          const vRe = re[idxH] * wRe - im[idxH] * wIm;
          const vIm = re[idxH] * wIm + im[idxH] * wRe;
          re[i + j] = uRe + vRe;
          im[i + j] = uIm + vIm;
          re[idxH] = uRe - vRe;
          im[idxH] = uIm - vIm;
          const nextWRe = wRe * wLenRe - wIm * wLenIm;
          wIm = wRe * wLenIm + wIm * wLenRe;
          wRe = nextWRe;
        }
      }
    }
  }

  function computeWelchSpectrum(signal, fs, nfft) {
    const N = nfft || 4096;
    const half = N >> 1;
    const psd = new Float64Array(half + 1);
    const re = new Float64Array(N);
    const im = new Float64Array(N);
    const win = new Float64Array(N);
    let winPower = 0;
    for (let i = 0; i < N; i++) {
      const w = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
      win[i] = w;
      winPower += w * w;
    }

    const hop = N >> 1;
    const maxSegments = 24;
    const totalPossible = Math.max(1, Math.floor((signal.length - N) / hop) + 1);
    const stepSeg = Math.max(1, Math.floor(totalPossible / maxSegments));
    let segCount = 0;
    const invWin = 1 / winPower;

    for (let s = 0; s < totalPossible && segCount < maxSegments; s += stepSeg) {
      const start = Math.min(s * hop, Math.max(0, signal.length - N));
      re.fill(0);
      im.fill(0);
      const lim = Math.min(N, signal.length - start);
      for (let i = 0; i < lim; i++) re[i] = signal[start + i] * win[i];
      fftRadix2(re, im);
      for (let k = 0; k <= half; k++) psd[k] += (re[k] * re[k] + im[k] * im[k]) * invWin;
      segCount++;
    }

    const freqs = new Float32Array(half + 1);
    const db = new Float32Array(half + 1);
    const scale = 1 / Math.max(1, segCount);
    for (let k = 0; k <= half; k++) {
      freqs[k] = (k * fs) / N;
      db[k] = 10 * Math.log10(psd[k] * scale + 1e-18);
    }
    return { freqs: freqs, db: db, psd: psd };
  }

  function bandPower(psd, fs, nfft, fLow, fHigh) {
    const k0 = Math.max(0, Math.floor((fLow * nfft) / fs));
    const k1 = Math.min(psd.length - 1, Math.ceil((fHigh * nfft) / fs));
    let sum = 0, count = 0;
    for (let k = k0; k <= k1; k++) { sum += psd[k]; count++; }
    return count > 0 ? sum / count : 0;
  }

  // =========================================================================
  // In-Place Zero-Phase Biquad Filters, Ultrasonic Isolation & db4 Wavelet
  // =========================================================================

  function biquadCoeffs(type, fs, f0, Q) {
    const qVal = Q !== undefined ? Q : 0.70710678;
    const w0 = (2 * Math.PI * f0) / fs;
    const cosW = Math.cos(w0);
    const sinW = Math.sin(w0);
    const alpha = sinW / (2 * qVal);
    let b0, b1, b2, a0, a1, a2;

    if (type === 'lowpass') {
      b0 = (1 - cosW) * 0.5; b1 = 1 - cosW; b2 = (1 - cosW) * 0.5;
      a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha;
    } else if (type === 'highpass') {
      b0 = (1 + cosW) * 0.5; b1 = -(1 + cosW); b2 = (1 + cosW) * 0.5;
      a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha;
    } else if (type === 'bandpass') {
      b0 = alpha; b1 = 0; b2 = -alpha;
      a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha;
    } else {
      b0 = 1; b1 = -2 * cosW; b2 = 1;
      a0 = 1 + alpha; a1 = -2 * cosW; a2 = 1 - alpha;
    }
    const invA0 = 1 / a0;
    return { b0: b0 * invA0, b1: b1 * invA0, b2: b2 * invA0, a1: a1 * invA0, a2: a2 * invA0 };
  }

  function applyBiquadInPlace(buf, c) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const b0 = c.b0, b1 = c.b1, b2 = c.b2, a1 = c.a1, a2 = c.a2;
    for (let i = 0; i < buf.length; i++) {
      const x0 = buf[i];
      const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      buf[i] = y0;
      x2 = x1; x1 = x0; y2 = y1; y1 = y0;
    }
    return buf;
  }

  function filtfiltBiquad(x, c) {
    const n = x.length;
    if (n < 12) return new Float32Array(x);
    const pad = Math.min(60, n - 1);
    const work = new Float32Array(n + 2 * pad);
    const xStart = x[0], xEnd = x[n - 1];
    for (let i = 0; i < pad; i++) work[i] = 2 * xStart - x[pad - i];
    work.set(x, pad);
    for (let i = 0; i < pad; i++) work[pad + n + i] = 2 * xEnd - x[n - 2 - i];

    applyBiquadInPlace(work, c);
    work.reverse();
    applyBiquadInPlace(work, c);
    work.reverse();
    return work.slice(pad, pad + n);
  }

  function isolateUltrasonicBand(audio, fs, fc) {
    const center = fc || 19000;
    if (fs < 40000 || audio.length < 128) return new Float32Array(audio);
    const fLow = Math.max(12000, center - 1800);
    const fHigh = Math.min(fs * 0.48, center + 1800);
    const hp = biquadCoeffs('highpass', fs, fLow, 0.7071);
    let out = filtfiltBiquad(audio, hp);
    out = filtfiltBiquad(out, hp);
    if (fHigh < fs * 0.47) {
      out = filtfiltBiquad(out, biquadCoeffs('lowpass', fs, fHigh, 0.7071));
    }
    return out;
  }

  const DB4_H0 = 0.4829629131445341, DB4_H1 = 0.8365163037378079;
  const DB4_H2 = 0.2241438680420134, DB4_H3 = -0.1294095225512604;
  const DB4_G0 = DB4_H3, DB4_G1 = -DB4_H2, DB4_G2 = DB4_H1, DB4_G3 = -DB4_H0;

  function dwtDb4Step(arr) {
    const n = arr.length, half = n >> 1;
    const approx = new Float64Array(half);
    const detail = new Float64Array(half);
    for (let i = 0; i < half; i++) {
      const i0 = i << 1;
      const v0 = arr[i0], v1 = arr[(i0 + 1) % n], v2 = arr[(i0 + 2) % n], v3 = arr[(i0 + 3) % n];
      approx[i] = DB4_H0 * v0 + DB4_H1 * v1 + DB4_H2 * v2 + DB4_H3 * v3;
      detail[i] = DB4_G0 * v0 + DB4_G1 * v1 + DB4_G2 * v2 + DB4_G3 * v3;
    }
    return { approx: approx, detail: detail };
  }

  function idwtDb4Step(approx, detail) {
    const half = approx.length, n = half << 1;
    const out = new Float64Array(n);
    for (let i = 0; i < half; i++) {
      const a = approx[i], d = detail[i], i0 = i << 1;
      out[i0] += DB4_H0 * a + DB4_G0 * d;
      out[(i0 + 1) % n] += DB4_H1 * a + DB4_G1 * d;
      out[(i0 + 2) % n] += DB4_H2 * a + DB4_G2 * d;
      out[(i0 + 3) % n] += DB4_H3 * a + DB4_G3 * d;
    }
    return out;
  }

  function waveletDenoiseDb4(signal, mode) {
    if (!mode || mode === 'off' || signal.length < 64) {
      return { output: new Float32Array(signal), sigma: 0 };
    }
    const levels = 4, block = 1 << levels, n = signal.length;
    const paddedLen = Math.ceil(n / block) * block;
    let cur = new Float64Array(paddedLen);
    cur.set(signal);
    const lastVal = signal[n - 1] || 0;
    for (let i = n; i < paddedLen; i++) cur[i] = lastVal;

    const details = [];
    for (let l = 0; l < levels; l++) {
      const step = dwtDb4Step(cur);
      details.push(step.detail);
      cur = step.approx;
    }

    const absD0 = new Float64Array(details[0].length);
    for (let i = 0; i < absD0.length; i++) absD0[i] = Math.abs(details[0][i]);
    const sigma = medianArray(absD0) / 0.6745;
    const mult = mode === 'gentle' ? 0.6 : (mode === 'aggressive' ? 1.5 : 1.0);
    const thr = mult * sigma * Math.sqrt(2 * Math.log(Math.max(2, n)));

    for (let l = 0; l < levels; l++) {
      const d = details[l];
      const levelThr = thr * (l === 0 ? 1.0 : (l === 1 ? 0.85 : 0.65));
      for (let i = 0; i < d.length; i++) {
        const v = d[i];
        const mag = Math.abs(v) - levelThr;
        d[i] = mag > 0 ? (v < 0 ? -mag : mag) : 0;
      }
    }
    for (let l = levels - 1; l >= 0; l--) cur = idwtDb4Step(cur, details[l]);
    const output = new Float32Array(n);
    for (let i = 0; i < n; i++) output[i] = cur[i];
    return { output: output, sigma: sigma };
  }

  // =========================================================================
  // Fused Zero-Allocation Quadrature I/Q 19 kHz FM Demodulator
  // =========================================================================

  function demodulateKardiaFM(audio, fs, fc, calHzPerMv, skipPreIsolate) {
    const center = fc || 19000;
    const cal = calHzPerMv || 200;
    const rf = skipPreIsolate ? audio : isolateUltrasonicBand(audio, fs, center);
    const n = rf.length;

    const decim = Math.max(1, Math.round(fs / TARGET_FM_ECG_FS));
    const ecgFs = fs / decim;
    const outLen = Math.floor(n / decim);
    const rawMv = new Float32Array(outLen);
    const carrierTrace = new Float32Array(outLen);
    const envTrace = new Float32Array(outLen);
    if (outLen === 0) return { rawMv: rawMv, carrierTrace: carrierTrace, envTrace: envTrace, ecgFs: ecgFs };

    const omega = (2 * Math.PI * center) / fs;
    const stepCos = Math.cos(omega), stepSin = Math.sin(omega);
    let oscC = 1.0, oscS = 0.0;

    const lp = biquadCoeffs('lowpass', fs, Math.min(1200, fs * 0.2), 0.7071);
    const b0 = lp.b0, b1 = lp.b1, b2 = lp.b2, a1 = lp.a1, a2 = lp.a2;

    let i1x1 = 0, i1x2 = 0, i1y1 = 0, i1y2 = 0, i2x1 = 0, i2x2 = 0, i2y1 = 0, i2y2 = 0;
    let q1x1 = 0, q1x2 = 0, q1y1 = 0, q1y2 = 0, q2x1 = 0, q2x2 = 0, q2y1 = 0, q2y2 = 0;

    const freqScale = fs / (2 * Math.PI);
    const invCal = 1 / cal;
    let prevI = 0, prevQ = 0, sampleIdx = 0;

    for (let o = 0; o < outLen; o++) {
      let dfSum = 0, envSum = 0;
      for (let k = 0; k < decim; k++) {
        const s = rf[sampleIdx];
        const mixI = s * oscC;
        const mixQ = -s * oscS;
        const nextC = oscC * stepCos - oscS * stepSin;
        const nextS = oscS * stepCos + oscC * stepSin;
        oscC = nextC; oscS = nextS;
        if ((sampleIdx & 1023) === 1023) {
          const invMag = 1 / Math.hypot(oscC, oscS);
          oscC *= invMag; oscS *= invMag;
        }

        const i1y0 = b0 * mixI + b1 * i1x1 + b2 * i1x2 - a1 * i1y1 - a2 * i1y2;
        i1x2 = i1x1; i1x1 = mixI; i1y2 = i1y1; i1y1 = i1y0;
        const curI = b0 * i1y0 + b1 * i2x1 + b2 * i2x2 - a1 * i2y1 - a2 * i2y2;
        i2x2 = i2x1; i2x1 = i1y0; i2y2 = i2y1; i2y1 = curI;

        const q1y0 = b0 * mixQ + b1 * q1x1 + b2 * q1x2 - a1 * q1y1 - a2 * q1y2;
        q1x2 = q1x1; q1x1 = mixQ; q1y2 = q1y1; q1y1 = q1y0;
        const curQ = b0 * q1y0 + b1 * q2x1 + b2 * q2x2 - a1 * q2y1 - a2 * q2y2;
        q2x2 = q2x1; q2x1 = q1y0; q2y2 = q2y1; q2y1 = curQ;

        if (sampleIdx === 0) { prevI = curI; prevQ = curQ; }
        const re = curI * prevI + curQ * prevQ;
        const im = curQ * prevI - curI * prevQ;
        let df = Math.atan2(im, re) * freqScale;
        if (df > 1500) df = 1500;
        else if (df < -1500) df = -1500;

        dfSum += df;
        envSum += Math.hypot(curI, curQ);
        prevI = curI; prevQ = curQ;
        sampleIdx++;
      }
      const meanDf = dfSum / decim;
      rawMv[o] = meanDf * invCal;
      carrierTrace[o] = center + meanDf;
      envTrace[o] = envSum / decim;
    }

    let mean = 0;
    for (let i = 0; i < outLen; i++) mean += rawMv[i];
    mean /= outLen;
    for (let i = 0; i < outLen; i++) rawMv[i] -= mean;
    return { rawMv: rawMv, carrierTrace: carrierTrace, envTrace: envTrace, ecgFs: ecgFs };
  }

  function filterEcgBaseband(rawSignal, ecgFs, options) {
    const opts = options || {};
    const bpMode = opts.bandpass || 'standard';
    const notchMode = opts.notch || 'auto';
    const wavMode = opts.wavelet || 'standard';
    const invert = Boolean(opts.invertPolarity);

    let sig = new Float32Array(rawSignal);
    if (bpMode === 'standard') {
      sig = filtfiltBiquad(sig, biquadCoeffs('highpass', ecgFs, 0.52, 0.7071));
      sig = filtfiltBiquad(sig, biquadCoeffs('lowpass', ecgFs, 40, 0.7071));
    } else if (bpMode === 'diagnostic') {
      sig = filtfiltBiquad(sig, biquadCoeffs('highpass', ecgFs, 0.05, 0.7071));
      sig = filtfiltBiquad(sig, biquadCoeffs('lowpass', ecgFs, 40, 0.7071));
    } else if (bpMode === 'monitor') {
      sig = filtfiltBiquad(sig, biquadCoeffs('highpass', ecgFs, 1.0, 0.7071));
      sig = filtfiltBiquad(sig, biquadCoeffs('lowpass', ecgFs, 30, 0.7071));
    } else {
      // Unfiltered mode: remove only constant median offset (matching kardia-rs report behavior)
      const med = medianArray(sig);
      for (let i = 0; i < sig.length; i++) sig[i] -= med;
    }

    if (notchMode === 'auto' || notchMode === '60') {
      if (60 < ecgFs * 0.48) sig = filtfiltBiquad(sig, biquadCoeffs('notch', ecgFs, 60, 25));
      if (notchMode === 'auto' && 120 < ecgFs * 0.48) sig = filtfiltBiquad(sig, biquadCoeffs('notch', ecgFs, 120, 25));
    }
    if (notchMode === 'auto' || notchMode === '50') {
      if (50 < ecgFs * 0.48) sig = filtfiltBiquad(sig, biquadCoeffs('notch', ecgFs, 50, 25));
      if (notchMode === 'auto' && 100 < ecgFs * 0.48) sig = filtfiltBiquad(sig, biquadCoeffs('notch', ecgFs, 100, 25));
    }

    const wavRes = waveletDenoiseDb4(sig, bpMode === 'bypass' ? 'off' : wavMode);
    const out = wavRes.output;
    if (invert) {
      for (let i = 0; i < out.length; i++) out[i] = -out[i];
    }
    return { denoised: out, sigma: wavRes.sigma };
  }

  // =========================================================================
  // Beat Detection, kardia-rs Aligned Median Complex & P/QRS/T Delineation
  // =========================================================================

  function msToSamples(ms, fs) {
    return Math.max(1, Math.round((ms * fs) / 1000));
  }

  function centeredMovingAverage(arr, win) {
    const n = arr.length;
    const radius = win >> 1;
    const prefix = new Float64Array(n + 1);
    for (let i = 0; i < n; i++) prefix[i + 1] = prefix[i] + arr[i];
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const s = Math.max(0, i - radius);
      const e = Math.min(n, i + radius + 1);
      out[i] = (prefix[e] - prefix[s]) / (e - s);
    }
    return out;
  }

  function computeEinthovenAxisDeg(smoothI, smoothII, baseI, baseII, onset, offset) {
    if (!smoothII || onset >= offset || offset > smoothI.length) return null;
    let areaI = 0, areaII = 0;
    for (let k = onset; k < offset; k++) {
      areaI += (smoothI[k] - baseI);
      areaII += (smoothII[k] - baseII);
    }
    const y = (2.0 * areaII - areaI) / SQRT_3;
    const mag = Math.hypot(areaI, y);
    if (mag <= 1e-9) return null;
    let deg = Math.round((Math.atan2(y, areaI) * 180) / Math.PI);
    if (deg > 180) deg -= 360;
    else if (deg <= -180) deg += 360;
    return deg;
  }

  /**
   * Build aligned median complex across qualifying beats and delineate global
   * PR, QRS, QT, QTcB (Bazett), QTcF (Fridericia), P/QRS/T frontal axes, and J+60ms ST offset.
   * Ported & adapted from ShaneBreazeale/kardia-rs `crates/kardia-cli/src/ecg_analysis.rs`.
   */
  function delineateMedianComplex(leadI, leadII, rPeaks, fs, rrCv) {
    const pre = msToSamples(350, fs);
    const post = msToSamples(600, fs);
    const len = pre + post + 1;
    const validPeaks = [];
    for (let i = 0; i < rPeaks.length; i++) {
      const p = rPeaks[i];
      if (p >= pre && p + post < leadI.length) validPeaks.push(p);
    }
    if (validPeaks.length < 3) {
      return { quality: 'INSUFFICIENT', medianBeats: validPeaks.length };
    }

    const medI = new Float64Array(len);
    const medII = leadII ? new Float64Array(len) : null;
    const scratch = new Float64Array(validPeaks.length);

    for (let off = 0; off < len; off++) {
      for (let b = 0; b < validPeaks.length; b++) scratch[b] = leadI[validPeaks[b] - pre + off];
      medI[off] = medianArray(scratch);
      if (medII) {
        for (let b = 0; b < validPeaks.length; b++) scratch[b] = leadII[validPeaks[b] - pre + off];
        medII[off] = medianArray(scratch);
      }
    }

    const smoothWin = Math.max(3, msToSamples(17, fs)) | 1;
    const smI = centeredMovingAverage(medI, smoothWin);
    const smII = medII ? centeredMovingAverage(medII, smoothWin) : null;

    const leadEdge = msToSamples(83, fs);
    const trailEdge = msToSamples(67, fs);
    const edgeVals = function (arr) {
      const out = [];
      for (let i = 0; i < Math.min(leadEdge, arr.length); i++) out.push(arr[i]);
      for (let i = Math.max(0, arr.length - trailEdge); i < arr.length; i++) out.push(arr[i]);
      return medianArray(out);
    };

    const baseI = edgeVals(smI);
    const baseII = smII ? edgeVals(smII) : 0;

    const vecMag = new Float64Array(len);
    const vecSlope = new Float64Array(len);
    for (let i = 0; i < len; i++) {
      const di = smI[i] - baseI;
      const dii = smII ? (smII[i] - baseII) : 0;
      vecMag[i] = Math.hypot(di, dii);
      if (i > 0) {
        const sI = smI[i] - smI[i - 1];
        const sII = smII ? (smII[i] - smII[i - 1]) : 0;
        vecSlope[i] = Math.hypot(sI, sII);
      }
    }

    const slopeNoise = Math.max(1e-9, edgeVals(vecSlope));
    const ampNoise = Math.max(1e-9, edgeVals(vecMag));

    const center = pre;
    const qStart = Math.max(0, center - msToSamples(150, fs));
    const qEnd = Math.min(len - 1, center + msToSamples(170, fs));
    let qrsMaxSlope = 0;
    for (let i = qStart; i <= qEnd; i++) if (vecSlope[i] > qrsMaxSlope) qrsMaxSlope = vecSlope[i];

    const qrsThr = Math.max(slopeNoise * 5.0, qrsMaxSlope * 0.06);
    const quietRun = Math.max(3, msToSamples(17, fs));

    // Find QRS onset
    const nearOn = Math.max(quietRun, center - msToSamples(50, fs));
    const farOn = Math.max(quietRun, center - msToSamples(200, fs));
    let qrsOnset = farOn;
    for (let idx = nearOn; idx >= farOn; idx--) {
      let quiet = true;
      for (let k = idx + 1 - quietRun; k <= idx; k++) {
        if (vecSlope[k] >= qrsThr) { quiet = false; break; }
      }
      if (quiet) { qrsOnset = idx + 1; break; }
    }

    // Find QRS offset (J-point)
    const startOff = center + msToSamples(33, fs);
    const endOff = Math.min(len - quietRun - 1, center + msToSamples(250, fs));
    let qrsOffset = endOff;
    for (let idx = startOff; idx <= endOff; idx++) {
      let quiet = true;
      for (let k = idx; k < idx + quietRun; k++) {
        if (vecSlope[k] >= qrsThr) { quiet = false; break; }
      }
      if (quiet) { qrsOffset = idx; break; }
    }

    const qrsSnr = qrsMaxSlope / slopeNoise;
    const rawQrsMs = Math.round(((qrsOffset - qrsOnset) * 1000) / fs);
    const qrsMs = (rawQrsMs >= 35 && rawQrsMs <= 260 && qrsSnr >= 5.0) ? rawQrsMs : null;

    // P-wave delineation before QRS onset
    const pSearchStart = Math.max(0, qrsOnset - msToSamples(300, fs));
    const pSearchEnd = Math.max(0, qrsOnset - msToSamples(35, fs));
    let pWave = null;
    let pSnr = 0;
    if (pSearchEnd > pSearchStart + 3) {
      let pPeak = pSearchStart;
      for (let i = pSearchStart; i < pSearchEnd; i++) if (vecMag[i] > vecMag[pPeak]) pPeak = i;
      const pAmp = vecMag[pPeak];
      pSnr = pAmp / ampNoise;
      const pThr = Math.max(ampNoise * 2.4, pAmp * 0.12);
      let pOn = pSearchStart;
      for (let i = pPeak; i >= pSearchStart; i--) { if (vecMag[i] < pThr) { pOn = i; break; } }
      let pOff = pSearchEnd;
      for (let i = pPeak + 1; i < pSearchEnd; i++) { if (vecMag[i] < pThr) { pOff = i; break; } }
      if (pOn < pOff) pWave = { onset: pOn, offset: pOff, peakAmp: pAmp };
    }

    // T-wave delineation after QRS offset
    const tSearchStart = qrsOffset + msToSamples(55, fs);
    const tSearchEnd = Math.min(len - msToSamples(45, fs), center + msToSamples(550, fs));
    let tWave = null;
    let tSnr = 0;
    if (tSearchEnd > tSearchStart + 4) {
      let tPeak = tSearchStart;
      for (let i = tSearchStart; i < tSearchEnd; i++) if (vecMag[i] > vecMag[tPeak]) tPeak = i;
      const tAmp = vecMag[tPeak];
      tSnr = tAmp / ampNoise;
      const tThr = Math.max(ampNoise * 2.8, tAmp * 0.10);
      let tOn = tSearchStart;
      for (let i = tPeak; i >= tSearchStart; i--) { if (vecMag[i] < tThr) { tOn = i; break; } }
      const tQuiet = Math.max(3, msToSamples(27, fs));
      let tOff = tSearchEnd;
      for (let i = tPeak + 1; i < tSearchEnd - tQuiet; i++) {
        let quiet = true;
        for (let k = i; k < i + tQuiet; k++) if (vecMag[k] >= tThr) { quiet = false; break; }
        if (quiet) { tOff = i; break; }
      }
      if (tOn < tOff) tWave = { onset: tOn, offset: tOff, peakAmp: tAmp };
    }

    let prMs = null;
    if (pWave && pSnr >= 2.8 && rrCv <= 0.22) {
      const candPr = Math.round(((qrsOnset - pWave.onset) * 1000) / fs);
      if (candPr >= 65 && candPr <= 420) prMs = candPr;
    }

    let qtMs = null;
    if (tWave && tSnr >= 2.8) {
      const candQt = Math.round(((tWave.offset - qrsOnset) * 1000) / fs);
      if (candQt >= 180 && candQt <= 720) qtMs = candQt;
    }

    // J + 60 ms ST level estimate relative to PR baseline
    const stIdx = Math.min(len - 1, qrsOffset + msToSamples(60, fs));
    const stMvPrimary = (smII ? (smII[stIdx] - baseII) : (smI[stIdx] - baseI));
    const stMvLeadI = smI[stIdx] - baseI;

    const pAxisDeg = (smII && pWave && pSnr >= 3.5)
      ? computeEinthovenAxisDeg(smI, smII, baseI, baseII, pWave.onset, pWave.offset)
      : null;
    const qrsAxisDeg = (smII && qrsMs !== null && qrsSnr >= 6.0)
      ? computeEinthovenAxisDeg(smI, smII, baseI, baseII, qrsOnset, qrsOffset)
      : null;
    const tAxisDeg = (smII && tWave && tSnr >= 3.5)
      ? computeEinthovenAxisDeg(smI, smII, baseI, baseII, tWave.onset, tWave.offset)
      : null;

    let quality = 'INSUFFICIENT';
    if (qrsSnr >= 9.5 && qrsMs !== null && qtMs !== null) {
      quality = rrCv <= 0.20 ? 'GOOD' : 'MARGINAL';
    } else if (qrsSnr >= 5.5 && qrsMs !== null) {
      quality = 'MARGINAL';
    }

    return {
      quality: quality,
      medianBeats: validPeaks.length,
      qrsSnr: qrsSnr,
      pSnr: pSnr,
      tSnr: tSnr,
      pDetectedBeforeQrs: pSnr >= 3.0 && prMs !== null,
      prMs: prMs,
      qrsMs: qrsMs,
      qtMs: qtMs,
      stOffsetMv: stMvPrimary,
      stOffsetLeadIMv: stMvLeadI,
      pAxisDeg: pAxisDeg,
      qrsAxisDeg: qrsAxisDeg,
      tAxisDeg: tAxisDeg
    };
  }

  /**
   * Detect individual beats (Pan-Tompkins + fiducials) AND run aligned median-complex
   * confidence-gated interval & axis analysis.
   * Accepts primary `ecg` plus optional `{ leadI, leadII }` for 2-channel 6L analysis.
   */
  function detectBeatsAndMetrics(ecg, fs, dualChannels) {
    const n = ecg.length;
    if (n < fs * 1.5) return { beats: [], metrics: null, medianAnalysis: null };

    const hp = biquadCoeffs('highpass', fs, 4.5, 0.7071);
    const lp = biquadCoeffs('lowpass', fs, 20, 0.7071);
    const qrsA = filtfiltBiquad(filtfiltBiquad(ecg, hp), lp);
    const altLead = (dualChannels && dualChannels.leadI && dualChannels.leadII)
      ? (ecg === dualChannels.leadI ? dualChannels.leadII : dualChannels.leadI)
      : null;
    const qrsB = (altLead && altLead.length === n) ? filtfiltBiquad(filtfiltBiquad(altLead, hp), lp) : null;

    const sq = new Float32Array(n);
    for (let i = 1; i < n; i++) {
      const da = qrsA[i] - qrsA[i - 1];
      const db = qrsB ? (qrsB[i] - qrsB[i - 1]) : 0;
      sq[i] = da * da + db * db;
    }
    const win = Math.max(1, Math.round(0.15 * fs));
    const mwi = new Float32Array(n);
    let acc = 0;
    for (let i = 0; i < n; i++) {
      acc += sq[i];
      if (i >= win) acc -= sq[i - win];
      mwi[i] = acc / win;
    }

    const p92 = approxPercentile(mwi, 0.92);
    const p50 = approxPercentile(mwi, 0.50);
    const thr = p50 + 0.18 * (p92 - p50);
    const refractory = Math.round(0.26 * fs);

    const candidates = [];
    let i = Math.round(0.1 * fs);
    const endLim = n - Math.round(0.1 * fs);
    while (i < endLim) {
      if (mwi[i] > thr) {
        const searchEnd = Math.min(n - 2, i + Math.round(0.22 * fs));
        let bestIdx = i;
        let bestAbs = Math.abs(ecg[i]);
        for (let k = Math.max(1, i - Math.round(0.08 * fs)); k <= searchEnd; k++) {
          const val = Math.abs(ecg[k]);
          if (val > bestAbs) { bestAbs = val; bestIdx = k; }
        }
        if (candidates.length === 0 || bestIdx - candidates[candidates.length - 1] >= refractory) {
          candidates.push(bestIdx);
        }
        i = bestIdx + refractory;
      } else {
        i++;
      }
    }

    const beats = [];
    for (let b = 0; b < candidates.length; b++) {
      const rIdx = candidates[b];
      const rAmp = ecg[rIdx];
      const sign = rAmp >= 0 ? 1 : -1;

      const qStart = Math.max(0, rIdx - Math.round(0.085 * fs));
      let qIdx = rIdx, qVal = rAmp * sign;
      for (let k = qStart; k < rIdx; k++) {
        if (ecg[k] * sign < qVal) { qVal = ecg[k] * sign; qIdx = k; }
      }

      const sEnd = Math.min(n - 1, rIdx + Math.round(0.095 * fs));
      let sIdx = rIdx, sVal = rAmp * sign;
      for (let k = rIdx + 1; k <= sEnd; k++) {
        if (ecg[k] * sign < sVal) { sVal = ecg[k] * sign; sIdx = k; }
      }

      const pStart = Math.max(0, rIdx - Math.round(0.22 * fs));
      const pEnd = Math.max(pStart + 1, rIdx - Math.round(0.08 * fs));
      let pIdx = pStart, pVal = -Infinity;
      for (let k = pStart; k <= pEnd; k++) {
        if (ecg[k] * sign > pVal) { pVal = ecg[k] * sign; pIdx = k; }
      }

      const tStart = Math.min(n - 1, rIdx + Math.round(0.12 * fs));
      const tEnd = Math.min(n - 1, rIdx + Math.round(0.42 * fs));
      let tIdx = tStart, tVal = -Infinity;
      for (let k = tStart; k <= tEnd; k++) {
        if (ecg[k] * sign > tVal) { tVal = ecg[k] * sign; tIdx = k; }
      }

      const rrMs = b > 0 ? ((rIdx - candidates[b - 1]) / fs) * 1000 : null;
      const instHr = rrMs ? 60000 / rrMs : null;
      const qrsMs = ((sIdx - qIdx) / fs) * 1000;
      const prMs = ((qIdx - pIdx) / fs) * 1000 + 30;
      const qtMs = ((tIdx - qIdx) / fs) * 1000 + 60;

      beats.push({
        index: b + 1,
        rIdx: rIdx, pIdx: pIdx, qIdx: qIdx, sIdx: sIdx, tIdx: tIdx,
        rTime: rIdx / fs,
        rAmp: rAmp,
        qAmp: ecg[qIdx],
        sAmp: ecg[sIdx],
        rrMs: rrMs,
        instHr: instHr,
        qrsMs: qrsMs,
        prMs: prMs,
        qtMs: qtMs
      });
    }

    const validRRs = beats.map(function (b) { return b.rrMs; }).filter(function (v) {
      return v && v > 250 && v < 2600;
    });
    if (!validRRs.length) return { beats: beats, metrics: null, medianAnalysis: null };

    const meanRR = validRRs.reduce(function (a, b) { return a + b; }, 0) / validRRs.length;
    const medRR = medianArray(validRRs);
    const hr = 60000 / meanRR;
    const sdnn = Math.sqrt(
      validRRs.reduce(function (s, v) { return s + (v - meanRR) * (v - meanRR); }, 0) / validRRs.length
    );
    const rrCv = sdnn / Math.max(1, meanRR);

    let diffSq = 0;
    for (let k = 1; k < validRRs.length; k++) {
      const d = validRRs[k] - validRRs[k - 1];
      diffSq += d * d;
    }
    const rmssd = validRRs.length > 1 ? Math.sqrt(diffSq / (validRRs.length - 1)) : 0;

    // Run aligned median-beat delineation for noise-robust PR, QRS, QT, QTcB, QTcF & Axes
    const chI = (dualChannels && dualChannels.leadI) ? dualChannels.leadI : ecg;
    const chII = (dualChannels && dualChannels.leadII) ? dualChannels.leadII : null;
    const med = delineateMedianComplex(chI, chII, candidates, fs, rrCv);

    const fallbackQrs = Math.round(medianArray(beats.map(function (b) { return b.qrsMs; })));
    const fallbackPr = Math.round(medianArray(beats.map(function (b) { return b.prMs; })));
    const fallbackQt = Math.round(medianArray(beats.map(function (b) { return b.qtMs; })));

    const qrsFinal = med.qrsMs !== null ? med.qrsMs : fallbackQrs;
    const prFinal = med.prMs !== null ? med.prMs : (rrCv <= 0.22 ? fallbackPr : null);
    const qtFinal = med.qtMs !== null ? med.qtMs : fallbackQt;
    const rrSec = meanRR / 1000;
    const qtcB = qtFinal ? Math.round(qtFinal / Math.sqrt(rrSec)) : null;
    const qtcF = qtFinal ? Math.round(qtFinal / Math.cbrt(rrSec)) : null;

    return {
      beats: beats,
      medianAnalysis: med,
      metrics: {
        quality: med.quality,
        medianBeats: med.medianBeats,
        hr: hr,
        meanRR: meanRR,
        medianRR: medRR,
        rrCvPercent: rrCv * 100,
        sdnn: sdnn,
        rmssd: rmssd,
        qrs: qrsFinal,
        pr: prFinal,
        qt: qtFinal,
        qtc: qtcB,
        qtcB: qtcB,
        qtcF: qtcF,
        pDetectedBeforeQrs: med.pDetectedBeforeQrs,
        stOffsetMv: med.stOffsetMv,
        pAxisDeg: med.pAxisDeg,
        qrsAxisDeg: med.qrsAxisDeg,
        tAxisDeg: med.tAxisDeg
      }
    };
  }

  function computeFrontalAxisDegrees(leadI, leadAvf, beats, fs) {
    if (!leadI || !leadAvf || !beats || !beats.length) return null;
    const halfWin = Math.max(2, Math.round(0.04 * fs));
    let sumNetI = 0, sumNetAvf = 0, count = 0;
    for (let b = 0; b < beats.length; b++) {
      const rIdx = beats[b].rIdx;
      const i0 = Math.max(0, rIdx - halfWin);
      const i1 = Math.min(leadI.length - 1, rIdx + halfWin);
      if (i1 <= i0) continue;
      let minI = Infinity, maxI = -Infinity, minF = Infinity, maxF = -Infinity;
      for (let k = i0; k <= i1; k++) {
        const vi = leadI[k], vf = leadAvf[k];
        if (vi < minI) minI = vi;
        if (vi > maxI) maxI = vi;
        if (vf < minF) minF = vf;
        if (vf > maxF) maxF = vf;
      }
      sumNetI += (maxI + minI);
      sumNetAvf += (maxF + minF);
      count++;
    }
    if (!count || (Math.abs(sumNetI) < 1e-6 && Math.abs(sumNetAvf) < 1e-6)) return null;
    return Math.round((Math.atan2(sumNetAvf, sumNetI) * 180) / Math.PI);
  }

  // =========================================================================
  // Automated EKG Summary Overview & Points of Interest / Concern Engine
  // =========================================================================

  /**
   * Evaluate ECG measurements, beat-to-beat timing, morphology, axes, and acquisition
   * diagnostics across ALL supported Kardia models (6L BLE & AC-009 19 kHz FM).
   *
   * Returns a plain-English research summary overview plus categorized findings
   * (`concern`, `interest`, `normal`) with optional `inspectTimeSec` beat jump links.
   */
  function evaluateClinicalOverview(ctx) {
    const c = ctx || {};
    const isSixLead = Boolean(c.isSixLead);
    const fs = Number(c.ecgFs) || 300;
    const leadsMv = c.leadsMv || [];
    const primary = leadsMv[isSixLead ? 1 : 0] || leadsMv[0] || new Float32Array(0);
    const durationSec = primary.length / Math.max(1, fs);
    const beats = c.beats || [];
    const m = c.metrics || null;
    const transport = c.transport || null;
    const carrierSnrDb = c.carrierSnrDb;
    const findings = [];

    const addFinding = function (severity, category, title, detail, inspectTimeSec) {
      findings.push({
        severity: severity, // 'concern' | 'interest' | 'normal'
        category: category,
        title: title,
        detail: detail,
        inspectTimeSec: (typeof inspectTimeSec === 'number' && Number.isFinite(inspectTimeSec)) ? inspectTimeSec : null
      });
    };

    // 1. Signal Quality, Electrode Contact & Transport Diagnostics
    if (durationSec < 8.0) {
      addFinding(
        'interest',
        'Signal Quality',
        'Short Recording Duration (' + durationSec.toFixed(1) + ' s)',
        'Captures shorter than 10–30 seconds provide fewer cardiac cycles for rhythm regularity and median-beat interval estimation.'
      );
    }

    if (!isSixLead && carrierSnrDb !== null && carrierSnrDb !== undefined) {
      if (carrierSnrDb < 4.0) {
        addFinding(
          'concern',
          'Signal Quality',
          'Weak or Absent 19 kHz Ultrasonic Carrier (SNR ' + carrierSnrDb.toFixed(1) + ' dB)',
          'Ultrasonic carrier SNR is below reliable FM lock threshold. Place the AC-009 card 2–5 cm from the microphone with fingers bridging both pads.'
        );
      } else if (carrierSnrDb < 10.0) {
        addFinding(
          'interest',
          'Signal Quality',
          'Moderate Acoustic Noise on 19 kHz Carrier (SNR +' + carrierSnrDb.toFixed(1) + ' dB)',
          'Carrier lock succeeded, though elevated high-frequency acoustic noise may introduce minor baseline jitter.'
        );
      } else {
        addFinding(
          'normal',
          'Signal Quality',
          'Strong 19 kHz Ultrasonic FM Carrier Lock (+' + carrierSnrDb.toFixed(1) + ' dB)',
          'Clean ultrasonic carrier reception within the 18–20 kHz passband.'
        );
      }
    }

    if (isSixLead && transport) {
      if (transport.malformedPackets > 0) {
        addFinding(
          'concern',
          'Signal Quality',
          transport.malformedPackets + ' Unexpected BLE Packet Payload(s)',
          'Capture encountered non-36-byte notification frame(s) and stopped safely to avoid misinterpreting unknown protocol framing.'
        );
      }
      const ch1RailRatio = transport.totalSamplePairs > 0 ? transport.ch1RailSamples / transport.totalSamplePairs : 0;
      const ch2RailRatio = transport.totalSamplePairs > 0 ? transport.ch2RailSamples / transport.totalSamplePairs : 0;

      if (ch2RailRatio > 0.03 && ch1RailRatio <= 0.01) {
        addFinding(
          'concern',
          'Electrode Contact',
          'Bottom (Left Knee/Ankle) Electrode Contact Drop Detected',
          'Channel 2 railed beyond \u00b120,000 raw counts (' + (ch2RailRatio * 100).toFixed(1) + '% of samples) while Lead I stayed in range\u2014characteristic of losing bare skin contact on the underside leg electrode.',
          transport.firstCh2RailSec
        );
      } else if (ch1RailRatio > 0.03 && ch2RailRatio <= 0.01) {
        addFinding(
          'concern',
          'Electrode Contact',
          'Top Finger Electrode Contact Drop Detected',
          'Channel 1 railed beyond \u00b120,000 raw counts (' + (ch1RailRatio * 100).toFixed(1) + '% of samples)\u2014check relaxed thumb contact on both top metal pads.',
          transport.firstCh1RailSec
        );
      } else if (ch1RailRatio > 0.02 || ch2RailRatio > 0.02) {
        addFinding(
          'concern',
          'Electrode Contact',
          'Signal Saturation / Electrode Contact Artifact',
          'Intermittent ADC rail excursions (> \u00b120,000 counts) detected across limb channels; lightly moisten dry skin if needed.',
          transport.firstCh1RailSec !== null ? transport.firstCh1RailSec : transport.firstCh2RailSec
        );
      }

      if (transport.observedPacketRateHz && (transport.observedPacketRateHz < 31.5 || transport.observedPacketRateHz > 35.2)) {
        addFinding(
          'interest',
          'Signal Quality',
          'BLE Arrival Cadence Drift (' + transport.observedPacketRateHz.toFixed(2) + ' pkt/s)',
          'Expected ~33.33 packets/s (300 Hz). Host BLE batching or RF interference may have caused uneven packet delivery.'
        );
      }
    }

    // Check insufficient beats / technical quality gate
    if (!m || beats.length < 4 || !Number.isFinite(m.hr)) {
      addFinding(
        'concern',
        'Signal Quality',
        'Insufficient Clean QRS Complexes (' + beats.length + ' detected)',
        'At least 4 consistent heartbeat complexes are required for automated rate, rhythm, and median-beat interval analysis.'
      );
      return {
        quality: 'INSUFFICIENT',
        severity: 'concern',
        headline: 'Insufficient Signal Quality for Automated ECG Summary',
        rhythmSimilarity: 'other/noisy (abstained)',
        overviewText:
          'Recorded ' + durationSec.toFixed(1) + ' s (' + beats.length + ' detected complexes), which did not meet technical confidence gates for automated interval or rhythm summary. Check electrode skin contact and review the raw waveform strip.',
        findings: findings
      };
    }

    if (m.quality === 'GOOD') {
      addFinding(
        'normal',
        'Signal Quality',
        'Technical Signal Quality: GOOD (' + m.medianBeats + ' aligned beats)',
        'QRS slope-to-noise ratio and baseline stability passed confidence gates for representative median-beat delineation.'
      );
    } else if (m.quality === 'MARGINAL') {
      addFinding(
        'interest',
        'Signal Quality',
        'Technical Signal Quality: MARGINAL',
        'Some baseline noise or beat-to-beat variation reduced P/T delineation confidence; low-SNR intervals are withheld rather than guessed.'
      );
    }

    // 2. Heart Rate Evaluation
    const hrRound = Math.round(m.hr);
    if (m.hr < 50) {
      addFinding(
        'concern',
        'Rate',
        'Marked Bradycardia Pattern (' + hrRound + ' BPM)',
        'Average ventricular rate is below 50 BPM (mean R-R ' + Math.round(m.meanRR) + ' ms). Can occur in endurance-trained individuals or slow conduction states.'
      );
    } else if (m.hr < 60) {
      addFinding(
        'interest',
        'Rate',
        'Mild Slow Ventricular Rate / Bradycardia (' + hrRound + ' BPM)',
        'Average ventricular rate is 50–59 BPM (mean R-R ' + Math.round(m.meanRR) + ' ms), slightly below the nominal 60–100 BPM resting range.'
      );
    } else if (m.hr > 120) {
      addFinding(
        'concern',
        'Rate',
        'Marked Tachycardia Pattern (' + hrRound + ' BPM)',
        'Average ventricular rate exceeds 120 BPM (mean R-R ' + Math.round(m.meanRR) + ' ms).'
      );
    } else if (m.hr > 100) {
      addFinding(
        'interest',
        'Rate',
        'Mild Elevated Rate / Tachycardia (' + hrRound + ' BPM)',
        'Average ventricular rate is 101–120 BPM (mean R-R ' + Math.round(m.meanRR) + ' ms), above the 60–100 BPM resting reference.'
      );
    } else {
      addFinding(
        'normal',
        'Rate',
        'Ventricular Rate Within Resting Range (' + hrRound + ' BPM)',
        'Mean R-R interval is ' + Math.round(m.meanRR) + ' ms (nominal resting adult range: 60–100 BPM).'
      );
    }

    // 3. Beat-by-Beat Rhythm Regularity, Ectopy (PVC/PAC), Pauses & AF-Like Screening
    const medRR = m.medianRR || m.meanRR;
    const prematureBeats = [];
    const pauseBeats = [];
    let rrCount = 0;
    let tightClusterCount = 0;

    for (let i = 1; i < beats.length; i++) {
      const b = beats[i];
      if (!b.rrMs) continue;
      rrCount++;
      if (medRR > 0 && Math.abs(b.rrMs - medRR) <= medRR * 0.085) {
        tightClusterCount++;
      }
      if (b.rrMs >= 2000 || (medRR > 0 && b.rrMs > medRR * 1.80 && b.rrMs >= 1450)) {
        pauseBeats.push(b);
      } else if (medRR > 0 && b.rrMs < medRR * 0.78) {
        const nextRR = (i + 1 < beats.length && beats[i + 1].rrMs) ? beats[i + 1].rrMs : null;
        const hasCompensatory = nextRR !== null && nextRR > medRR * 1.12;
        const wideBeat = b.qrsMs >= Math.max(115, (m.qrs || 90) * 1.25);
        if (hasCompensatory || wideBeat || b.rrMs < medRR * 0.70) {
          prematureBeats.push({ beat: b, wide: wideBeat, compensatory: hasCompensatory });
        }
      }
    }

    if (pauseBeats.length > 0) {
      const longest = pauseBeats.reduce(function (best, cur) { return cur.rrMs > best.rrMs ? cur : best; }, pauseBeats[0]);
      addFinding(
        longest.rrMs >= 2000 ? 'concern' : 'interest',
        'Rhythm',
        (longest.rrMs >= 2000 ? 'Prolonged R-R Pause Detected (' : 'Notable R-R Pause / Delayed Beat (') + Math.round(longest.rrMs) + ' ms)',
        pauseBeats.length + ' R-R interval(s) exceeded expected beat spacing (longest gap ' + (longest.rrMs / 1000).toFixed(2) + ' s at Beat #' + longest.index + '). Verify against brief electrode dropout vs true pause.',
        longest.rTime
      );
    }

    const rrCvPct = m.rrCvPercent || 0;
    const normRmssd = m.rmssd / Math.max(1, m.meanRR);
    const tightClusterRatio = rrCount > 0 ? tightClusterCount / rrCount : 1;
    const isGloballyIrregularAfLike = beats.length >= 6 && rrCvPct >= 14.0 && normRmssd >= 0.14 && tightClusterRatio < 0.42;
    let rhythmSimilarity = 'sinus-rhythm-like';

    if (isGloballyIrregularAfLike) {
      rhythmSimilarity = 'af-like';
      addFinding(
        'concern',
        'Rhythm',
        'Irregularly Irregular R-R Pattern (AF-Like Variability)',
        'Beat-to-beat R-R intervals show global non-cyclical dispersion without a dominant regular sinus cadence (RR-CV ' + rrCvPct.toFixed(1) + '%, SDNN ' + m.sdnn.toFixed(1) + ' ms, RMSSD ' + m.rmssd.toFixed(1) + ' ms)' +
          (!m.pDetectedBeforeQrs ? ' and without a consistent preceding P-wave on the median complex.' : '.'),
        beats[Math.min(2, beats.length - 1)].rTime
      );
    } else if (prematureBeats.length > 0 && prematureBeats.length <= Math.max(2, beats.length * 0.35)) {
      const firstEct = prematureBeats[0];
      const wideCount = prematureBeats.filter(function (x) { return x.wide; }).length;
      rhythmSimilarity = 'ectopy-candidate';
      addFinding(
        prematureBeats.length >= 3 || wideCount > 0 ? 'concern' : 'interest',
        'Ectopy',
        prematureBeats.length + ' Premature / Ectopic Beat Candidate' + (prematureBeats.length > 1 ? 's' : '') +
          (wideCount > 0 ? ' (Wide-Complex Morphology)' : ''),
        'Detected early coupling interval (<78% of median ' + Math.round(medRR) + ' ms R-R)' +
          (firstEct.compensatory ? ' followed by a compensatory post-ectopic pause' : '') +
          ' first seen near t = ' + firstEct.beat.rTime.toFixed(2) + ' s (Beat #' + firstEct.beat.index + ').',
        firstEct.beat.rTime
      );
    } else if (rrCvPct >= 9.5) {
      rhythmSimilarity = 'sinus-arrhythmia-like';
      addFinding(
        'interest',
        'Rhythm',
        'Mild R-R Interval Variability (RR-CV ' + rrCvPct.toFixed(1) + '%)',
        'Moderate beat-to-beat timing variation (SDNN ' + m.sdnn.toFixed(1) + ' ms, RMSSD ' + m.rmssd.toFixed(1) + ' ms), commonly seen with respiratory sinus arrhythmia.'
      );
    } else {
      addFinding(
        'normal',
        'Rhythm',
        'Regular Beat-to-Beat Rhythm (RR-CV ' + rrCvPct.toFixed(1) + '%)',
        'Low R-R dispersion (SDNN ' + m.sdnn.toFixed(1) + ' ms)' +
          (m.pDetectedBeforeQrs ? ' with consistent upright P-before-QRS deflection on the aligned median beat.' : '.')
      );
    }

    // 4. Conduction Intervals: PR & QRS
    if (m.pr !== null && Number.isFinite(m.pr)) {
      if (m.pr > 200) {
        addFinding(
          m.pr > 240 ? 'concern' : 'interest',
          'Conduction',
          'Prolonged PR Interval Estimate (' + Math.round(m.pr) + ' ms)',
          'Estimated median-beat PR interval exceeds 200 ms (reference 120–200 ms), a pattern associated with delayed AV nodal conduction.'
        );
      } else if (m.pr < 120) {
        addFinding(
          'interest',
          'Conduction',
          'Short PR Interval Estimate (' + Math.round(m.pr) + ' ms)',
          'Estimated median-beat PR interval is under 120 ms (reference 120–200 ms).'
        );
      } else {
        addFinding(
          'normal',
          'Conduction',
          'PR Interval Within Reference Range (' + Math.round(m.pr) + ' ms)',
          'Aligned median-beat P-onset to QRS-onset falls within 120–200 ms.'
        );
      }
    }

    if (m.qrs !== null && Number.isFinite(m.qrs)) {
      if (m.qrs >= 120) {
        addFinding(
          'concern',
          'Conduction',
          'Widened QRS Duration Estimate (' + Math.round(m.qrs) + ' ms)',
          'Global QRS complex duration is >= 120 ms (normal reference < 110 ms), suggesting delayed ventricular depolarization or wide-complex beats.'
        );
      } else if (m.qrs >= 110) {
        addFinding(
          'interest',
          'Conduction',
          'Borderline QRS Duration (' + Math.round(m.qrs) + ' ms)',
          'Global QRS width is 110–119 ms (upper borderline range).'
        );
      } else {
        addFinding(
          'normal',
          'Conduction',
          'Narrow QRS Complex (' + Math.round(m.qrs) + ' ms)',
          'Rapid ventricular depolarization within expected < 110 ms duration.'
        );
      }
    }

    // 5. Repolarization: QTcF (Fridericia) & QTcB (Bazett) + J+60ms ST Level
    const qtcPrimary = m.qtcF || m.qtcB;
    if (qtcPrimary !== null && Number.isFinite(qtcPrimary)) {
      const qtcDetail = 'QT ' + Math.round(m.qt) + ' ms | Fridericia QTcF ' + m.qtcF + ' ms | Bazett QTcB ' + m.qtcB + ' ms.';
      if (qtcPrimary >= 480) {
        addFinding(
          'concern',
          'Repolarization',
          'Prolonged Rate-Corrected QT Estimate (QTcF ' + m.qtcF + ' ms)',
          qtcDetail + ' Exceeds 480 ms threshold; verify T-wave offset delineation visually on the strip.'
        );
      } else if (qtcPrimary >= 450) {
        addFinding(
          'interest',
          'Repolarization',
          'Borderline QTc Interval Estimate (QTcF ' + m.qtcF + ' ms)',
          qtcDetail + ' Mildly elevated above 450 ms reference.'
        );
      } else if (qtcPrimary < 340) {
        addFinding(
          'interest',
          'Repolarization',
          'Short QTc Interval Estimate (QTcF ' + m.qtcF + ' ms)',
          qtcDetail + ' Below 340 ms reference.'
        );
      } else {
        addFinding(
          'normal',
          'Repolarization',
          'QTc Interval Within Reference Range (QTcF ' + m.qtcF + ' ms)',
          qtcDetail
        );
      }
    }

    if (typeof m.stOffsetMv === 'number' && Math.abs(m.stOffsetMv) >= 0.16 && m.quality === 'GOOD') {
      const dir = m.stOffsetMv > 0 ? 'elevation' : 'depression';
      addFinding(
        'interest',
        'Repolarization',
        'Median J+60ms ST-Level Offset (' + (m.stOffsetMv >= 0 ? '+' : '') + m.stOffsetMv.toFixed(2) + ' mV)',
        'Observed ' + dir + ' relative to PR baseline on provisional scale. Note: Limb-only devices lack precordial V1–V6 leads and high-pass filtering / uncalibrated scale affect ST amplitude.'
      );
    }

    // 6. 6-Lead Frontal Plane Axis & Electrode Swap Checks
    const qrsAxis = m.qrsAxisDeg !== null && m.qrsAxisDeg !== undefined ? m.qrsAxisDeg : c.frontalAxisDeg;
    if (isSixLead && qrsAxis !== null && qrsAxis !== undefined && Number.isFinite(qrsAxis)) {
      if (qrsAxis > 120 || qrsAxis < -90) {
        addFinding(
          'concern',
          'Axis & Orientation',
          'Extreme QRS Axis (' + (qrsAxis >= 0 ? '+' : '') + qrsAxis + '\u00b0) \u2014 Check 6L Hand Orientation',
          'Negative Lead I with upright aVR frequently occurs when the KardiaMobile 6L bar is held reversed (left/right thumbs swapped). Verify orientation before interpreting axis.'
        );
      } else if (qrsAxis < -30) {
        addFinding(
          'interest',
          'Axis & Orientation',
          'Left Frontal QRS Axis Deviation (' + qrsAxis + '\u00b0*)',
          'Provisional device-native frontal QRS axis falls between -30\u00b0 and -90\u00b0 (*unverified device polarity).'
        );
      } else if (qrsAxis > 90) {
        addFinding(
          'interest',
          'Axis & Orientation',
          'Right Frontal QRS Axis Deviation (+' + qrsAxis + '\u00b0*)',
          'Provisional device-native frontal QRS axis falls between +90\u00b0 and +120\u00b0 (*unverified device polarity).'
        );
      } else {
        addFinding(
          'normal',
          'Axis & Orientation',
          'Normal Frontal QRS Axis (' + (qrsAxis >= 0 ? '+' : '') + qrsAxis + '\u00b0*)',
          'Frontal limb axis lies within -30\u00b0 to +90\u00b0' +
            (m.pAxisDeg !== null && m.tAxisDeg !== null
              ? (' (P* ' + m.pAxisDeg + '\u00b0, T* ' + m.tAxisDeg + '\u00b0).')
              : '.')
        );
      }
    }

    // Sort findings by priority: concern -> interest -> normal
    const rank = { concern: 0, interest: 1, normal: 2 };
    findings.sort(function (a, b) { return rank[a.severity] - rank[b.severity]; });

    const concernCount = findings.filter(function (f) { return f.severity === 'concern'; }).length;
    const interestCount = findings.filter(function (f) { return f.severity === 'interest'; }).length;
    const overallSeverity = concernCount > 0 ? 'concern' : (interestCount > 0 ? 'interest' : 'normal');

    let rhythmPhrase = 'regular rhythm';
    if (rhythmSimilarity === 'af-like') rhythmPhrase = 'irregularly irregular R-R rhythm (AF-like variability)';
    else if (rhythmSimilarity === 'ectopy-candidate') rhythmPhrase = 'predominantly regular rhythm with premature beat candidate(s)';
    else if (rhythmSimilarity === 'sinus-arrhythmia-like') rhythmPhrase = 'mildly variable R-R rhythm';

    const headline = concernCount > 0
      ? (hrRound + ' BPM \u00b7 ' + concernCount + ' Point' + (concernCount > 1 ? 's' : '') + ' of Concern Flagged')
      : (interestCount > 0
          ? (hrRound + ' BPM \u00b7 ' + interestCount + ' Point' + (interestCount > 1 ? 's' : '') + ' of Interest Noted')
          : (hrRound + ' BPM \u00b7 Regular Rhythm \u00b7 Within Expected Research Ranges'));

    const intervalSummary =
      'PR ' + (m.pr !== null ? Math.round(m.pr) + ' ms' : '--') +
      ', QRS ' + (m.qrs !== null ? Math.round(m.qrs) + ' ms' : '--') +
      ', QTcF ' + (m.qtcF !== null ? m.qtcF + ' ms' : '--') +
      (isSixLead && qrsAxis !== null && qrsAxis !== undefined ? (', QRS axis ' + (qrsAxis >= 0 ? '+' : '') + qrsAxis + '\u00b0*') : '');

    const overviewText =
      'Analyzed ' + durationSec.toFixed(1) + ' s ' + (isSixLead ? '6-limb-lead BLE' : 'single-lead 19 kHz FM') +
      ' capture (' + beats.length + ' beats, quality ' + m.quality + '): average ventricular rate ' + hrRound +
      ' BPM showing a ' + rhythmPhrase + ' (' + intervalSummary + '). ' +
      (concernCount > 0
        ? (concernCount + ' notable finding(s) and ' + interestCount + ' borderline item(s) highlighted below for inspection. ')
        : (interestCount > 0
            ? ('No high-severity alerts flagged; ' + interestCount + ' point(s) of interest listed below. ')
            : 'All evaluated rate, rhythm, and conduction estimates fell within typical resting reference bounds. ')) +
      (isSixLead ? 'Precordial leads V1\u2013V6 are not measured by limb-only hardware. ' : '') +
      'Experimental automated research summary\u2014not a medical diagnosis.';

    return {
      quality: m.quality,
      severity: overallSeverity,
      concernCount: concernCount,
      interestCount: interestCount,
      headline: headline,
      rhythmSimilarity: rhythmSimilarity,
      overviewText: overviewText,
      findings: findings
    };
  }

  // =========================================================================
  // Multi-Rhythm ECG & 19 kHz Ultrasonic FM Synthesizer + 16-bit WAV Encoder
  // =========================================================================

  function gaussian(t, mu, sigma, amp) {
    const z = (t - mu) / sigma;
    return amp * Math.exp(-0.5 * z * z);
  }

  function synthesizeBeatMorphology(dt, isPvc) {
    if (isPvc) {
      return (
        gaussian(dt, -0.028, 0.019, -0.48) +
        gaussian(dt, 0.018, 0.021, 1.48) +
        gaussian(dt, 0.072, 0.025, -0.86) +
        gaussian(dt, 0.23, 0.060, -0.42)
      );
    }
    return (
      gaussian(dt, -0.16, 0.022, 0.14) +
      gaussian(dt, -0.026, 0.008, -0.12) +
      gaussian(dt, 0.0, 0.011, 1.18) +
      gaussian(dt, 0.024, 0.009, -0.26) +
      gaussian(dt, 0.23, 0.042, 0.30)
    );
  }

  function buildBeatSchedule(duration, rhythm, requestedBpm) {
    let bpm = Number(requestedBpm) || 72;
    if (rhythm === 'tachy' && bpm <= 100) bpm = 118;
    else if (rhythm === 'brady' && bpm >= 60) bpm = 52;

    const beatList = [];
    let tBeat = 0.65, idx = 0;
    while (tBeat < duration - 0.45) {
      let rr = 60 / bpm;
      if (rhythm === 'afib') rr = 0.42 + Math.random() * 0.62;
      else rr *= (1 + 0.025 * Math.sin(2 * Math.PI * 0.22 * tBeat));
      const isPvc = rhythm === 'pvc' && (idx % 4 === 3);
      const nextIsPvc = rhythm === 'pvc' && ((idx + 1) % 4 === 3);
      beatList.push({ t: tBeat, isPvc: isPvc, isAfib: rhythm === 'afib' });
      if (nextIsPvc) {
        tBeat += rr * 0.64; // Short premature coupling interval leading into the PVC!
      } else if (isPvc) {
        tBeat += rr * 1.36; // Full compensatory pause following the PVC!
      } else {
        tBeat += rr;
      }
      idx++;
    }
    return { beatList: beatList, bpm: bpm };
  }

  function evaluateSyntheticLeadPairMv(t, beatList, bPtrRef, opts) {
    while (bPtrRef.idx < beatList.length - 1 && t > beatList[bPtrRef.idx].t + 0.5) bPtrRef.idx++;
    const bPtr = bPtrRef.idx;
    let ch1 = 0, ch2 = 0;
    const kMin = bPtr > 0 ? bPtr - 1 : 0;
    const kMax = bPtr < beatList.length - 1 ? bPtr + 1 : beatList.length - 1;

    for (let k = kMin; k <= kMax; k++) {
      const b = beatList[k];
      const dt = t - b.t;
      if (dt > -0.45 && dt < 0.45) {
        let m1 = synthesizeBeatMorphology(dt, b.isPvc);
        if (b.isAfib) m1 -= gaussian(dt, -0.16, 0.022, 0.14);
        ch1 += m1;
        const axisScale = b.isPvc ? -0.65 : 1.24;
        ch2 += m1 * axisScale + (b.isPvc ? 0 : gaussian(dt, 0.004, 0.012, 0.16));
      }
    }

    const twoPi = 2 * Math.PI;
    if (opts.rhythm === 'afib') {
      const fib = 0.03 * Math.sin(twoPi * 6.3 * t) + 0.02 * Math.sin(twoPi * 8.1 * t);
      ch1 += fib; ch2 += fib * 1.15;
    }
    if (opts.wanderAmp > 0) {
      const w = opts.wanderAmp * Math.sin(twoPi * 0.25 * t);
      ch1 += w; ch2 += w * 0.8;
    }
    if (opts.mainsFreq > 0 && opts.mainsAmp > 0) {
      const hum = opts.mainsAmp * Math.sin(twoPi * opts.mainsFreq * t);
      ch1 += hum; ch2 += hum * 0.9;
    }
    return { leadIMv: ch1, leadIIMv: ch2 };
  }

  function generateSyntheticFmAudio(config) {
    const cfg = config || {};
    const fs = 48000;
    const duration = Math.min(60, Math.max(4, Number(cfg.duration) || 12));
    const rhythm = cfg.rhythm || 'nsr';
    const fc = Number(cfg.carrierHz) || 19000;
    const cal = Number(cfg.calHzPerMv) || 200;
    const sched = buildBeatSchedule(duration, rhythm, cfg.bpm);
    const n = Math.floor(duration * fs);
    const out = new Float32Array(n);
    const evalOpts = {
      rhythm: rhythm,
      wanderAmp: cfg.wander === 'flat' ? 0 : (cfg.wander === 'high' ? 0.60 : 0.25),
      mainsFreq: cfg.mains === '60' ? 60 : (cfg.mains === '50' ? 50 : 0),
      mainsAmp: cfg.mains === 'none' ? 0 : 0.12
    };
    const noiseStd = cfg.noise === 'noisy' ? 0.09 : (cfg.noise === 'ideal' ? 0.003 : 0.015);
    const hasDrop = (cfg.noise || 'clean_drop') === 'clean_drop';

    let phase = 0;
    const twoPi = 2 * Math.PI, invFs = 1 / fs;
    const bPtrRef = { idx: 0 };

    for (let i = 0; i < n; i++) {
      const t = i * invFs;
      const pair = evaluateSyntheticLeadPairMv(t, sched.beatList, bPtrRef, evalOpts);
      phase += twoPi * (fc + pair.leadIMv * cal) * invFs;
      if (phase > twoPi) phase -= twoPi;
      const carrierEnv = (hasDrop && (t < 0.4 || t > duration - 0.4)) ? 0.03 : 0.72;
      out[i] = carrierEnv * Math.sin(phase) + (Math.random() + Math.random() - 1) * noiseStd;
    }
    return {
      audio: out,
      fs: fs,
      bpm: sched.bpm,
      label: 'Synthetic 19 kHz (' + rhythm.toUpperCase() + ' ' + sched.bpm + ' BPM)'
    };
  }

  function encodeWav16Bytes(channels, sampleRate) {
    const numCh = Math.max(1, channels.length);
    const numFrames = channels[0] ? channels[0].length : 0;
    const dataBytes = numFrames * numCh * 2;
    const buffer = new ArrayBuffer(44 + dataBytes);
    const view = new DataView(buffer);
    const writeStr = function (off, str) {
      for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + dataBytes, true); writeStr(8, 'WAVE');
    writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, numCh, true); view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * numCh * 2, true); view.setUint16(32, numCh * 2, true);
    view.setUint16(34, 16, true); writeStr(36, 'data'); view.setUint32(40, dataBytes, true);

    let offset = 44;
    for (let i = 0; i < numFrames; i++) {
      for (let ch = 0; ch < numCh; ch++) {
        const s = Math.max(-1, Math.min(1, channels[ch][i] || 0));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        offset += 2;
      }
    }
    return new Uint8Array(buffer);
  }

  return Object.freeze({
    TARGET_FM_ECG_FS: TARGET_FM_ECG_FS,
    PROVISIONAL_6L_COUNTS_PER_MV: PROVISIONAL_6L_COUNTS_PER_MV,
    medianArray: medianArray,
    approxPercentile: approxPercentile,
    fftRadix2: fftRadix2,
    computeWelchSpectrum: computeWelchSpectrum,
    bandPower: bandPower,
    biquadCoeffs: biquadCoeffs,
    applyBiquadInPlace: applyBiquadInPlace,
    filtfiltBiquad: filtfiltBiquad,
    isolateUltrasonicBand: isolateUltrasonicBand,
    waveletDenoiseDb4: waveletDenoiseDb4,
    demodulateKardiaFM: demodulateKardiaFM,
    filterEcgBaseband: filterEcgBaseband,
    delineateMedianComplex: delineateMedianComplex,
    detectBeatsAndMetrics: detectBeatsAndMetrics,
    computeFrontalAxisDegrees: computeFrontalAxisDegrees,
    evaluateClinicalOverview: evaluateClinicalOverview,
    buildBeatSchedule: buildBeatSchedule,
    evaluateSyntheticLeadPairMv: evaluateSyntheticLeadPairMv,
    generateSyntheticFmAudio: generateSyntheticFmAudio,
    encodeWav16Bytes: encodeWav16Bytes
  });
});

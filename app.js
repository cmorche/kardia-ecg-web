/**
 * Kardia ECG Suite — Lean Unified Client-Side Application Controller (app.js)
 *
 * Credits & Open-Source Attribution:
 *   - ShaneBreazeale/kardia-rs (MIT OR Apache-2.0): https://github.com/ShaneBreazeale/kardia-rs
 *   - Skjld-labs/kardia-ecg-reader-macos-public: https://github.com/Skjld-labs/kardia-ecg-reader-macos-public
 *   - joshuamcateer/kardiadecode & KardiaDecode v1.7: https://github.com/joshuamcateer/kardiadecode
 *
 * 100% client-side execution. Zero servers, zero accounts, zero network uploads.
 * Experimental research software — NOT medically validated or for clinical diagnosis.
 */
(function () {
  'use strict';

  const P = window.KardiaProtocol;
  const DSP = window.KardiaDSP;
  const PDF = window.KardiaPdfReport;
  const RING_CAPACITY = P.DISPLAY_WINDOW_SAMPLES; // 1500 samples (~5s @ 300 Hz)
  const $ = function (id) { return document.getElementById(id); };

  const state = {
    mode: '6l', // '6l' (BLE) | '1l' (19 kHz Ultrasonic FM)
    theme: 'dark',
    wakeLockSentinel: null,
    pendingDiscardAction: null,
    events: [],

    analysis: {
      hasData: false,
      isSixLead: true,
      synthetic: false,
      sourceLabel: 'None',
      ecgFs: 300,
      rawLeadsMv: [],
      filteredLeadsMv: [],
      carrierHzTrace: new Float32Array(0),
      selectedLeadIdx: 1,
      beats: [],
      metrics: null,
      overview: null,
      frontalAxisDeg: null,
      carrierSnrDb: null,
      transport: null,
      waveletSigma: 0,
      peakDevHz: 0,
      paperSpeed: 25,
      gainMmPerMv: 10,
      showMarkers: true,
      invertPolarity: false,
      showRawOverlay: false,
      viewStartSec: 0,
      viewWindowSec: 6.0,
      stripRafPending: false,
      fftRafPending: false,
      panAnimId: 0
    },

    ble: {
      sessionId: 0,
      busy: false,
      active: false,
      synthetic: false,
      hasUnsaved: false,
      stopReason: 'idle',
      targetDurationS: 30,
      battery: '\u2014',
      firmware: '\u2014',
      hardwareRev: '\u2014',
      modelNumber: 'AC-019',
      packetCount: 0,
      sampleCount: 0,
      malformedCount: 0,
      seconds: 0,
      sessionOriginMs: 0,
      firstPacketMs: null,
      lastPacketMs: null,
      lastLiveAnalysisMs: 0,
      packets: [],
      rings: Array.from({ length: 6 }, function () { return new Float64Array(RING_CAPACITY); }),
      ringWritePos: 0,
      ringCount: 0,
      device: null,
      commandChar: null,
      ecgChar: null,
      onDisconnect: null,
      onCommandNotify: null,
      onEcgNotify: null,
      setupTimerId: null,
      tickIntervalId: null,
      demoIntervalId: null,
      rafPending: false,
      lastRenderedPacketCount: -1
    },

    fm: {
      hasUnsaved: false,
      synthetic: true,
      sourceName: 'None',
      rawChannels: [],
      selectedChannel: 0,
      audioFs: 48000,
      fftFreqs: new Float32Array(0),
      fftDb: new Float32Array(0),
      isRecording: false,
      recStream: null,
      recCtx: null,
      recSource: null,
      recProcessor: null,
      recAnalyser: null,
      recChunks: [],
      recStartTime: 0,
      recRafId: 0,
      recLiveTimerId: 0,
      recLiveBusy: false,
      recLastSnrDb: -100,
      recLockedOnce: false,
      isPreviewing: false,
      previewCtx: null,
      previewSource: null
    }
  };

  const bleCanvasViews = Array.from({ length: 6 }, function (_, i) {
    const c = $('traceCanvas' + i);
    return {
      canvas: c,
      ctx: c.getContext('2d', { alpha: false }),
      width: 0,
      height: 0,
      dpr: 1,
      gridPattern: null,
      lastSpan: -1
    };
  });

  function logEvent(msg) {
    const stamp = new Date().toLocaleTimeString([], { hour12: false });
    state.events.push('[' + stamp + '] ' + msg);
    if (state.events.length > 120) state.events.shift();
    $('eventLogPre').textContent = state.events.slice(-28).join('\n');
    $('eventLogPre').scrollTop = $('eventLogPre').scrollHeight;
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
  }

  function makeTimestampSlug() {
    return new Date().toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/:/g, '-');
  }

  // =========================================================================
  // Screen Wake Lock & Unsaved Capture Protection
  // =========================================================================

  async function requestWakeLock() {
    if (!('wakeLock' in navigator) || state.wakeLockSentinel) return;
    try {
      const s = await navigator.wakeLock.request('screen');
      if (!state.ble.busy && !state.fm.isRecording) { await s.release(); return; }
      state.wakeLockSentinel = s;
      $('wakeLockBadge').hidden = false;
      s.addEventListener('release', function () {
        if (state.wakeLockSentinel === s) {
          state.wakeLockSentinel = null;
          $('wakeLockBadge').hidden = true;
        }
      });
    } catch (_) {}
  }

  function releaseWakeLockIfIdle() {
    if (state.ble.busy || state.fm.isRecording) return;
    const s = state.wakeLockSentinel;
    state.wakeLockSentinel = null;
    $('wakeLockBadge').hidden = true;
    if (s) s.release().catch(function () {});
  }

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && (state.ble.busy || state.fm.isRecording)) {
      requestWakeLock();
    }
  });

  function hasAnyUnsavedCapture() {
    return (state.ble.hasUnsaved && state.ble.packets.length > 0 && !state.ble.synthetic) ||
           (state.fm.hasUnsaved && state.fm.rawChannels.length > 0 && !state.fm.synthetic);
  }

  function guardUnsavedThen(fn) {
    if (hasAnyUnsavedCapture()) {
      state.pendingDiscardAction = fn;
      $('discardModal').hidden = false;
      $('cancelDiscardBtn').focus();
      return;
    }
    fn();
  }

  // =========================================================================
  // Theme, Device Guide & Hardware Mode Switching
  // =========================================================================

  function applyTheme(theme) {
    state.theme = theme === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', state.theme);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', state.theme === 'light' ? '#f1f5f9' : '#090e14');
    $('themeToggleBtn').textContent = state.theme === 'light' ? 'Light' : 'Dark';
    scheduleStripRender();
    scheduleFftRender();
  }

  function openDeviceGuide(targetTab) {
    const tab = targetTab || (state.mode === '1l' ? 'ac009' : '6l');
    setDeviceGuideTab(tab);
    $('deviceGuideModal').hidden = false;
    $('closeDeviceGuideBtn').focus();
  }

  function setDeviceGuideTab(tab) {
    $('guideTab6L').classList.toggle('active', tab === '6l');
    $('guideTab6L').setAttribute('aria-selected', String(tab === '6l'));
    $('guideTab6L1L').classList.toggle('active', tab === '6l1l');
    $('guideTab6L1L').setAttribute('aria-selected', String(tab === '6l1l'));
    $('guideTabAC009').classList.toggle('active', tab === 'ac009');
    $('guideTabAC009').setAttribute('aria-selected', String(tab === 'ac009'));

    $('guidePane6L').hidden = tab !== '6l';
    $('guidePane6L1L').hidden = tab !== '6l1l';
    $('guidePaneAC009').hidden = tab !== 'ac009';
  }

  function switchHardwareMode(mode) {
    state.mode = mode === '1l' ? '1l' : '6l';
    const is6L = state.mode === '6l';

    $('tabMode6L').classList.toggle('active', is6L);
    $('tabMode6L').setAttribute('aria-selected', String(is6L));
    $('tabMode1L').classList.toggle('active', !is6L);
    $('tabMode1L').setAttribute('aria-selected', String(!is6L));

    $('pane6L').hidden = !is6L;
    $('pane1L').hidden = is6L;
    $('fftPanelWrap').hidden = is6L;
    $('bleLogPanelWrap').hidden = !is6L;

    detectEnvironmentBanner();

    if (is6L) {
      resizeBleCanvases();
      if (state.ble.packets.length > 0) analyzeSixLeadSession(false);
    } else {
      if (state.fm.rawChannels.length === 0) {
        const demo = DSP.generateSyntheticFmAudio({ bpm: 72, duration: 15, rhythm: 'nsr' });
        state.fm.rawChannels = [demo.audio];
        state.fm.audioFs = demo.fs;
        state.fm.sourceName = demo.label;
        state.fm.synthetic = true;
        state.fm.hasUnsaved = false;
      }
      runFmDspPipeline();
      scheduleFftRender();
    }
    scheduleStripRender();
  }

  function detectEnvironmentBanner() {
    const banner = $('envBanner');
    const ua = navigator.userAgent || '';
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const isLinuxDesktop = /Linux/.test(ua) && !/Android/.test(ua);

    if (!window.isSecureContext) {
      banner.hidden = false;
      banner.className = 'env-banner';
      banner.innerHTML =
        '<strong>Secure Context Notice:</strong> Opened over <code>' + window.location.protocol +
        '</code>. Live Web Bluetooth and Microphone capture require <code>https://</code> or <code>http://localhost</code>. ' +
        'File upload, Synthesizer, Automated Overview, and PDF/SVG export work offline here.';
      return;
    }

    if (state.mode === '6l') {
      if (!('bluetooth' in navigator)) {
        banner.hidden = false;
        banner.className = 'env-banner';
        banner.innerHTML = isIOS
          ? '<strong>iOS Browser Notice:</strong> Safari omits Web Bluetooth for live 6L BLE. Open in <strong>Bluefy &ndash; Web BLE Browser</strong> on iOS, load a saved 6L CSV, or switch to the <strong>AC-009 19 kHz Audio</strong> tab (which works directly in Safari).'
          : '<strong>Web Bluetooth Unavailable:</strong> Use Chrome, Chromium, Edge, Brave, or Opera for live 6L BLE connection (CSV replay and AC-009 19 kHz Audio work in all modern browsers).';
        return;
      }
      if (isLinuxDesktop) {
        banner.hidden = false;
        banner.className = 'env-banner env-info';
        banner.innerHTML =
          '<strong>Linux + BlueZ Tip:</strong> Enable <code>chrome://flags/#enable-experimental-web-platform-features</code> and pair/trust your 6L once via <code>bluetoothctl</code> or desktop Bluetooth settings.';
        return;
      }
    }
    banner.hidden = true;
  }

  // =========================================================================
  // KARDIAMOBILE 6L — WEB BLUETOOTH M2 ACQUISITION & RAW CSV REPLAY
  // =========================================================================

  const BLE_READY_DETAIL = 'Close the Kardia phone app so it does not compete for the BLE bond. Rest thumbs on the two top electrodes and place the bottom electrode on bare left knee/ankle skin.';

  function setBleStatus(title, detail) {
    $('bleStatusTitle').textContent = title;
    if (typeof detail === 'string') $('bleStatusDetail').textContent = detail;
    $('bleStatusDot').classList.toggle('is-scanning', state.ble.busy && !state.ble.active);
    $('bleStatusDot').classList.toggle('is-active', state.ble.active);
  }

  function syncBleControlsUI() {
    const b = state.ble;
    $('connectBleBtn').disabled = b.busy;
    $('demoBleBtn').disabled = b.busy;
    $('uploadBleCsvBtn').disabled = b.busy;
    $('stopBleBtn').hidden = !b.busy;
    $('saveBleBtn').disabled = b.busy || b.packets.length === 0;
    $('pdfQuickBleBtn').disabled = b.sampleCount === 0;
    $('bleDurationSelect').disabled = b.busy;
    $('batteryValue').textContent = b.battery;
    $('firmwareValue').textContent = b.firmware;
    $('packetCountValue').textContent = String(b.packetCount);
    $('sampleCountValue').textContent = String(b.sampleCount);
    $('malformedCountValue').textContent = String(b.malformedCount);
    $('bleTimerReadout').textContent = b.seconds.toFixed(1) + ' / ' + b.targetDurationS + ' s';
    const pct = Math.max(0, Math.min(100, (b.seconds / b.targetDurationS) * 100));
    $('bleProgressFill').style.width = pct.toFixed(1) + '%';
  }

  function resetBleBuffers() {
    const b = state.ble;
    b.packets = [];
    for (let i = 0; i < 6; i++) {
      b.rings[i].fill(0);
      bleCanvasViews[i].lastSpan = -1;
      $('scaleNote' + i).textContent = 'Raw counts \u00b7 autoscale';
    }
    b.ringWritePos = 0;
    b.ringCount = 0;
    b.packetCount = 0;
    b.sampleCount = 0;
    b.malformedCount = 0;
    b.seconds = 0;
    b.battery = '\u2014';
    b.firmware = '\u2014';
    b.hardwareRev = '\u2014';
    b.modelNumber = 'AC-019';
    b.hasUnsaved = false;
    b.firstPacketMs = null;
    b.lastPacketMs = null;
    b.lastLiveAnalysisMs = 0;
    b.sessionOriginMs = performance.now();
    b.lastRenderedPacketCount = -1;
    scheduleBleRender();
  }

  function armBleTimeout(ms, msg) {
    if (state.ble.setupTimerId !== null) clearTimeout(state.ble.setupTimerId);
    const sid = state.ble.sessionId;
    state.ble.setupTimerId = window.setTimeout(function () {
      if (sid === state.ble.sessionId) stopBleSession(msg, 'timeout');
    }, ms);
  }

  function stopBleSession(detailMsg, reasonCode) {
    const b = state.ble;
    b.sessionId++;
    if (b.setupTimerId !== null) { clearTimeout(b.setupTimerId); b.setupTimerId = null; }
    if (b.tickIntervalId !== null) { clearInterval(b.tickIntervalId); b.tickIntervalId = null; }
    if (b.demoIntervalId !== null) { clearInterval(b.demoIntervalId); b.demoIntervalId = null; }

    if (b.commandChar && b.onCommandNotify) b.commandChar.removeEventListener('characteristicvaluechanged', b.onCommandNotify);
    if (b.ecgChar && b.onEcgNotify) b.ecgChar.removeEventListener('characteristicvaluechanged', b.onEcgNotify);
    if (b.device && b.onDisconnect) b.device.removeEventListener('gattserverdisconnected', b.onDisconnect);

    const dev = b.device;
    b.commandChar = null;
    b.ecgChar = null;
    b.device = null;
    if (dev && dev.gatt && dev.gatt.connected) {
      try { dev.gatt.disconnect(); } catch (_) {}
    }

    b.active = false;
    b.busy = false;
    b.stopReason = reasonCode || 'stopped';
    releaseWakeLockIfIdle();

    setBleStatus(b.packetCount > 0 ? '6L capture stopped' : 'Ready to connect (6L BLE)', detailMsg || 'Capture stopped.');
    if (detailMsg) logEvent(detailMsg);
    syncBleControlsUI();
    scheduleBleRender();

    if (b.sampleCount > 0) analyzeSixLeadSession(false);
  }

  function startBleTicker(sid) {
    const b = state.ble;
    if (b.tickIntervalId !== null) clearInterval(b.tickIntervalId);
    b.tickIntervalId = window.setInterval(function () {
      if (sid !== b.sessionId) return;
      const now = performance.now();
      if (b.firstPacketMs !== null) b.seconds = (now - b.firstPacketMs) / 1000;
      syncBleControlsUI();

      if (b.sampleCount >= 1050 && (now - b.lastLiveAnalysisMs) > 2200) {
        b.lastLiveAnalysisMs = now;
        analyzeSixLeadSession(true);
      }

      if (b.seconds >= b.targetDurationS) {
        stopBleSession('Capture complete. Automated EKG Overview, Raw ZIP, and 6-Lead PDF Report are ready.', 'completed_duration');
      } else if (b.lastPacketMs !== null && (now - b.lastPacketMs) > 3000) {
        stopBleSession('No new ECG packets for 3 seconds. Capture stopped; data preserved in memory.', 'packet_timeout_3s');
      }
    }, 100);
  }

  function ingestBleNotification(sid, canonicalUuid, bytes) {
    const b = state.ble;
    if (sid !== b.sessionId) return;
    const now = performance.now();
    b.packets.push({
      receivedUnixS: Date.now() / 1000,
      elapsedS: (now - b.sessionOriginMs) / 1000,
      characteristic: canonicalUuid,
      data: bytes
    });
    if (!b.synthetic) b.hasUnsaved = true;

    if (canonicalUuid !== P.CANONICAL_UUID.ecg) {
      logEvent('6L command indication received (' + bytes.byteLength + ' byte' + (bytes.byteLength === 1 ? ': 0x' + P.bytesToHex(bytes) : 's') + ').');
      return;
    }

    b.packetCount++;
    const nextPos = P.decodeIntoRing(bytes, b.rings, b.ringWritePos, RING_CAPACITY);
    if (nextPos === -1) {
      b.malformedCount++;
      stopBleSession('Unexpected ECG payload (' + bytes.byteLength + ' bytes). Stopped safely; raw packet preserved.', 'unexpected_ecg_payload_length');
      return;
    }

    if (b.firstPacketMs === null) {
      b.firstPacketMs = now;
      b.active = true;
      if (b.setupTimerId !== null) { clearTimeout(b.setupTimerId); b.setupTimerId = null; }
      setBleStatus(b.synthetic ? 'Simulating live 300 Hz M2 stream' : 'Receiving live 300 Hz M2 signal', BLE_READY_DETAIL);
      logEvent('First valid 36-byte M2 frame received.');
      startBleTicker(sid);
    }

    b.lastPacketMs = now;
    b.ringWritePos = nextPos;
    b.ringCount = Math.min(RING_CAPACITY, b.ringCount + P.SAMPLES_PER_PACKET);
    b.sampleCount += P.SAMPLES_PER_PACKET;
    scheduleBleRender();
  }

  async function beginBleConnect() {
    const b = state.ble;
    if (b.busy || !navigator.bluetooth) return;

    const optionalServices = [
      P.BLE_UUID.service,
      P.BLE_UUID.deviceInfoService,
      P.BLE_UUID.batteryService,
      'generic_access'
    ];
    const requestOptions = $('acceptAllToggle').checked
      ? { acceptAllDevices: true, optionalServices: optionalServices }
      : {
          filters: [
            { services: [P.BLE_UUID.service] },
            { namePrefix: 'Kardia' },
            { namePrefix: 'kardia' },
            { namePrefix: 'AliveCor' },
            { namePrefix: 'AC-' }
          ],
          optionalServices: optionalServices
        };

    b.sessionId++;
    const sid = b.sessionId;
    b.targetDurationS = Number($('bleDurationSelect').value) || 30;
    b.synthetic = false;
    b.busy = true;
    setBleStatus('Select KardiaMobile 6L in browser picker', BLE_READY_DETAIL);
    syncBleControlsUI();

    let device;
    try {
      device = await navigator.bluetooth.requestDevice(requestOptions);
    } catch (err) {
      if (sid !== b.sessionId) return;
      b.busy = false;
      const cancelled = err && (err.name === 'NotFoundError' || /cancel/i.test(err.message || ''));
      setBleStatus('Ready to connect (6L BLE)', cancelled ? BLE_READY_DETAIL : String(err.message || err));
      logEvent(cancelled ? 'Device selection cancelled.' : ('BLE picker error: ' + (err.message || err)));
      syncBleControlsUI();
      return;
    }
    if (sid !== b.sessionId) return;

    resetBleBuffers();
    b.device = device;
    requestWakeLock();

    b.onDisconnect = function () {
      if (sid === b.sessionId) stopBleSession('Bluetooth disconnected. Captured data preserved in memory.', 'ble_disconnected');
    };
    device.addEventListener('gattserverdisconnected', b.onDisconnect);

    setBleStatus('Connecting to 6L over BLE\u2026', BLE_READY_DETAIL);
    logEvent('Connecting to KardiaMobile 6L peripheral\u2026');
    armBleTimeout(60000, 'BLE connection timed out. Wake the 6L immediately before connecting and retry.');
    syncBleControlsUI();

    try {
      let server;
      try {
        server = await device.gatt.connect();
      } catch (_) {
        if (sid !== b.sessionId) return;
        await new Promise(function (r) { window.setTimeout(r, 350); });
        if (sid !== b.sessionId) return;
        server = await device.gatt.connect();
      }
      if (sid !== b.sessionId) return;

      const vendorSvc = await server.getPrimaryService(P.BLE_UUID.service);
      if (sid !== b.sessionId) return;

      // Read optional Battery (2A19) & Device Info (2A24 Model, 2A26 Firmware, 2A27 Hardware; avoids blocklisted 2A25 Serial)
      try {
        const bSvc = await server.getPrimaryService(P.BLE_UUID.batteryService);
        const bChar = await bSvc.getCharacteristic(P.BLE_UUID.batteryLevel);
        const bv = await bChar.readValue();
        if (bv.byteLength >= 1) b.battery = bv.getUint8(0) + ' %';
      } catch (_) {}
      try {
        const iSvc = await server.getPrimaryService(P.BLE_UUID.deviceInfoService);
        const readStr = async function (uuid) {
          try {
            const ch = await iSvc.getCharacteristic(uuid);
            const dv = await ch.readValue();
            return new TextDecoder().decode(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength)).replace(/\0/g, '').trim();
          } catch (_) { return ''; }
        };
        const fw = await readStr(P.BLE_UUID.firmwareRevision);
        const hw = await readStr(P.BLE_UUID.hardwareRevision);
        const mdl = await readStr(P.BLE_UUID.modelNumber);
        if (fw) b.firmware = fw;
        if (hw) b.hardwareRev = hw;
        if (mdl) b.modelNumber = mdl;
      } catch (_) {}
      if (sid !== b.sessionId) return;

      const commandChar = await vendorSvc.getCharacteristic(P.BLE_UUID.command);
      const ecgChar = await vendorSvc.getCharacteristic(P.BLE_UUID.ecg);
      if (!commandChar.properties.write || !commandChar.properties.indicate || !ecgChar.properties.notify) {
        stopBleSession('Peripheral GATT properties do not match Kardia 6L M2 interface.', 'invalid_props');
        return;
      }

      let localName = (device.name || '').trim();
      if (!localName) {
        try {
          const gSvc = await server.getPrimaryService('generic_access');
          const nChar = await gSvc.getCharacteristic('gap.device_name');
          const nv = await nChar.readValue();
          localName = new TextDecoder().decode(new Uint8Array(nv.buffer, nv.byteOffset, nv.byteLength)).replace(/\0/g, '').trim();
        } catch (_) {}
      }
      if (!localName) localName = ($('nameOverrideInput').value || '').trim();
      if (!localName) {
        stopBleSession('Missing advertised BLE local name required for M2 compatibility command.', 'missing_name');
        return;
      }

      b.commandChar = commandChar;
      b.ecgChar = ecgChar;
      setBleStatus('Preparing M2 6-lead stream\u2026', BLE_READY_DETAIL);
      armBleTimeout(45000, 'No ECG packets received within 45s. Check OS BLE bonding (see Device Guide) and electrode skin contact.');

      b.onCommandNotify = function (ev) {
        const dv = ev.target && ev.target.value;
        if (!dv) return;
        const copy = new Uint8Array(dv.byteLength);
        copy.set(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        ingestBleNotification(sid, P.CANONICAL_UUID.command, copy);
      };
      commandChar.addEventListener('characteristicvaluechanged', b.onCommandNotify);
      await commandChar.startNotifications();
      if (sid !== b.sessionId) return;

      const cmdBytes = P.startCommand(localName);
      if (typeof commandChar.writeValueWithResponse === 'function') {
        await commandChar.writeValueWithResponse(cmdBytes);
      } else {
        await commandChar.writeValue(cmdBytes);
      }
      if (sid !== b.sessionId) return;

      b.onEcgNotify = function (ev) {
        const dv = ev.target && ev.target.value;
        if (!dv) return;
        const copy = new Uint8Array(dv.byteLength);
        copy.set(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        ingestBleNotification(sid, P.CANONICAL_UUID.ecg, copy);
      };
      ecgChar.addEventListener('characteristicvaluechanged', b.onEcgNotify);
      await ecgChar.startNotifications();
      if (sid !== b.sessionId) return;

      setBleStatus('Waiting for electrode contact\u2026', BLE_READY_DETAIL);
      logEvent('M2 command sent & ECG notifications active. Waiting for first frame\u2026');
      syncBleControlsUI();
    } catch (err) {
      if (sid !== b.sessionId) return;
      const errText = err && err.message ? err.message : String(err);
      const authHint = /auth|security|insufficient|gatt/i.test(errText)
        ? ' (Check BLE bonding — see Device Guide for single-bond reset steps.)'
        : '';
      stopBleSession('BLE error: ' + errText + authHint, 'ble_error');
    }
  }

  async function handleBleCsvUpload(file) {
    if (!file) return;
    if (state.mode !== '6l') switchHardwareMode('6l');
    const b = state.ble;
    if (b.busy) stopBleSession('Stopped active session for CSV import.', 'csv_import');

    try {
      const text = await file.text();
      const parsed = P.parseRawCaptureCSV(text);
      if (!parsed.packets.length) {
        setBleStatus('CSV Import Failed', 'No valid M2 BLE notification records found in ' + file.name + '.');
        return;
      }
      if (parsed.requestedMode && parsed.requestedMode !== 'M2') {
        setBleStatus('Unsupported Capture Mode (' + parsed.requestedMode + ')', 'Only confirmed M2 captures can be decoded as 300 Hz 6-lead recordings.');
        return;
      }

      resetBleBuffers();
      b.synthetic = false;
      b.hasUnsaved = false;
      b.packets = parsed.packets;
      for (let i = 0; i < parsed.packets.length; i++) {
        const pkt = parsed.packets[i];
        if (P.normalizeCharacteristicUuid(pkt.characteristic) !== P.CANONICAL_UUID.ecg) continue;
        b.packetCount++;
        const nextPos = P.decodeIntoRing(pkt.data, b.rings, b.ringWritePos, RING_CAPACITY);
        if (nextPos === -1) {
          b.malformedCount++;
        } else {
          b.ringWritePos = nextPos;
          b.ringCount = Math.min(RING_CAPACITY, b.ringCount + 9);
          b.sampleCount += 9;
        }
      }
      b.seconds = b.sampleCount / 300;
      b.targetDurationS = Math.max(30, Math.ceil(b.seconds));
      b.stopReason = 'imported_csv';
      setBleStatus('Loaded Raw CSV (' + file.name + ')', b.packetCount + ' ECG packets (' + b.seconds.toFixed(1) + 's @ 300 Hz) imported and analyzed.');
      logEvent('Imported raw 6L CSV: ' + b.packetCount + ' packets, ' + b.sampleCount + ' sample pairs.');
      syncBleControlsUI();
      scheduleBleRender();
      analyzeSixLeadSession(false, file.name);
    } catch (err) {
      setBleStatus('CSV Import Error', String(err.message || err));
    }
  }

  function beginBleLiveSimulation(synthCfg) {
    const b = state.ble;
    if (b.busy) return;
    b.sessionId++;
    const sid = b.sessionId;
    const cfg = synthCfg || {
      bpm: 72,
      duration: Number($('bleDurationSelect').value) || 30,
      rhythm: 'nsr',
      mains: '60',
      wander: 'resp'
    };

    b.targetDurationS = Math.min(120, Math.max(6, Number(cfg.duration) || 30));
    resetBleBuffers();
    b.synthetic = true;
    b.busy = true;
    b.battery = '98 %';
    b.firmware = 'synthetic-m2';
    requestWakeLock();

    const sched = DSP.buildBeatSchedule(b.targetDurationS + 2, cfg.rhythm || 'nsr', cfg.bpm || 72);
    const bPtrRef = { idx: 0 };
    const evalOpts = {
      rhythm: cfg.rhythm || 'nsr',
      wanderAmp: cfg.wander === 'flat' ? 0 : (cfg.wander === 'high' ? 0.55 : 0.18),
      mainsFreq: cfg.mains === '60' ? 60 : (cfg.mains === '50' ? 50 : 0),
      mainsAmp: cfg.mains === 'none' ? 0 : 0.08
    };
    const evalFn = function (tSec) {
      return DSP.evaluateSyntheticLeadPairMv(tSec, sched.beatList, bPtrRef, evalOpts);
    };

    logEvent('Started synthetic 6L M2 stream (' + (cfg.rhythm || 'nsr').toUpperCase() + ' ' + sched.bpm + ' BPM).');
    syncBleControlsUI();
    ingestBleNotification(sid, P.CANONICAL_UUID.command, new Uint8Array([0x01]));

    let sampleCursor = 0;
    b.demoIntervalId = window.setInterval(function () {
      if (sid !== b.sessionId) return;
      const pkt = P.generateSyntheticM2Packet(sampleCursor, evalFn);
      sampleCursor += P.SAMPLES_PER_PACKET;
      ingestBleNotification(sid, P.CANONICAL_UUID.ecg, pkt);
    }, 30);
  }

  function generateInstantSixLeadSession(cfg) {
    const b = state.ble;
    if (b.busy) stopBleSession('Stopped previous session.', 'replaced');
    const dur = Math.min(60, Math.max(6, Number(cfg.duration) || 30));
    b.targetDurationS = dur;
    resetBleBuffers();
    b.synthetic = true;
    b.battery = '100 %';
    b.firmware = 'synthetic-m2';

    const sched = DSP.buildBeatSchedule(dur + 1, cfg.rhythm, cfg.bpm);
    const bPtrRef = { idx: 0 };
    const evalOpts = {
      rhythm: cfg.rhythm,
      wanderAmp: cfg.wander === 'flat' ? 0 : (cfg.wander === 'high' ? 0.60 : 0.22),
      mainsFreq: cfg.mains === '60' ? 60 : (cfg.mains === '50' ? 50 : 0),
      mainsAmp: cfg.mains === 'none' ? 0 : 0.10
    };
    const evalFn = function (tSec) {
      return DSP.evaluateSyntheticLeadPairMv(tSec, sched.beatList, bPtrRef, evalOpts);
    };

    const baseUnix = Date.now() / 1000;
    b.packets.push({
      receivedUnixS: baseUnix,
      elapsedS: 0.01,
      characteristic: P.CANONICAL_UUID.command,
      data: new Uint8Array([0x01])
    });

    const totalPackets = Math.ceil((dur * 300) / 9);
    for (let p = 0; p < totalPackets; p++) {
      const pkt = P.generateSyntheticM2Packet(p * 9, evalFn);
      b.packets.push({
        receivedUnixS: baseUnix + 0.03 * (p + 1),
        elapsedS: 0.02 + 0.03 * p,
        characteristic: P.CANONICAL_UUID.ecg,
        data: pkt
      });
      b.ringWritePos = P.decodeIntoRing(pkt, b.rings, b.ringWritePos, RING_CAPACITY);
      b.ringCount = Math.min(RING_CAPACITY, b.ringCount + 9);
      b.packetCount++;
      b.sampleCount += 9;
    }
    b.seconds = b.sampleCount / 300;
    b.stopReason = 'synthetic_batch';
    const label = 'Synthetic 6L (' + cfg.rhythm.toUpperCase() + ' ' + sched.bpm + ' BPM)';
    setBleStatus(label, 'Automated EKG Overview, interactive 6-lead strip, and Vector PDF/SVG Report are ready.');
    logEvent('Synthesized ' + b.packetCount + ' M2 packets (' + b.sampleCount + ' sample pairs).');
    syncBleControlsUI();
    scheduleBleRender();
    analyzeSixLeadSession(false, label);
  }

  // Rolling 6-Lead Canvas Renderer
  function createBleGridPattern(ctx, dpr) {
    const sx = Math.max(1, Math.round(24 * dpr));
    const sy = Math.max(1, Math.round(20 * dpr));
    const tile = document.createElement('canvas');
    tile.width = sx;
    tile.height = sy;
    const tctx = tile.getContext('2d');
    tctx.fillStyle = '#070b10';
    tctx.fillRect(0, 0, sx, sy);
    tctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
    tctx.lineWidth = Math.max(1, 0.65 * dpr);
    tctx.beginPath();
    tctx.moveTo(0.5, 0); tctx.lineTo(0.5, sy);
    tctx.moveTo(0, 0.5); tctx.lineTo(sx, 0.5);
    tctx.stroke();
    return ctx.createPattern(tile, 'repeat');
  }

  function resizeBleCanvases() {
    if (state.mode !== '6l') return;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    for (let i = 0; i < bleCanvasViews.length; i++) {
      const cv = bleCanvasViews[i];
      const rect = cv.canvas.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) continue;
      const w = Math.round(rect.width * dpr);
      const h = Math.round(rect.height * dpr);
      if (cv.width !== w || cv.height !== h || cv.dpr !== dpr) {
        cv.width = w; cv.height = h; cv.dpr = dpr;
        cv.canvas.width = w; cv.canvas.height = h;
        cv.gridPattern = createBleGridPattern(cv.ctx, dpr);
        cv.lastSpan = -1;
      }
    }
    scheduleBleRender();
  }

  function scheduleBleRender() {
    if (state.ble.rafPending) return;
    state.ble.rafPending = true;
    window.requestAnimationFrame(renderBleTraces);
  }

  function renderBleTraces() {
    const b = state.ble;
    b.rafPending = false;
    if (state.mode !== '6l') return;

    if (b.lastRenderedPacketCount !== b.packetCount) {
      $('packetCountValue').textContent = String(b.packetCount);
      $('sampleCountValue').textContent = String(b.sampleCount);
      $('malformedCountValue').textContent = String(b.malformedCount);
      b.lastRenderedPacketCount = b.packetCount;
    }

    const count = b.ringCount;
    const oldest = count < RING_CAPACITY ? 0 : b.ringWritePos;

    for (let l = 0; l < 6; l++) {
      const cv = bleCanvasViews[l];
      if (!cv.width || !cv.height) continue;
      const ctx = cv.ctx;
      ctx.fillStyle = cv.gridPattern || '#070b10';
      ctx.fillRect(0, 0, cv.width, cv.height);
      if (count < 2) continue;

      const ring = b.rings[l];
      const firstLen = Math.min(count, RING_CAPACITY - oldest);
      const secondLen = count - firstLen;

      let low = Infinity, high = -Infinity;
      for (let i = 0; i < firstLen; i++) {
        const v = ring[oldest + i];
        if (v < low) low = v;
        if (v > high) high = v;
      }
      for (let i = 0; i < secondLen; i++) {
        const v = ring[i];
        if (v < low) low = v;
        if (v > high) high = v;
      }

      const rawRange = high - low;
      const span = rawRange > 200 ? rawRange : 200;
      const center = (low + high) * 0.5;
      const scaleX = cv.width / (RING_CAPACITY - 1);
      const midY = cv.height * 0.5;
      const scaleY = (cv.height * 0.8) / span;

      ctx.beginPath();
      let idx = 0;
      for (let i = 0; i < firstLen; i++) {
        const x = idx * scaleX;
        const y = midY - (ring[oldest + i] - center) * scaleY;
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
        idx++;
      }
      for (let i = 0; i < secondLen; i++) {
        ctx.lineTo(idx * scaleX, midY - (ring[i] - center) * scaleY);
        idx++;
      }
      ctx.strokeStyle = '#3ef3c2';
      ctx.lineWidth = Math.max(1.2, 1.25 * cv.dpr);
      ctx.lineJoin = 'round';
      ctx.stroke();

      const rSpan = Math.round(rawRange);
      if (cv.lastSpan !== rSpan) {
        cv.lastSpan = rSpan;
        $('scaleNote' + l).textContent = '\u0394 ' + rSpan + ' \u00b7 autoscale';
      }
    }
  }

  function analyzeSixLeadSession(isLiveInterim, customLabel) {
    const b = state.ble;
    if (!b.packets.length) return;
    const countsPerMv = Number($('bleCalCountsInput').value) || P.PROVISIONAL_COUNTS_PER_MV;
    const extracted = P.extractSixLeadCaptureData(b.packets, countsPerMv);
    const rawLeads = extracted.leadsMv;
    if (!rawLeads[0].length) return;

    const filterOpts = {
      bandpass: $('dspBandpass').value,
      notch: $('dspNotch').value,
      wavelet: $('dspWavelet').value,
      invertPolarity: $('chkInvert').checked
    };

    const filteredLeads = new Array(6);
    let sigma = 0;
    for (let l = 0; l < 6; l++) {
      const res = DSP.filterEcgBaseband(rawLeads[l], 300, filterOpts);
      filteredLeads[l] = res.denoised;
      if (l === 1) sigma = res.sigma;
      if (filterOpts.invertPolarity) {
        for (let k = 0; k < rawLeads[l].length; k++) rawLeads[l][k] = -rawLeads[l][k];
      }
    }

    // Use Lead II for primary detection unless Channel 2 is railed (e.g., 1-lead hand-to-hand mode!)
    const ch2Railed = extracted.transport.totalSamplePairs > 0 &&
      (extracted.transport.ch2RailSamples / extracted.transport.totalSamplePairs) > 0.15;
    const detectPrimary = ch2Railed ? filteredLeads[0] : filteredLeads[1];
    const dualCh = ch2Railed ? { leadI: filteredLeads[0], leadII: null } : { leadI: filteredLeads[0], leadII: filteredLeads[1] };

    let det = DSP.detectBeatsAndMetrics(detectPrimary, 300, dualCh);
    if (!det.metrics && !ch2Railed) {
      const detI = DSP.detectBeatsAndMetrics(filteredLeads[0], 300, { leadI: filteredLeads[0], leadII: filteredLeads[1] });
      if (detI.beats.length > det.beats.length) det = detI;
    }

    const fallbackAxis = ch2Railed ? null : DSP.computeFrontalAxisDegrees(filteredLeads[0], filteredLeads[5], det.beats, 300);
    const qrsAxis = (det.metrics && det.metrics.qrsAxisDeg !== null) ? det.metrics.qrsAxisDeg : fallbackAxis;

    const a = state.analysis;
    a.hasData = true;
    a.isSixLead = true;
    a.synthetic = b.synthetic;
    a.sourceLabel = customLabel || (b.synthetic ? 'Synthetic 6L M2' : 'KardiaMobile 6L BLE');
    a.ecgFs = 300;
    a.rawLeadsMv = rawLeads;
    a.filteredLeadsMv = filteredLeads;
    a.carrierHzTrace = new Float32Array(0);
    a.beats = det.beats;
    a.metrics = det.metrics;
    a.frontalAxisDeg = qrsAxis;
    a.carrierSnrDb = null;
    a.transport = extracted.transport;
    a.waveletSigma = sigma;

    a.overview = DSP.evaluateClinicalOverview({
      isSixLead: true,
      ecgFs: 300,
      leadsMv: filteredLeads,
      beats: det.beats,
      metrics: det.metrics,
      frontalAxisDeg: qrsAxis,
      transport: extracted.transport
    });

    if (!isLiveInterim) {
      if (extracted.transport.observedPacketRateHz) {
        logEvent(
          'Transport audit: ' + extracted.transport.observedPacketRateHz.toFixed(2) + ' pkt/s (' +
          extracted.transport.impliedSampleRateHz.toFixed(1) + ' Hz implied), ' +
          (extracted.transport.divisibleBy4Ratio * 100).toFixed(1) + '% 14-bit aligned.'
        );
      }
      if (ch2Railed && a.selectedLeadIdx === 1) {
        setInspectedLeadIndex(0);
      }
      const totalDur = filteredLeads[0].length / 300;
      a.viewStartSec = 0;
      a.viewWindowSec = Math.min(6.0, Math.max(2.0, totalDur));
      updatePanSlider();
      renderBeatsTable();
      renderSamplesTable();
    }
    renderSummaryOverview();
    updateSharedTelemetryUI();
    scheduleStripRender();
  }

  // =========================================================================
  // KARDIAMOBILE CLASSIC AC-009 — 19 kHz ULTRASONIC FM AUDIO PIPELINE
  // =========================================================================

  function runFmDspPipeline() {
    const fm = state.fm;
    if (!fm.rawChannels.length || !fm.rawChannels[0].length) return;
    const t0 = performance.now();

    const fc = Number($('dspCarrier').value) || 19000;
    const cal = Number($('dspCal').value) || 200;
    const edgeMode = $('dspEdge').value;
    const fs = fm.audioFs;
    const nfft = 4096;

    let bestCh = 0, bestPower = -1, bestSpec = null;
    for (let ch = 0; ch < fm.rawChannels.length; ch++) {
      const spec = DSP.computeWelchSpectrum(fm.rawChannels[ch], fs, nfft);
      const pCar = DSP.bandPower(spec.psd, fs, nfft, fc - 1000, fc + 1000);
      if (pCar > bestPower) { bestPower = pCar; bestCh = ch; bestSpec = spec; }
    }

    fm.selectedChannel = bestCh;
    fm.fftFreqs = bestSpec.freqs;
    fm.fftDb = bestSpec.db;

    const pSig = DSP.bandPower(bestSpec.psd, fs, nfft, fc - 450, fc + 450);
    const pNoiseLow = DSP.bandPower(bestSpec.psd, fs, nfft, Math.max(500, fc - 2500), Math.max(1000, fc - 1400));
    const pNoiseHigh = DSP.bandPower(bestSpec.psd, fs, nfft, Math.min(fs * 0.49, fc + 1400), Math.min(fs * 0.495, fc + 2500));
    const snrDb = 10 * Math.log10(Math.max(1e-18, pSig) / Math.max(1e-18, 0.5 * (pNoiseLow + pNoiseHigh)));

    const demod = DSP.demodulateKardiaFM(fm.rawChannels[bestCh], fs, fc, cal);
    const ecgFs = demod.ecgFs;

    let iStart = 0, iEnd = demod.rawMv.length;
    if (edgeMode === 'fixed') {
      const trim = Math.round(0.35 * ecgFs);
      if (demod.rawMv.length > trim * 3) { iStart = trim; iEnd = demod.rawMv.length - trim; }
    } else if (edgeMode === 'auto') {
      const medEnv = DSP.approxPercentile(demod.envTrace, 0.5);
      const envThr = medEnv * 0.25;
      while (iStart < demod.rawMv.length - 1 && demod.envTrace[iStart] < envThr) iStart++;
      while (iEnd > iStart + 1 && demod.envTrace[iEnd - 1] < envThr) iEnd--;
      const guard = Math.round(0.12 * ecgFs);
      if (iEnd - iStart > guard * 4) { iStart += guard; iEnd -= guard; }
      else { iStart = 0; iEnd = demod.rawMv.length; }
    }

    const slicedRaw = demod.rawMv.slice(iStart, iEnd);
    const slicedCar = demod.carrierTrace.slice(iStart, iEnd);
    const filterOpts = {
      bandpass: $('dspBandpass').value,
      notch: $('dspNotch').value,
      wavelet: $('dspWavelet').value,
      invertPolarity: $('chkInvert').checked
    };
    const filt = DSP.filterEcgBaseband(slicedRaw, ecgFs, filterOpts);
    if (filterOpts.invertPolarity) {
      for (let i = 0; i < slicedRaw.length; i++) slicedRaw[i] = -slicedRaw[i];
    }

    let maxDev = 0;
    for (let i = 0; i < filt.denoised.length; i++) {
      const dev = Math.abs(filt.denoised[i]) * cal;
      if (dev > maxDev) maxDev = dev;
    }

    const det = DSP.detectBeatsAndMetrics(filt.denoised, ecgFs);

    const a = state.analysis;
    a.hasData = filt.denoised.length > 0;
    a.isSixLead = false;
    a.synthetic = fm.synthetic;
    a.sourceLabel = fm.sourceName;
    a.ecgFs = ecgFs;
    a.rawLeadsMv = [slicedRaw];
    a.filteredLeadsMv = [filt.denoised];
    a.carrierHzTrace = slicedCar;
    a.selectedLeadIdx = 0;
    a.beats = det.beats;
    a.metrics = det.metrics;
    a.frontalAxisDeg = null;
    a.carrierSnrDb = snrDb;
    a.transport = null;
    a.waveletSigma = filt.sigma;
    a.peakDevHz = maxDev;

    a.overview = DSP.evaluateClinicalOverview({
      isSixLead: false,
      ecgFs: ecgFs,
      leadsMv: [filt.denoised],
      beats: det.beats,
      metrics: det.metrics,
      carrierSnrDb: snrDb
    });

    const totalDur = filt.denoised.length / Math.max(1, ecgFs);
    a.viewStartSec = 0;
    a.viewWindowSec = Math.min(6.0, Math.max(2.0, totalDur));

    $('btnSaveWav').disabled = false;
    $('btnPreviewAudio').disabled = false;
    $('fftCarrierBadge').textContent = 'fc = ' + (fc / 1000).toFixed(1) + ' kHz \u00b1 ' + cal + ' Hz/mV';
    $('statAudioRate').textContent = fs.toLocaleString() + ' Hz';
    $('statEcgRate').textContent = Math.round(ecgFs) + ' Hz';
    $('statPeakDev').textContent = '\u00b1' + Math.round(maxDev) + ' Hz';
    $('statSigma').textContent = filt.sigma.toFixed(3) + ' mV';

    const elapsedMs = Math.round(performance.now() - t0);
    $('fmStatusMeta').textContent = fs.toLocaleString() + ' Hz \u2192 ' + Math.round(ecgFs) + ' Hz \u2022 ' + elapsedMs + ' ms';

    if (fs < 40000) {
      showSignalGuide('Audio Sample Rate Too Low (' + fs + ' Hz)', 'Low Fs', '19 kHz ultrasonic FM requires >= 44.1 kHz audio (48 kHz uncompressed WAV recommended).');
    } else if (!Number.isFinite(snrDb) || snrDb < 3.0) {
      showSignalGuide('No Strong 19 kHz Ultrasonic Carrier Found', 'Low SNR (' + snrDb.toFixed(1) + ' dB)', 'Bridge both metal pads with your fingers and keep the AC-009 card 2\u20135 cm from the microphone.');
    } else {
      $('signalGuideCard').hidden = true;
      $('fmStatusDetail').textContent = 'Decoded ' + fm.sourceName + ' (' + totalDur.toFixed(1) + 's, ' + det.beats.length + ' beats, Carrier SNR +' + snrDb.toFixed(1) + ' dB).';
    }

    renderSummaryOverview();
    updateSharedTelemetryUI();
    updatePanSlider();
    scheduleStripRender();
    scheduleFftRender();
    renderBeatsTable();
    renderSamplesTable();
  }

  function showSignalGuide(title, badge, reason) {
    $('signalGuideTitle').textContent = title;
    $('signalGuideBadge').textContent = badge;
    $('signalGuideReason').textContent = reason;
    $('signalGuideCard').hidden = false;
  }

  async function acquireRawUltrasonicStream() {
    const strictRaw = {
      audio: {
        channelCount: { ideal: 1 }, sampleRate: { ideal: 48000 }, sampleSize: { ideal: 16 },
        echoCancellation: { exact: false }, noiseSuppression: { exact: false }, autoGainControl: { exact: false },
        voiceIsolation: false, googEchoCancellation: false, googAutoGainControl: false,
        googNoiseSuppression: false, googHighpassFilter: false, googTypingNoiseDetection: false, googNoiseReduction: false
      }
    };
    const softRaw = {
      audio: {
        channelCount: 1, sampleRate: { ideal: 48000 },
        echoCancellation: false, noiseSuppression: false, autoGainControl: false,
        voiceIsolation: false, googEchoCancellation: false, googAutoGainControl: false,
        googNoiseSuppression: false, googHighpassFilter: false
      }
    };
    try {
      return await navigator.mediaDevices.getUserMedia(strictRaw);
    } catch (err) {
      if (err && (err.name === 'OverconstrainedError' || err.name === 'TypeError')) {
        return await navigator.mediaDevices.getUserMedia(softRaw);
      }
      throw err;
    }
  }

  function showMicDiagnostics(err) {
    const ul = $('micDiagTips');
    ul.textContent = '';
    $('micDiagTitle').textContent = !window.isSecureContext ? 'HTTPS Required for Live Microphone' : 'Could Not Access Microphone';
    $('micDiagBadge').textContent = (err && err.name) || 'Mic Check';
    $('micDiagMessage').textContent = (err && err.message) ? err.message : 'Microphone capture is unavailable in this browser context.';
    const tips = [
      'Ensure this page is served over HTTPS or http://localhost and Microphone access is allowed.',
      'Or record a 48 kHz uncompressed WAV externally and click Upload Audio.'
    ];
    for (let i = 0; i < tips.length; i++) {
      const li = document.createElement('li');
      li.textContent = tips[i];
      ul.appendChild(li);
    }
    $('micDiagCard').hidden = false;
  }

  function runLiveFmInterimDecode(fs) {
    const fm = state.fm;
    if (!fm.isRecording || fm.recLiveBusy || fm.recLastSnrDb < 3) return;
    let total = 0;
    for (let i = 0; i < fm.recChunks.length; i++) total += fm.recChunks[i].length;
    if (total < fs * 3.5) return;

    fm.recLiveBusy = true;
    try {
      const maxLen = Math.min(total, fs * 8);
      const tail = new Float32Array(maxLen);
      let rem = maxLen, idx = fm.recChunks.length - 1;
      while (rem > 0 && idx >= 0) {
        const ch = fm.recChunks[idx];
        const take = Math.min(rem, ch.length);
        tail.set(ch.subarray(ch.length - take), rem - take);
        rem -= take;
        idx--;
      }
      const fc = Number($('dspCarrier').value) || 19000;
      const cal = Number($('dspCal').value) || 200;
      const demod = DSP.demodulateKardiaFM(tail, fs, fc, cal);
      const filt = DSP.filterEcgBaseband(demod.rawMv, demod.ecgFs, { bandpass: 'standard', notch: 'off', wavelet: 'off' });
      const det = DSP.detectBeatsAndMetrics(filt.denoised, demod.ecgFs);
      if (det.metrics && Number.isFinite(det.metrics.hr) && det.metrics.hr >= 30 && det.metrics.hr <= 240) {
        $('recLiveBpmVal').textContent = String(Math.round(det.metrics.hr));
        $('recLiveBpmPill').hidden = false;
      }
    } catch (_) {
    } finally {
      fm.recLiveBusy = false;
    }
  }

  async function startFmRecording() {
    const fm = state.fm;
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showMicDiagnostics(new Error('navigator.mediaDevices.getUserMedia unavailable'));
      return;
    }
    $('micDiagCard').hidden = true;
    stopAudioPreview();

    try {
      const stream = await acquireRawUltrasonicStream();
      const track = stream.getAudioTracks()[0];
      const settings = (track && track.getSettings) ? track.getSettings() : {};
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      let ctx;
      try { ctx = new AudioCtx({ sampleRate: 48000, latencyHint: 'interactive' }); } catch (_) { ctx = new AudioCtx(); }
      if (ctx.state === 'suspended') await ctx.resume();

      const postProc = settings.echoCancellation === true || settings.noiseSuppression === true || settings.autoGainControl === true;
      $('recTrackBadge').className = postProc ? 'badge badge-amber' : 'badge badge-mint';
      $('recTrackBadge').textContent = ctx.sampleRate.toLocaleString() + ' Hz \u2022 ' +
        (postProc ? 'Warning: OS Audio Processing Active' : 'Raw Capture (AEC/NS/AGC Off)');

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 4096;
      analyser.smoothingTimeConstant = 0.5;

      const processor = ctx.createScriptProcessor(4096, 1, 1);
      fm.recChunks = [];
      processor.addEventListener('audioprocess', function (e) {
        if (!fm.isRecording) return;
        fm.recChunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
      });

      const silent = ctx.createGain();
      silent.gain.value = 0;
      source.connect(analyser);
      source.connect(processor);
      processor.connect(silent);
      silent.connect(ctx.destination);

      fm.recStream = stream; fm.recCtx = ctx; fm.recSource = source;
      fm.recAnalyser = analyser; fm.recProcessor = processor;
      fm.isRecording = true; fm.recStartTime = performance.now();
      fm.recLastSnrDb = -100; fm.recLockedOnce = false; fm.recLiveBusy = false;

      requestWakeLock();
      $('signalGuideCard').hidden = true;
      $('recLiveBpmPill').hidden = true;
      $('recHud').hidden = false;
      $('btnFmRecord').classList.add('recording');
      $('btnFmRecordLabel').textContent = 'Stop Recording';

      clearInterval(fm.recLiveTimerId);
      fm.recLiveTimerId = window.setInterval(function () { runLiveFmInterimDecode(ctx.sampleRate); }, 1000);

      const freqBins = new Float32Array(analyser.frequencyBinCount);
      const updateHud = function () {
        if (!fm.isRecording) return;
        const elapsed = (performance.now() - fm.recStartTime) / 1000;
        const target = Number($('recTargetSec').value) || 0;
        const autoStop = $('chkAutoStop').checked;

        if (target > 0) {
          const rem = Math.max(0, target - elapsed);
          const pct = Math.min(100, (elapsed / target) * 100);
          $('recCountdownBar').style.width = pct.toFixed(1) + '%';
          $('recCountdownPct').textContent = Math.round(pct) + '%';
          if (rem > 0) {
            $('recTimer').classList.remove('target-reached');
            $('recTimer').textContent = rem.toFixed(1) + 's';
            $('recTimerSub').textContent = elapsed.toFixed(1) + 's / ' + target + 's target';
          } else {
            $('recTimer').classList.add('target-reached');
            if (autoStop) { stopFmRecordingAndDecode(); return; }
            $('recTimer').textContent = '+' + (elapsed - target).toFixed(1) + 's';
          }
        } else {
          $('recTimer').textContent = elapsed.toFixed(1) + 's';
          $('recTimerSub').textContent = 'Unlimited';
          $('recCountdownBar').style.width = Math.min(100, (elapsed / 30) * 100).toFixed(1) + '%';
        }

        analyser.getFloatFrequencyData(freqBins);
        const binHz = ctx.sampleRate / analyser.fftSize;
        const kCar0 = Math.max(0, Math.floor(18200 / binHz));
        const kCar1 = Math.min(freqBins.length - 1, Math.ceil(19800 / binHz));
        const kRef0 = Math.max(0, Math.floor(15500 / binHz));
        const kRef1 = Math.min(freqBins.length - 1, Math.ceil(17200 / binHz));

        let carMax = -120;
        for (let k = kCar0; k <= kCar1; k++) if (freqBins[k] > carMax) carMax = freqBins[k];
        let refSum = 0, refCnt = 0;
        for (let k = kRef0; k <= kRef1; k++) { refSum += freqBins[k]; refCnt++; }
        const snr = carMax - (refCnt > 0 ? refSum / refCnt : -100);
        fm.recLastSnrDb = snr;
        const lockPct = Math.max(0, Math.min(100, ((snr + 2) / 28) * 100));

        if (snr >= 4) {
          fm.recLockedOnce = true;
          $('signalGuideCard').hidden = true;
        } else if (!fm.recLockedOnce && elapsed > 5.0 && $('signalGuideCard').hidden) {
          showSignalGuide('Waiting for 19 kHz Ultrasonic Tone\u2026', 'Searching', 'Touch both metal pads on your KardiaMobile AC-009 within 2\u20135 cm of the microphone.');
        }

        $('carrierLockBar').style.width = lockPct.toFixed(0) + '%';
        $('carrierLockText').textContent = snr > 8
          ? ('Carrier Locked (+' + snr.toFixed(1) + ' dB)')
          : (snr > 3 ? ('Weak Carrier (+' + snr.toFixed(1) + ' dB)') : 'Searching\u2026');

        fm.recRafId = window.requestAnimationFrame(updateHud);
      };
      fm.recRafId = window.requestAnimationFrame(updateHud);
    } catch (err) {
      showMicDiagnostics(err);
    }
  }

  async function stopFmRecordingAndDecode() {
    const fm = state.fm;
    if (!fm.isRecording) return;
    fm.isRecording = false;
    cancelAnimationFrame(fm.recRafId);
    clearInterval(fm.recLiveTimerId);
    releaseWakeLockIfIdle();

    const fs = fm.recCtx ? fm.recCtx.sampleRate : 48000;
    try { fm.recProcessor.disconnect(); } catch (_) {}
    try { fm.recSource.disconnect(); } catch (_) {}
    try { fm.recStream.getTracks().forEach(function (tr) { tr.stop(); }); } catch (_) {}
    try { await fm.recCtx.close(); } catch (_) {}

    $('recHud').hidden = true;
    $('btnFmRecord').classList.remove('recording');
    $('btnFmRecordLabel').textContent = 'Record 19 kHz Audio';

    let totalLen = 0;
    for (let i = 0; i < fm.recChunks.length; i++) totalLen += fm.recChunks[i].length;
    if (totalLen < fs * 0.5) {
      $('fmStatusDetail').textContent = 'Recording was shorter than 0.5 seconds.';
      return;
    }

    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (let i = 0; i < fm.recChunks.length; i++) {
      merged.set(fm.recChunks[i], offset);
      offset += fm.recChunks[i].length;
    }
    fm.recChunks = [];

    const stripRoom = $('chkStripRoomNoise').checked;
    const fc = Number($('dspCarrier').value) || 19000;
    fm.rawChannels = [stripRoom ? DSP.isolateUltrasonicBand(merged, fs, fc) : merged];
    fm.audioFs = fs;
    fm.synthetic = false;
    fm.hasUnsaved = true;
    fm.sourceName = 'Mic 19 kHz (' + (totalLen / fs).toFixed(1) + 's)';
    logEvent('Recorded ' + (totalLen / fs).toFixed(1) + 's of ultrasonic audio at ' + fs + ' Hz.');
    runFmDspPipeline();
  }

  async function handleAudioFileUpload(file) {
    if (!file) return;
    if (state.mode !== '1l') switchHardwareMode('1l');
    stopAudioPreview();
    $('fmStatusDetail').textContent = 'Decoding ' + file.name + '\u2026';
    try {
      const buf = await file.arrayBuffer();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const ctx = new AudioCtx();
      const decoded = await ctx.decodeAudioData(buf.slice(0));
      const chs = [];
      for (let c = 0; c < decoded.numberOfChannels; c++) {
        chs.push(new Float32Array(decoded.getChannelData(c)));
      }
      try { await ctx.close(); } catch (_) {}
      state.fm.rawChannels = chs;
      state.fm.audioFs = decoded.sampleRate;
      state.fm.sourceName = file.name;
      state.fm.synthetic = false;
      state.fm.hasUnsaved = false;
      logEvent('Loaded audio file (' + decoded.sampleRate + ' Hz, ' + chs.length + ' ch).');
      runFmDspPipeline();
    } catch (err) {
      $('fmStatusDetail').textContent = 'Could not decode audio file: ' + (err.message || err);
    }
  }

  function stopAudioPreview() {
    const fm = state.fm;
    if (fm.previewSource) { try { fm.previewSource.stop(); } catch (_) {} fm.previewSource = null; }
    if (fm.previewCtx) { try { fm.previewCtx.close(); } catch (_) {} fm.previewCtx = null; }
    fm.isPreviewing = false;
    $('btnPreviewLabel').textContent = 'Preview Audio';
  }

  function toggleAudioPreview() {
    const fm = state.fm;
    if (fm.isPreviewing) { stopAudioPreview(); return; }
    if (!fm.rawChannels.length) return;
    const ch = fm.rawChannels[fm.selectedChannel] || fm.rawChannels[0];
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    const ctx = new AudioCtx();
    const buf = ctx.createBuffer(1, ch.length, fm.audioFs);
    buf.copyToChannel(ch, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    gain.gain.value = 0.30;
    src.connect(gain);
    gain.connect(ctx.destination);
    src.addEventListener('ended', stopAudioPreview);
    src.start();
    fm.previewCtx = ctx;
    fm.previewSource = src;
    fm.isPreviewing = true;
    $('btnPreviewLabel').textContent = 'Stop Preview';
  }

  // =========================================================================
  // AUTOMATED EKG SUMMARY RENDERER & SMOOTH ANIMATED STRIP JUMP
  // =========================================================================

  function renderSummaryOverview() {
    const ov = state.analysis.overview;
    const card = $('summaryCard');
    if (!ov) {
      card.hidden = true;
      return;
    }
    card.hidden = false;
    card.classList.toggle('sev-concern', ov.severity === 'concern');
    card.classList.toggle('sev-interest', ov.severity === 'interest');

    const hb = $('summaryHeadlineBadge');
    hb.textContent = ov.headline;
    hb.className = 'badge ' + (ov.severity === 'concern' ? 'badge-rose' : (ov.severity === 'interest' ? 'badge-amber' : 'badge-mint'));

    const qb = $('summaryQualityBadge');
    qb.textContent = 'Quality: ' + ov.quality;
    qb.className = 'badge ' + (ov.quality === 'GOOD' ? 'badge-mint' : (ov.quality === 'MARGINAL' ? 'badge-amber' : 'badge-rose'));

    $('summaryNarrativeText').textContent = ov.overviewText;

    const flaggedOnly = $('chkFlaggedOnly').checked;
    const grid = $('findingsGrid');
    grid.textContent = '';

    const list = flaggedOnly
      ? ov.findings.filter(function (f) { return f.severity !== 'normal'; })
      : ov.findings;

    if (!list.length) {
      const empty = document.createElement('div');
      empty.className = 'finding-detail';
      empty.textContent = 'No points of concern or borderline findings flagged.';
      grid.appendChild(empty);
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < list.length; i++) {
      const item = list[i];
      const box = document.createElement('article');
      box.className = 'finding-item' +
        (item.severity === 'concern' ? ' is-concern' : (item.severity === 'interest' ? ' is-interest' : ''));
      box.style.animationDelay = Math.min(i * 35, 210) + 'ms';

      const top = document.createElement('div');
      top.className = 'finding-top';

      const tags = document.createElement('div');
      tags.className = 'finding-tags';

      const pill = document.createElement('span');
      pill.className = 'badge ' + (item.severity === 'concern' ? 'badge-rose' : (item.severity === 'interest' ? 'badge-amber' : 'badge-mint'));
      pill.textContent = item.severity === 'concern' ? 'CONCERN' : (item.severity === 'interest' ? 'INTEREST' : 'NORMAL');

      const cat = document.createElement('span');
      cat.className = 'finding-cat';
      cat.textContent = item.category;

      tags.appendChild(pill);
      tags.appendChild(cat);
      top.appendChild(tags);

      if (item.inspectTimeSec !== null) {
        const jumpBtn = document.createElement('button');
        jumpBtn.type = 'button';
        jumpBtn.className = 'btn btn-sm';
        jumpBtn.textContent = 'Jump @ ' + item.inspectTimeSec.toFixed(1) + 's';
        jumpBtn.dataset.jumpSec = String(item.inspectTimeSec);
        top.appendChild(jumpBtn);
      }

      const h4 = document.createElement('h4');
      h4.className = 'finding-title';
      h4.textContent = item.title;

      const p = document.createElement('p');
      p.className = 'finding-detail';
      p.textContent = item.detail;

      box.appendChild(top);
      box.appendChild(h4);
      box.appendChild(p);
      frag.appendChild(box);
    }
    grid.appendChild(frag);
  }

  function smoothJumpToStripTime(centerSec, targetWinSec) {
    const a = state.analysis;
    const sig = a.filteredLeadsMv[0];
    if (!sig || !sig.length) return;
    const totalDur = sig.length / Math.max(1, a.ecgFs);
    const endWin = Math.min(Math.max(1.8, targetWinSec || 3.2), Math.max(2.0, totalDur));
    const endStart = Math.max(0, Math.min(centerSec - endWin * 0.5, Math.max(0, totalDur - endWin)));

    const start0 = a.viewStartSec;
    const win0 = a.viewWindowSec;
    cancelAnimationFrame(a.panAnimId);
    $('ecgCanvas').scrollIntoView({ behavior: 'smooth', block: 'center' });

    const t0 = performance.now();
    const durMs = 280;
    const step = function (now) {
      const u = Math.min(1, (now - t0) / durMs);
      const ease = 1 - Math.pow(1 - u, 3);
      a.viewWindowSec = win0 + (endWin - win0) * ease;
      a.viewStartSec = start0 + (endStart - start0) * ease;
      updatePanSlider();
      renderClinicalStripCanvas();
      if (u < 1) a.panAnimId = requestAnimationFrame(step);
    };
    a.panAnimId = requestAnimationFrame(step);
  }

  // =========================================================================
  // SHARED TELEMETRY, CLINICAL STRIP CANVAS, FFT & TABLES
  // =========================================================================

  function setInspectedLeadIndex(idx) {
    state.analysis.selectedLeadIdx = idx;
    document.querySelectorAll('[data-lead]').forEach(function (b) {
      b.classList.toggle('active', Number(b.dataset.lead) === idx);
    });
  }

  function getFilterSummaryText() {
    const bp = {
      standard: '0.52-40 Hz',
      diagnostic: '0.05-40 Hz',
      monitor: '1.0-30 Hz',
      bypass: 'Unfiltered (Median)'
    }[$('dspBandpass').value] || '0.52-40 Hz';
    const notch = $('dspNotch').value !== 'off' ? (' \u00b7 Notch(' + $('dspNotch').value + ')') : '';
    const wav = ($('dspBandpass').value !== 'bypass' && $('dspWavelet').value !== 'off') ? ' \u00b7 db4' : '';
    return bp + notch + wav;
  }

  function updateSharedTelemetryUI() {
    const a = state.analysis;
    const m = a.metrics;

    $('syntheticBadge').hidden = !(a.hasData && a.synthetic);
    $('activeSourceBadge').textContent = a.hasData ? a.sourceLabel : 'No active trace';
    $('beatCountBadge').textContent = a.beats.length + ' Beats';
    $('btnExportPNG').disabled = !a.hasData;
    $('btnExportPDF').disabled = !a.hasData;
    $('btnExportAnalysisCSV').disabled = !a.hasData;
    $('btnExportAnalysisJSON').disabled = !a.hasData;

    $('valHR').textContent = m ? String(Math.round(m.hr)) : '--';
    $('valRR').textContent = m ? String(Math.round(m.meanRR)) : '--';
    $('valSDNN').textContent = m ? m.sdnn.toFixed(1) : '--';
    $('valRMSSD').textContent = m ? m.rmssd.toFixed(1) : '--';
    $('valQRS').textContent = (m && m.qrs !== null) ? String(Math.round(m.qrs)) : '--';
    $('valPR').textContent = (m && m.pr !== null) ? String(Math.round(m.pr)) : '--';
    $('valQT').textContent = (m && m.qtcF !== null) ? (m.qtcF + ' / ' + m.qtcB) : '--';

    if (a.isSixLead) {
      $('metric8Label').textContent = 'P / QRS / T* Axis';
      if (m && (m.qrsAxisDeg !== null || a.frontalAxisDeg !== null)) {
        const qAx = m.qrsAxisDeg !== null ? m.qrsAxisDeg : a.frontalAxisDeg;
        const fmtAx = function (v) { return v === null || v === undefined ? '--' : ((v >= 0 ? '+' : '') + v); };
        $('valMetric8').textContent = fmtAx(m.pAxisDeg) + '/' + fmtAx(qAx) + '/' + fmtAx(m.tAxisDeg);
      } else {
        $('valMetric8').textContent = '--';
      }
      $('unitMetric8').textContent = '\u00b0';
      $('stripLeadPickerWrap').hidden = false;
    } else {
      $('metric8Label').textContent = '19 kHz Carrier SNR';
      $('valMetric8').textContent = Number.isFinite(a.carrierSnrDb) ? a.carrierSnrDb.toFixed(1) : '--';
      $('unitMetric8').textContent = 'dB';
      $('stripLeadPickerWrap').hidden = true;
    }

    $('stripSummaryBadge').textContent = a.paperSpeed + ' mm/s \u2022 ' + a.gainMmPerMv + ' mm/mV \u2022 ' + getFilterSummaryText();
  }

  function getStripGridPalette() {
    const pref = $('dspGridTheme').value;
    const usePaper = pref === 'paper' || (pref === 'auto' && state.theme === 'light');
    if (usePaper) {
      return { bg: '#fffdfd', minor: 'rgba(225, 29, 72, 0.14)', major: 'rgba(225, 29, 72, 0.34)', trace: '#0f172a', raw: 'rgba(100, 116, 139, 0.45)', text: '#475569' };
    }
    return { bg: '#0b1220', minor: 'rgba(56, 189, 248, 0.08)', major: 'rgba(56, 189, 248, 0.21)', trace: '#3ef3c2', raw: 'rgba(148, 163, 184, 0.38)', text: '#94a3b8' };
  }

  function scheduleStripRender() {
    if (state.analysis.stripRafPending) return;
    state.analysis.stripRafPending = true;
    window.requestAnimationFrame(function () {
      state.analysis.stripRafPending = false;
      renderClinicalStripCanvas();
    });
  }

  function renderClinicalStripCanvas() {
    const canvas = $('ecgCanvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    const w = Math.round(rect.width), h = Math.round(rect.height);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.save();
    ctx.scale(dpr, dpr);

    const a = state.analysis;
    const pal = getStripGridPalette();
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, w, h);

    const startSec = a.viewStartSec;
    const windowSec = a.viewWindowSec;
    const pxPerSec = w / windowSec;
    const pxPerMm = pxPerSec / a.paperSpeed;
    const pxPerMv = a.gainMmPerMv * pxPerMm;
    const centerY = h * 0.54;
    const minorStep = pxPerMm;
    const majorStep = pxPerMm * 5;

    ctx.lineWidth = 1;
    if (minorStep >= 3) {
      ctx.strokeStyle = pal.minor;
      ctx.beginPath();
      for (let x = -(startSec * pxPerSec) % minorStep; x < w; x += minorStep) {
        const xr = Math.round(x) + 0.5;
        ctx.moveTo(xr, 0); ctx.lineTo(xr, h);
      }
      for (let y = centerY % minorStep; y < h; y += minorStep) {
        const yr = Math.round(y) + 0.5;
        ctx.moveTo(0, yr); ctx.lineTo(w, yr);
      }
      ctx.stroke();
    }

    ctx.strokeStyle = pal.major;
    ctx.beginPath();
    for (let x = -(startSec * pxPerSec) % majorStep; x < w; x += majorStep) {
      const xr = Math.round(x) + 0.5;
      ctx.moveTo(xr, 0); ctx.lineTo(xr, h);
    }
    for (let y = centerY % majorStep; y < h; y += majorStep) {
      const yr = Math.round(y) + 0.5;
      ctx.moveTo(0, yr); ctx.lineTo(w, yr);
    }
    ctx.stroke();

    const calW = Math.max(10, Math.min(28, pxPerSec * 0.2));
    ctx.strokeStyle = pal.trace;
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(10, centerY); ctx.lineTo(16, centerY);
    ctx.lineTo(16, centerY - pxPerMv); ctx.lineTo(16 + calW, centerY - pxPerMv);
    ctx.lineTo(16 + calW, centerY); ctx.lineTo(22 + calW, centerY);
    ctx.stroke();

    const leadIdx = a.isSixLead ? Math.min(5, a.selectedLeadIdx) : 0;
    const leadLabel = a.isSixLead ? ['Lead I', 'Lead II', 'Lead III', 'aVR', 'aVL', 'aVF'][leadIdx] : 'Lead I (19 kHz FM)';
    ctx.fillStyle = pal.text;
    ctx.font = 'bold 12px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.fillText(leadLabel, 12, 18);

    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let s = Math.ceil(startSec); s <= startSec + windowSec; s++) {
      ctx.fillText(s + 's', (s - startSec) * pxPerSec + 3, h - 6);
    }

    const sig = a.filteredLeadsMv[leadIdx];
    const raw = a.rawLeadsMv[leadIdx];
    const fs = a.ecgFs;

    if (sig && sig.length > 1) {
      const strokeTrace = function (arr, color, lw) {
        const i0 = Math.max(0, Math.floor(startSec * fs));
        const i1 = Math.min(arr.length - 1, Math.ceil((startSec + windowSec) * fs));
        if (i1 <= i0) return;
        const samplesPerPx = (i1 - i0) / w;
        ctx.strokeStyle = color;
        ctx.lineWidth = lw;
        ctx.beginPath();

        if (samplesPerPx <= 2.5) {
          for (let i = i0; i <= i1; i++) {
            const x = ((i / fs) - startSec) * pxPerSec;
            const y = centerY - arr[i] * pxPerMv;
            if (i === i0) ctx.moveTo(x, y);
            else ctx.lineTo(x, y);
          }
        } else {
          for (let px = 0; px < w; px++) {
            const s0 = Math.max(i0, Math.floor((startSec + (px / w) * windowSec) * fs));
            const s1 = Math.min(i1, Math.floor((startSec + ((px + 1) / w) * windowSec) * fs));
            let mn = Infinity, mx = -Infinity;
            for (let k = s0; k <= s1; k++) {
              const v = arr[k];
              if (v < mn) mn = v;
              if (v > mx) mx = v;
            }
            if (mn <= mx) {
              const yTop = centerY - mx * pxPerMv;
              const yBot = centerY - mn * pxPerMv;
              if (px === 0) ctx.moveTo(px, yTop);
              else ctx.lineTo(px, yTop);
              ctx.lineTo(px, yBot);
            }
          }
        }
        ctx.stroke();
      };

      if (a.showRawOverlay && raw && raw.length) strokeTrace(raw, pal.raw, 1.1);
      strokeTrace(sig, pal.trace, 1.8);

      if (a.showMarkers && a.beats.length) {
        const drawFiducial = function (idx, color, lbl) {
          const tSec = idx / fs;
          if (tSec < startSec || tSec > startSec + windowSec || idx >= sig.length) return;
          const x = (tSec - startSec) * pxPerSec;
          const y = centerY - sig[idx] * pxPerMv;
          ctx.fillStyle = color;
          ctx.beginPath();
          ctx.arc(x, y, 3.2, 0, Math.PI * 2);
          ctx.fill();
          if (lbl) {
            ctx.font = 'bold 10px ui-monospace, monospace';
            ctx.fillText(lbl, x - 3, y - 7);
          }
        };
        for (let b = 0; b < a.beats.length; b++) {
          const bt = a.beats[b];
          drawFiducial(bt.rIdx, '#f43f5e', 'R');
          drawFiducial(bt.pIdx, '#38bdf8', '');
          drawFiducial(bt.qIdx, '#f59e0b', '');
          drawFiducial(bt.sIdx, '#f59e0b', '');
          drawFiducial(bt.tIdx, '#a855f7', '');
        }
      }
    }
    ctx.restore();
  }

  function scheduleFftRender() {
    if (state.analysis.fftRafPending) return;
    state.analysis.fftRafPending = true;
    window.requestAnimationFrame(function () {
      state.analysis.fftRafPending = false;
      renderFftCanvas();
    });
  }

  function renderFftCanvas() {
    if (state.mode !== '1l') return;
    const canvas = $('fftCanvas');
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = Math.round(rect.width), h = Math.round(rect.height);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }

    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.save();
    ctx.scale(dpr, dpr);

    const isLight = state.theme === 'light';
    ctx.fillStyle = isLight ? '#f8fafc' : '#0b1220';
    ctx.fillRect(0, 0, w, h);

    const fc = Number($('dspCarrier').value) || 19000;
    const fMin = fc - 2000, fMax = fc + 2000;

    const x0 = ((fc - 1000 - fMin) / (fMax - fMin)) * w;
    const x1 = ((fc + 1000 - fMin) / (fMax - fMin)) * w;
    ctx.fillStyle = isLight ? 'rgba(2, 132, 199, 0.08)' : 'rgba(56, 189, 248, 0.08)';
    ctx.fillRect(x0, 0, x1 - x0, h);

    ctx.strokeStyle = 'rgba(245, 158, 11, 0.55)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(w / 2, 0); ctx.lineTo(w / 2, h);
    ctx.stroke();
    ctx.setLineDash([]);

    const freqs = state.fm.fftFreqs, db = state.fm.fftDb;
    if (freqs.length) {
      let minDb = Infinity, maxDb = -Infinity;
      for (let i = 0; i < freqs.length; i++) {
        if (freqs[i] >= fMin && freqs[i] <= fMax) {
          if (db[i] < minDb) minDb = db[i];
          if (db[i] > maxDb) maxDb = db[i];
        }
      }
      if (!Number.isFinite(minDb)) { minDb = -90; maxDb = 0; }
      const span = Math.max(20, maxDb - minDb + 8);
      const topDb = maxDb + 4;

      ctx.strokeStyle = isLight ? '#0284c7' : '#38bdf8';
      ctx.lineWidth = 1.6;
      ctx.beginPath();
      let started = false;
      for (let i = 0; i < freqs.length; i++) {
        const f = freqs[i];
        if (f < fMin || f > fMax) continue;
        const x = ((f - fMin) / (fMax - fMin)) * w;
        const y = ((topDb - db[i]) / span) * (h - 24) + 6;
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }

    ctx.fillStyle = isLight ? '#475569' : '#94a3b8';
    ctx.font = '10px ui-monospace, monospace';
    for (let f = fMin; f <= fMax; f += 1000) {
      const x = ((f - fMin) / (fMax - fMin)) * w;
      ctx.fillText((f / 1000).toFixed(0) + 'k', Math.min(w - 22, Math.max(4, x - 8)), h - 6);
    }
    ctx.restore();
  }

  function updatePanSlider() {
    const a = state.analysis;
    const sig = a.filteredLeadsMv[0];
    const totalDur = sig ? sig.length / Math.max(1, a.ecgFs) : 0;
    const maxStart = Math.max(0, totalDur - a.viewWindowSec);
    const slider = $('panSlider');
    slider.max = maxStart.toFixed(2);
    a.viewStartSec = Math.min(Math.max(0, a.viewStartSec), maxStart);
    slider.value = a.viewStartSec.toFixed(2);
    $('panRangeText').textContent = a.viewStartSec.toFixed(1) + 's \u2013 ' + (a.viewStartSec + a.viewWindowSec).toFixed(1) + 's';
  }

  function makeRow(cells) {
    const tr = document.createElement('tr');
    for (let i = 0; i < cells.length; i++) {
      const td = document.createElement('td');
      td.textContent = String(cells[i]);
      tr.appendChild(td);
    }
    return tr;
  }

  function renderBeatsTable() {
    const tbody = $('beatsTbody');
    tbody.textContent = '';
    const beats = state.analysis.beats;
    if (!beats.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 7;
      td.className = 'empty-cell';
      td.textContent = 'No beats detected yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }

    const frag = document.createDocumentFragment();
    for (let i = 0; i < beats.length; i++) {
      const b = beats[i];
      const tr = makeRow([
        '#' + b.index,
        b.rTime.toFixed(3),
        (b.rAmp >= 0 ? '+' : '') + b.rAmp.toFixed(3),
        b.qAmp.toFixed(2) + ' / ' + b.sAmp.toFixed(2),
        b.rrMs ? Math.round(b.rrMs) : '\u2014',
        b.instHr ? Math.round(b.instHr) : '\u2014'
      ]);
      const tdBtn = document.createElement('td');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-sm';
      btn.textContent = 'Inspect';
      btn.dataset.inspectTime = b.rTime.toFixed(3);
      tdBtn.appendChild(btn);
      tr.appendChild(tdBtn);
      frag.appendChild(tr);
    }
    tbody.appendChild(frag);
  }

  function renderSamplesTable() {
    const tbody = $('samplesTbody');
    tbody.textContent = '';
    const a = state.analysis;
    const leadIdx = a.isSixLead ? Math.min(5, a.selectedLeadIdx) : 0;
    const sig = a.filteredLeadsMv[leadIdx];
    const raw = a.rawLeadsMv[leadIdx];
    if (!sig || !sig.length) {
      $('sampleCountLabel').textContent = '0 samples';
      return;
    }

    $('sampleCountLabel').textContent = sig.length.toLocaleString() + ' samples @ ' + Math.round(a.ecgFs) + ' Hz';
    const peaksOnly = $('chkPeaksOnly').checked;
    const startSec = Math.max(0, Number($('sampleStartInput').value) || 0);

    const waveMap = new Map();
    for (let i = 0; i < a.beats.length; i++) {
      const b = a.beats[i];
      waveMap.set(b.pIdx, 'P');
      waveMap.set(b.qIdx, 'Q');
      waveMap.set(b.rIdx, 'R');
      waveMap.set(b.sIdx, 'S');
      waveMap.set(b.tIdx, 'T');
    }

    const frag = document.createDocumentFragment();
    const detailFor = function (idx) {
      if (!a.isSixLead && a.carrierHzTrace.length > idx) return a.carrierHzTrace[idx].toFixed(1) + ' Hz';
      return ['I', 'II', 'III', 'aVR', 'aVL', 'aVF'][leadIdx];
    };

    if (peaksOnly) {
      const indices = Array.from(waveMap.keys()).sort(function (x, y) { return x - y; });
      for (let k = 0; k < indices.length; k++) {
        const idx = indices[k];
        if (idx / a.ecgFs < startSec || idx >= sig.length) continue;
        frag.appendChild(makeRow([idx, (idx / a.ecgFs).toFixed(4), (raw ? raw[idx] : 0).toFixed(4), sig[idx].toFixed(4), detailFor(idx), waveMap.get(idx)]));
      }
    } else {
      const i0 = Math.min(sig.length - 1, Math.floor(startSec * a.ecgFs));
      const i1 = Math.min(sig.length, i0 + 200);
      for (let idx = i0; idx < i1; idx++) {
        frag.appendChild(makeRow([idx, (idx / a.ecgFs).toFixed(4), (raw ? raw[idx] : 0).toFixed(4), sig[idx].toFixed(4), detailFor(idx), waveMap.get(idx) || '']));
      }
    }
    tbody.appendChild(frag);
  }

  // =========================================================================
  // REPORT EXPORT FLOWS (VECTOR PDF 1.4, VECTOR SVG & HIGH-DPI PNG)
  // =========================================================================

  function buildReportPayload() {
    const a = state.analysis;
    const scaleParts = ($('pdfScaleSelect').value || '25,10').split(',');
    const speed = Number(scaleParts[0]) || a.paperSpeed || 25;
    const gain = Number(scaleParts[1]) || a.gainMmPerMv || 10;
    const leadIdx = a.isSixLead ? Math.min(5, a.selectedLeadIdx) : 0;
    const anonymize = $('chkAnonymizeSource').checked;

    return {
      isSixLead: a.isSixLead,
      synthetic: a.synthetic,
      layout: $('pdfLayoutSelect').value,
      paperSize: $('pdfPaperSize').value || 'letter',
      paperSpeed: speed,
      gainMmPerMv: gain,
      ecgFs: a.ecgFs,
      leadsMv: a.filteredLeadsMv,
      singleLeadMv: a.filteredLeadsMv[leadIdx] || a.filteredLeadsMv[0],
      singleLeadLabel: a.isSixLead ? ('Lead ' + ['I', 'II', 'III', 'aVR', 'aVL', 'aVF'][leadIdx]) : 'Lead I (19 kHz FM)',
      beats: a.beats,
      metrics: a.metrics,
      overview: a.overview,
      frontalAxisDeg: a.frontalAxisDeg,
      focusStartSec: a.viewStartSec,
      sourceLabel: anonymize ? 'Anonymized research capture' : a.sourceLabel,
      filterSummary: getFilterSummaryText(),
      calibrationNote: a.isSixLead
        ? ('Provisional ' + (Number($('bleCalCountsInput').value) || 6553.6) + ' counts/mV')
        : ('FM ' + (Number($('dspCal').value) || 200) + ' Hz/mV (SNR ' + (Number.isFinite(a.carrierSnrDb) ? a.carrierSnrDb.toFixed(1) : '--') + ' dB)'),
      patientName: $('pdfPatientName').value,
      patientDob: $('pdfPatientDob').value,
      patientNotes: $('pdfPatientNotes').value,
      recordedIso: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
    };
  }

  function openPdfModal() {
    const a = state.analysis;
    if (!a.hasData) return;

    const layoutSel = $('pdfLayoutSelect');
    for (let i = 0; i < layoutSel.options.length; i++) {
      const opt = layoutSel.options[i];
      if (opt.value === 'standard_6l_complete' || opt.value === 'summary_6l') {
        opt.disabled = !a.isSixLead;
      }
    }
    const ch2Railed = a.isSixLead && a.transport && a.transport.totalSamplePairs > 0 &&
      (a.transport.ch2RailSamples / a.transport.totalSamplePairs) > 0.15;
    layoutSel.value = (a.isSixLead && !ch2Railed) ? 'standard_6l_complete' : 'rhythm_1l';

    let canSharePdf = false;
    if (typeof navigator.canShare === 'function' && typeof navigator.share === 'function') {
      try {
        canSharePdf = navigator.canShare({ files: [new File([new Uint8Array([37, 80, 68, 70])], 'r.pdf', { type: 'application/pdf' })] });
      } catch (_) {}
    }
    $('sharePdfBtn').hidden = !canSharePdf;
    $('pdfModal').hidden = false;
    $('downloadPdfBtn').focus();
  }

  function buildBleArtifacts() {
    const b = state.ble;
    return {
      rawCsv: P.exportRawPacketsCSV(b.packets),
      samplesCsv: P.exportSamplesCSV(b.packets),
      metadataJson: P.buildMetadata({
        packetCount: b.packetCount,
        malformedCount: b.malformedCount,
        sampleCount: b.sampleCount,
        seconds: b.seconds,
        firmware: b.firmware,
        hardwareRevision: b.hardwareRev,
        modelNumber: b.modelNumber,
        stopReason: b.stopReason,
        synthetic: b.synthetic
      })
    };
  }

  function sanitizeName(s) {
    return (s || '').trim().replace(/[<>:"/\\|?*\x00-\x1f]/g, '-') || ('Kardia-6L-' + makeTimestampSlug());
  }

  // =========================================================================
  // Interactive Strip Canvas Pointer & Pinch-to-Zoom Interactions
  // =========================================================================

  function bindStripCanvasInteractions() {
    const canvas = $('ecgCanvas');
    const hud = $('cursorHud');
    const a = state.analysis;

    const updateReadout = function (clientX) {
      const leadIdx = a.isSixLead ? Math.min(5, a.selectedLeadIdx) : 0;
      const sig = a.filteredLeadsMv[leadIdx];
      if (!sig || !sig.length) return;
      const rect = canvas.getBoundingClientRect();
      const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
      const tSec = a.viewStartSec + frac * a.viewWindowSec;
      const idx = Math.min(sig.length - 1, Math.max(0, Math.round(tSec * a.ecgFs)));
      const mv = sig[idx] || 0;
      const extra = (!a.isSixLead && a.carrierHzTrace.length > idx)
        ? (' | ' + Math.round(a.carrierHzTrace[idx]) + ' Hz')
        : (' | ' + ['I', 'II', 'III', 'aVR', 'aVL', 'aVF'][leadIdx]);
      hud.textContent = 't=' + tSec.toFixed(2) + 's | ' + (mv >= 0 ? '+' : '') + mv.toFixed(2) + ' mV' + extra;
    };

    let dragging = false, dragX0 = 0, dragSec0 = 0;
    canvas.addEventListener('pointerdown', function (e) {
      if (e.pointerType === 'mouse') {
        cancelAnimationFrame(a.panAnimId);
        dragging = true; dragX0 = e.clientX; dragSec0 = a.viewStartSec;
        canvas.setPointerCapture(e.pointerId);
      }
    });
    canvas.addEventListener('pointermove', function (e) {
      updateReadout(e.clientX);
      if (!dragging) return;
      const rect = canvas.getBoundingClientRect();
      a.viewStartSec = dragSec0 - ((e.clientX - dragX0) / Math.max(1, rect.width)) * a.viewWindowSec;
      updatePanSlider();
      scheduleStripRender();
    });
    canvas.addEventListener('pointerup', function () { dragging = false; });
    canvas.addEventListener('pointercancel', function () { dragging = false; });

    let touchMode = null, tx0 = 0, ty0 = 0, tSec0 = 0, pinchD0 = 0, pinchW0 = 0;
    canvas.addEventListener('touchstart', function (e) {
      cancelAnimationFrame(a.panAnimId);
      if (e.touches.length === 1) {
        touchMode = 'maybe-pan';
        tx0 = e.touches[0].clientX; ty0 = e.touches[0].clientY; tSec0 = a.viewStartSec;
        updateReadout(tx0);
      } else if (e.touches.length === 2) {
        touchMode = 'pinch';
        pinchD0 = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        pinchW0 = a.viewWindowSec;
      }
    }, { passive: true });

    canvas.addEventListener('touchmove', function (e) {
      if (touchMode === 'maybe-pan' && e.touches.length === 1) {
        const dx = e.touches[0].clientX - tx0, dy = e.touches[0].clientY - ty0;
        if (Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) touchMode = 'pan';
      }
      if (touchMode === 'pan' && e.touches.length === 1) {
        e.preventDefault();
        const rect = canvas.getBoundingClientRect();
        a.viewStartSec = tSec0 - ((e.touches[0].clientX - tx0) / Math.max(1, rect.width)) * a.viewWindowSec;
        updateReadout(e.touches[0].clientX);
        updatePanSlider();
        scheduleStripRender();
      } else if (touchMode === 'pinch' && e.touches.length === 2 && pinchD0 > 10) {
        e.preventDefault();
        const dist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
        const sig = a.filteredLeadsMv[0];
        const totalDur = sig ? sig.length / Math.max(1, a.ecgFs) : 6;
        a.viewWindowSec = Math.max(1.5, Math.min(Math.max(2, totalDur), pinchW0 * (pinchD0 / dist)));
        updatePanSlider();
        scheduleStripRender();
      }
    }, { passive: false });
    canvas.addEventListener('touchend', function () { touchMode = null; }, { passive: true });
  }

  // =========================================================================
  // Initialization & Event Wiring
  // =========================================================================

  function init() {
    if (window.matchMedia && window.matchMedia('(max-width: 680px)').matches) {
      $('tracesGrid').classList.add('is-compact');
      $('compactToggleBtn').setAttribute('aria-pressed', 'true');
    }

    try {
      const res = P.runSelfTests();
      $('selfTestStatus').textContent = '\u2713 Verified: ' + res.summary;
    } catch (err) {
      $('selfTestStatus').textContent = '\u2717 Self-test failed: ' + String(err);
    }

    if (typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(function () {
        resizeBleCanvases();
        scheduleStripRender();
        scheduleFftRender();
      });
      for (let i = 0; i < 6; i++) ro.observe($('traceCanvas' + i));
      ro.observe($('ecgCanvas'));
      ro.observe($('fftCanvas'));
    } else {
      window.addEventListener('resize', function () {
        resizeBleCanvases();
        scheduleStripRender();
        scheduleFftRender();
      });
    }

    // Mode & Theme
    $('tabMode6L').addEventListener('click', function () { switchHardwareMode('6l'); });
    $('tabMode1L').addEventListener('click', function () { switchHardwareMode('1l'); });
    $('themeToggleBtn').addEventListener('click', function () { applyTheme(state.theme === 'dark' ? 'light' : 'dark'); });

    // Supported Devices Guide Modal
    $('openDeviceGuideBtn').addEventListener('click', function () { openDeviceGuide(); });
    $('btnInlineOpenGuide').addEventListener('click', function () { openDeviceGuide('ac009'); });
    $('guideTab6L').addEventListener('click', function () { setDeviceGuideTab('6l'); });
    $('guideTab6L1L').addEventListener('click', function () { setDeviceGuideTab('6l1l'); });
    $('guideTabAC009').addEventListener('click', function () { setDeviceGuideTab('ac009'); });
    $('closeDeviceGuideBtn').addEventListener('click', function () { $('deviceGuideModal').hidden = true; });
    $('deviceGuideModal').addEventListener('click', function (e) { if (e.target === $('deviceGuideModal')) $('deviceGuideModal').hidden = true; });

    // Summary Overview filter & Jump buttons
    $('chkFlaggedOnly').addEventListener('change', renderSummaryOverview);
    $('findingsGrid').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-jump-sec]');
      if (!btn) return;
      const sec = Number(btn.dataset.jumpSec);
      if (Number.isFinite(sec)) smoothJumpToStripTime(sec, 3.2);
    });

    // 6L BLE Controls
    $('connectBleBtn').addEventListener('click', function () { guardUnsavedThen(beginBleConnect); });
    $('demoBleBtn').addEventListener('click', function () { guardUnsavedThen(function () { beginBleLiveSimulation(); }); });
    $('stopBleBtn').addEventListener('click', function () { stopBleSession('6L capture stopped manually.', 'user_stopped'); });
    $('uploadBleCsvBtn').addEventListener('click', function () { $('bleCsvFileInput').click(); });
    $('bleCsvFileInput').addEventListener('change', function (e) {
      const f = e.target.files && e.target.files[0];
      if (f) guardUnsavedThen(function () { handleBleCsvUpload(f); });
      e.target.value = '';
    });
    $('saveBleBtn').addEventListener('click', function () {
      if (state.ble.busy || !state.ble.packets.length) return;
      $('sessionNameInput').value = (state.ble.synthetic ? 'Kardia-6L-Demo-' : 'Kardia-6L-') + makeTimestampSlug();
      $('saveFolderBtn').hidden = typeof window.showDirectoryPicker !== 'function';
      let canShareZip = false;
      if (typeof navigator.canShare === 'function' && typeof navigator.share === 'function') {
        try { canShareZip = navigator.canShare({ files: [new File([new Uint8Array([80, 75])], 'a.zip', { type: 'application/zip' })] }); } catch (_) {}
      }
      $('shareSessionBtn').hidden = !canShareZip;
      $('saveModal').hidden = false;
      $('saveZipBtn').focus();
    });
    $('pdfQuickBleBtn').addEventListener('click', openPdfModal);
    $('bleDurationSelect').addEventListener('change', function () {
      if (!state.ble.busy) {
        state.ble.targetDurationS = Number($('bleDurationSelect').value) || 30;
        syncBleControlsUI();
      }
    });
    $('compactToggleBtn').addEventListener('click', function () {
      const next = $('compactToggleBtn').getAttribute('aria-pressed') !== 'true';
      $('tracesGrid').classList.toggle('is-compact', next);
      $('compactToggleBtn').setAttribute('aria-pressed', String(next));
      resizeBleCanvases();
    });

    document.querySelectorAll('.trace-card').forEach(function (card) {
      const toggle = function () {
        const exp = card.classList.toggle('is-focused');
        card.setAttribute('aria-expanded', String(exp));
        resizeBleCanvases();
      };
      card.addEventListener('click', toggle);
      card.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); }
      });
    });

    // AC-009 19 kHz Ultrasonic Controls
    $('btnFmRecord').addEventListener('click', function () {
      if (state.fm.isRecording) stopFmRecordingAndDecode();
      else guardUnsavedThen(startFmRecording);
    });
    $('btnStopFmRecord').addEventListener('click', stopFmRecordingAndDecode);
    $('btnFmUpload').addEventListener('click', function () { $('audioFileInput').click(); });
    $('audioFileInput').addEventListener('change', function (e) {
      const f = e.target.files && e.target.files[0];
      if (f) guardUnsavedThen(function () { handleAudioFileUpload(f); });
      e.target.value = '';
    });
    $('btnSaveWav').addEventListener('click', function () {
      if (!state.fm.rawChannels.length) return;
      const wavBytes = DSP.encodeWav16Bytes(state.fm.rawChannels, state.fm.audioFs);
      triggerDownload(new Blob([wavBytes], { type: 'audio/wav' }), 'Kardia-AC009-' + makeTimestampSlug() + '.wav');
      state.fm.hasUnsaved = false;
    });
    $('btnPreviewAudio').addEventListener('click', toggleAudioPreview);
    $('pdfQuickFmBtn').addEventListener('click', openPdfModal);
    $('demoFmBtn').addEventListener('click', function () {
      guardUnsavedThen(function () {
        const demo = DSP.generateSyntheticFmAudio({ bpm: 72, duration: 15, rhythm: 'nsr' });
        state.fm.rawChannels = [demo.audio];
        state.fm.audioFs = demo.fs;
        state.fm.sourceName = demo.label;
        state.fm.synthetic = true;
        state.fm.hasUnsaved = false;
        runFmDspPipeline();
      });
    });
    $('btnDiagDismiss').addEventListener('click', function () { $('micDiagCard').hidden = true; });
    $('btnGuideDismiss').addEventListener('click', function () { $('signalGuideCard').hidden = true; });

    // Global Drag-and-Drop (auto-routes .csv -> 6L parser, audio -> AC-009 decoder!)
    let dragDepth = 0;
    window.addEventListener('dragenter', function (e) {
      if (e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')) {
        dragDepth++;
        $('dropOverlay').hidden = false;
      }
    });
    window.addEventListener('dragleave', function () {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) $('dropOverlay').hidden = true;
    });
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('drop', function (e) {
      e.preventDefault();
      dragDepth = 0;
      $('dropOverlay').hidden = true;
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (!f) return;
      if (/\.csv$/i.test(f.name)) {
        guardUnsavedThen(function () { handleBleCsvUpload(f); });
      } else {
        guardUnsavedThen(function () { handleAudioFileUpload(f); });
      }
    });

    // Shared Strip Controls
    document.querySelectorAll('[data-lead]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        setInspectedLeadIndex(Number(btn.dataset.lead) || 0);
        renderSamplesTable();
        scheduleStripRender();
      });
    });
    document.querySelectorAll('[data-speed]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('[data-speed]').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        state.analysis.paperSpeed = Number(btn.dataset.speed) || 25;
        updateSharedTelemetryUI();
        scheduleStripRender();
      });
    });
    document.querySelectorAll('[data-gain]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        document.querySelectorAll('[data-gain]').forEach(function (b) { b.classList.remove('active'); });
        btn.classList.add('active');
        state.analysis.gainMmPerMv = Number(btn.dataset.gain) || 10;
        updateSharedTelemetryUI();
        scheduleStripRender();
      });
    });
    $('chkMarkers').addEventListener('change', function (e) { state.analysis.showMarkers = e.target.checked; scheduleStripRender(); });
    $('chkShowRaw').addEventListener('change', function (e) { state.analysis.showRawOverlay = e.target.checked; scheduleStripRender(); });
    $('chkInvert').addEventListener('change', rerunCurrentAnalysis);
    $('dspGridTheme').addEventListener('change', scheduleStripRender);
    $('btnRerunDsp').addEventListener('click', rerunCurrentAnalysis);

    $('panSlider').addEventListener('input', function (e) {
      state.analysis.viewStartSec = Number(e.target.value) || 0;
      updatePanSlider();
      scheduleStripRender();
    });
    $('btnZoomIn').addEventListener('click', function () {
      state.analysis.viewWindowSec = Math.max(1.5, state.analysis.viewWindowSec * 0.7);
      updatePanSlider();
      scheduleStripRender();
    });
    $('btnZoomOut').addEventListener('click', function () {
      const sig = state.analysis.filteredLeadsMv[0];
      const dur = sig ? sig.length / Math.max(1, state.analysis.ecgFs) : 6;
      state.analysis.viewWindowSec = Math.min(Math.max(2, dur), state.analysis.viewWindowSec * 1.4);
      updatePanSlider();
      scheduleStripRender();
    });
    $('btnZoomReset').addEventListener('click', function () {
      const sig = state.analysis.filteredLeadsMv[0];
      const dur = sig ? sig.length / Math.max(1, state.analysis.ecgFs) : 6;
      smoothJumpToStripTime(Math.min(3.0, dur * 0.5), Math.min(6.0, Math.max(2, dur)));
    });

    // Tables & Analysis Exports
    $('tabBeats').addEventListener('click', function () {
      $('tabBeats').classList.add('active');
      $('tabSamples').classList.remove('active');
      $('paneBeats').hidden = false;
      $('paneSamples').hidden = true;
    });
    $('tabSamples').addEventListener('click', function () {
      $('tabSamples').classList.add('active');
      $('tabBeats').classList.remove('active');
      $('paneSamples').hidden = false;
      $('paneBeats').hidden = true;
      renderSamplesTable();
    });
    $('beatsTbody').addEventListener('click', function (e) {
      const btn = e.target.closest('button[data-inspect-time]');
      if (!btn) return;
      const tSec = Number(btn.dataset.inspectTime);
      if (Number.isFinite(tSec)) smoothJumpToStripTime(tSec, 3.0);
    });
    $('sampleStartInput').addEventListener('input', renderSamplesTable);
    $('chkPeaksOnly').addEventListener('change', renderSamplesTable);

    $('btnExportAnalysisCSV').addEventListener('click', function () {
      const a = state.analysis;
      if (!a.hasData) return;
      const lines = a.isSixLead
        ? ['sample_index,time_sec,I_mv,II_mv,III_mv,aVR_mv,aVL_mv,aVF_mv']
        : ['sample_index,time_sec,carrier_hz,raw_fm_mv,filtered_mv'];
      const n = a.filteredLeadsMv[0].length;
      for (let i = 0; i < n; i++) {
        if (a.isSixLead) {
          lines.push(i + ',' + (i / a.ecgFs).toFixed(5) + ',' + a.filteredLeadsMv[0][i].toFixed(4) + ',' + a.filteredLeadsMv[1][i].toFixed(4) + ',' + a.filteredLeadsMv[2][i].toFixed(4) + ',' + a.filteredLeadsMv[3][i].toFixed(4) + ',' + a.filteredLeadsMv[4][i].toFixed(4) + ',' + a.filteredLeadsMv[5][i].toFixed(4));
        } else {
          lines.push(i + ',' + (i / a.ecgFs).toFixed(5) + ',' + (a.carrierHzTrace[i] || 19000).toFixed(2) + ',' + (a.rawLeadsMv[0][i] || 0).toFixed(5) + ',' + a.filteredLeadsMv[0][i].toFixed(5));
        }
      }
      triggerDownload(new Blob([lines.join('\n') + '\n'], { type: 'text/csv;charset=utf-8' }), 'Kardia-Analysis-' + makeTimestampSlug() + '.csv');
    });

    $('btnExportAnalysisJSON').addEventListener('click', function () {
      const a = state.analysis;
      if (!a.hasData) return;
      const payload = {
        source: a.sourceLabel,
        isSixLead: a.isSixLead,
        synthetic: a.synthetic,
        ecgSampleRateHz: a.ecgFs,
        overview: a.overview,
        metrics: a.metrics,
        beats: a.beats
      };
      triggerDownload(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), 'Kardia-Analysis-' + makeTimestampSlug() + '.json');
    });

    // PDF / SVG / PNG Report Modal
    $('openPdfModalBtn').addEventListener('click', function () {
      if (!state.analysis.hasData) { $('synthModal').hidden = false; return; }
      openPdfModal();
    });
    $('btnExportPDF').addEventListener('click', openPdfModal);
    $('btnExportPNG').addEventListener('click', function () {
      if (!state.analysis.hasData) return;
      const payload = buildReportPayload();
      PDF.renderHighDpiPngCanvas(payload).toBlob(function (b) {
        if (b) triggerDownload(b, (payload.isSixLead ? 'Kardia-6L-' : 'Kardia-AC009-') + makeTimestampSlug() + '.png');
      }, 'image/png');
    });
    $('downloadPdfBtn').addEventListener('click', function () {
      if (!state.analysis.hasData) return;
      const payload = buildReportPayload();
      const pdfBytes = PDF.generateVectorPdfBytes(payload);
      triggerDownload(new Blob([pdfBytes], { type: 'application/pdf' }), (payload.isSixLead ? 'Kardia-6L-Report-' : 'Kardia-AC009-Report-') + makeTimestampSlug() + '.pdf');
      logEvent('Exported vector PDF 1.4 report (' + (pdfBytes.byteLength / 1024).toFixed(1) + ' KB).');
      $('pdfModal').hidden = true;
    });
    $('sharePdfBtn').addEventListener('click', async function () {
      if (!state.analysis.hasData) return;
      const payload = buildReportPayload();
      const pdfBytes = PDF.generateVectorPdfBytes(payload);
      const fn = (payload.isSixLead ? 'Kardia-6L-Report-' : 'Kardia-AC009-Report-') + makeTimestampSlug() + '.pdf';
      try {
        await navigator.share({ title: fn, files: [new File([pdfBytes], fn, { type: 'application/pdf' })] });
        $('pdfModal').hidden = true;
      } catch (_) {}
    });
    $('downloadSvgFromModalBtn').addEventListener('click', function () {
      if (!state.analysis.hasData) return;
      const payload = buildReportPayload();
      const svgStr = PDF.generateVectorSvgString(payload);
      triggerDownload(new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' }), (payload.isSixLead ? 'Kardia-6L-Report-' : 'Kardia-AC009-Report-') + makeTimestampSlug() + '.svg');
      $('pdfModal').hidden = true;
    });
    $('downloadPngFromModalBtn').addEventListener('click', function () {
      if (!state.analysis.hasData) return;
      const payload = buildReportPayload();
      PDF.renderHighDpiPngCanvas(payload).toBlob(function (b) {
        if (b) triggerDownload(b, (payload.isSixLead ? 'Kardia-6L-Chart-' : 'Kardia-AC009-Chart-') + makeTimestampSlug() + '.png');
      }, 'image/png');
      $('pdfModal').hidden = true;
    });
    $('closePdfModalBtn').addEventListener('click', function () { $('pdfModal').hidden = true; });
    $('pdfModal').addEventListener('click', function (e) { if (e.target === $('pdfModal')) $('pdfModal').hidden = true; });

    // Synthesizer Modal
    $('openSynthModalBtn').addEventListener('click', function () { $('synthModal').hidden = false; $('runSynthCurrentModeBtn').focus(); });
    $('closeSynthModalBtn').addEventListener('click', function () { $('synthModal').hidden = true; });
    $('synthModal').addEventListener('click', function (e) { if (e.target === $('synthModal')) $('synthModal').hidden = true; });

    $('runSynthCurrentModeBtn').addEventListener('click', function () {
      $('synthModal').hidden = true;
      const cfg = readSynthConfig();
      guardUnsavedThen(function () {
        if (state.mode === '6l') {
          generateInstantSixLeadSession(cfg);
        } else {
          const gen = DSP.generateSyntheticFmAudio(cfg);
          state.fm.rawChannels = [gen.audio];
          state.fm.audioFs = gen.fs;
          state.fm.sourceName = gen.label;
          state.fm.synthetic = true;
          state.fm.hasUnsaved = false;
          runFmDspPipeline();
        }
      });
    });

    $('saveSynthWavBtn').addEventListener('click', function () {
      const gen = DSP.generateSyntheticFmAudio(readSynthConfig());
      triggerDownload(new Blob([DSP.encodeWav16Bytes([gen.audio], gen.fs)], { type: 'audio/wav' }), 'Kardia-19kHz-Test-' + makeTimestampSlug() + '.wav');
    });

    // 6L Raw Save Modal
    $('closeSaveModalBtn').addEventListener('click', function () { $('saveModal').hidden = true; });
    $('saveModal').addEventListener('click', function (e) { if (e.target === $('saveModal')) $('saveModal').hidden = true; });
    $('saveZipBtn').addEventListener('click', function () {
      const name = sanitizeName($('sessionNameInput').value);
      const files = buildBleArtifacts();
      const zip = P.buildZipArchive([
        { name: name + '/raw-packets.csv', content: files.rawCsv },
        { name: name + '/samples.csv', content: files.samplesCsv },
        { name: name + '/metadata.json', content: files.metadataJson }
      ]);
      triggerDownload(new Blob([zip], { type: 'application/zip' }), name + '.zip');
      state.ble.hasUnsaved = false;
      $('saveModal').hidden = true;
    });
    $('shareSessionBtn').addEventListener('click', async function () {
      const name = sanitizeName($('sessionNameInput').value);
      const files = buildBleArtifacts();
      const zip = P.buildZipArchive([
        { name: name + '/raw-packets.csv', content: files.rawCsv },
        { name: name + '/samples.csv', content: files.samplesCsv },
        { name: name + '/metadata.json', content: files.metadataJson }
      ]);
      try {
        await navigator.share({ title: name, files: [new File([zip], name + '.zip', { type: 'application/zip' })] });
        state.ble.hasUnsaved = false;
        $('saveModal').hidden = true;
      } catch (_) {}
    });
    $('saveFolderBtn').addEventListener('click', async function () {
      const name = sanitizeName($('sessionNameInput').value);
      try {
        const parent = await window.showDirectoryPicker({ mode: 'readwrite' });
        let exists = false;
        try { await parent.getDirectoryHandle(name, { create: false }); exists = true; } catch (_) {}
        if (exists) { alert('A folder with that name already exists. Choose a new session name.'); return; }
        const dir = await parent.getDirectoryHandle(name, { create: true });
        const files = buildBleArtifacts();
        const writeOne = async function (fn, content) {
          const fh = await dir.getFileHandle(fn, { create: true });
          const w = await fh.createWritable();
          await w.write(content);
          await w.close();
        };
        await writeOne('raw-packets.csv', files.rawCsv);
        await writeOne('samples.csv', files.samplesCsv);
        await writeOne('metadata.json', files.metadataJson);
        state.ble.hasUnsaved = false;
        $('saveModal').hidden = true;
      } catch (_) {}
    });
    $('dlSamplesBtn').addEventListener('click', function () {
      const name = sanitizeName($('sessionNameInput').value);
      triggerDownload(new Blob([P.exportSamplesCSV(state.ble.packets)], { type: 'text/csv;charset=utf-8' }), name + '-samples.csv');
    });
    $('dlRawBtn').addEventListener('click', function () {
      const name = sanitizeName($('sessionNameInput').value);
      triggerDownload(new Blob([P.exportRawPacketsCSV(state.ble.packets)], { type: 'text/csv;charset=utf-8' }), name + '-raw-packets.csv');
    });
    $('dlMetaBtn').addEventListener('click', function () {
      const name = sanitizeName($('sessionNameInput').value);
      triggerDownload(new Blob([buildBleArtifacts().metadataJson], { type: 'application/json;charset=utf-8' }), name + '-metadata.json');
    });

    // Discard Confirmation Modal
    $('cancelDiscardBtn').addEventListener('click', function () {
      state.pendingDiscardAction = null;
      $('discardModal').hidden = true;
    });
    $('confirmDiscardBtn').addEventListener('click', function () {
      const fn = state.pendingDiscardAction;
      state.pendingDiscardAction = null;
      $('discardModal').hidden = true;
      state.ble.hasUnsaved = false;
      state.fm.hasUnsaved = false;
      if (typeof fn === 'function') fn();
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        $('deviceGuideModal').hidden = true;
        $('pdfModal').hidden = true;
        $('synthModal').hidden = true;
        $('saveModal').hidden = true;
        $('discardModal').hidden = true;
      }
    });

    window.addEventListener('beforeunload', function (ev) {
      if (hasAnyUnsavedCapture()) {
        ev.preventDefault();
        ev.returnValue = '';
      }
    });

    bindStripCanvasInteractions();
    applyTheme('dark');
    detectEnvironmentBanner();
    resizeBleCanvases();
    syncBleControlsUI();
    updateSharedTelemetryUI();
    scheduleStripRender();
  }

  function readSynthConfig() {
    return {
      bpm: Number($('synthBpm').value) || 72,
      duration: Number($('synthDuration').value) || 30,
      rhythm: $('synthRhythm').value || 'nsr',
      mains: $('synthMains').value || '60',
      wander: $('synthWander').value || 'resp',
      noise: $('synthNoise').value || 'clean_drop',
      carrierHz: Number($('dspCarrier').value) || 19000,
      calHzPerMv: Number($('dspCal').value) || 200
    };
  }

  function rerunCurrentAnalysis() {
    if (state.mode === '1l' && state.fm.rawChannels.length) {
      runFmDspPipeline();
    } else if (state.ble.packets.length) {
      analyzeSixLeadSession(false);
    } else {
      scheduleStripRender();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();

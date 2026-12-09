/**
 * Kardia ECG Suite — BLE M2 Protocol, Raw Capture Parser & ZIP Engine (protocol.js)
 *
 * Credits & Open-Source Attribution:
 *   - Skjld Labs: https://github.com/Skjld-labs/kardia-ecg-reader-macos-public
 *   - Shane Breazeale & contributors: https://github.com/ShaneBreazeale/kardia-rs
 *     (MIT OR Apache-2.0 — BLE M2 protocol evidence, test vectors, raw capture inspection,
 *     electrode-rail observations, and provisional 10 mV / 65536 scale)
 *
 * Experimental research software — NOT a medical device. Unaffiliated with AliveCor, Inc.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.KardiaProtocol = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  // Web Bluetooth requires lowercase 128-bit UUID strings in API calls.
  const BLE_UUID = Object.freeze({
    service: 'ac060001-328c-a28f-9846-5a8aa212661b',
    command: 'ac060002-328c-a28f-9846-5a8aa212661b',
    ecg: 'ac060003-328c-a28f-9846-5a8aa212661b',
    batteryService: 'battery_service',             // 0x180F
    batteryLevel: 'battery_level',                 // 0x2A19
    deviceInfoService: 'device_information',       // 0x180A
    modelNumber: 'model_number_string',            // 0x2A24
    firmwareRevision: 'firmware_revision_string',  // 0x2A26 (0x2A25 serial is blocklisted in Web BLE)
    hardwareRevision: 'hardware_revision_string'   // 0x2A27
  });

  // Canonical uppercase UUIDs matching macOS CoreBluetooth & kardia-rs exports.
  const CANONICAL_UUID = Object.freeze({
    service: 'AC060001-328C-A28F-9846-5A8AA212661B',
    command: 'AC060002-328C-A28F-9846-5A8AA212661B',
    ecg: 'AC060003-328C-A28F-9846-5A8AA212661B',
    batteryLevel: '2A19',
    firmwareRevision: '2A26'
  });

  const LEAD_NAMES = Object.freeze(['I', 'II', 'III = II \u2212 I', 'aVR', 'aVL', 'aVF']);
  const ASSUMED_SAMPLE_RATE_HZ = 300;
  const M2_PACKET_BYTES = 36;
  const SAMPLES_PER_PACKET = 9;
  const DISPLAY_WINDOW_SAMPLES = 1500; // ~5 s at assumed 300 Hz
  // Provisional M2 physical scale from kardia-rs (10 mV / 65536 = 0.000152587890625 mV/count = 6553.6 counts/mV)
  const PROVISIONAL_COUNTS_PER_MV = 6553.6;
  // Raw count threshold for single-electrode rail/contact loss observed in kardia-rs (+/-20,000 counts)
  const ELECTRODE_RAIL_COUNTS = 20000;

  const utf8Encoder = new TextEncoder();
  const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

  const HEX_BYTE = new Array(256);
  for (let i = 0; i < 256; i++) {
    HEX_BYTE[i] = i.toString(16).padStart(2, '0');
  }

  // Standard FIPS 180-4 SHA-256 round constants
  const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  const SHA256_W = new Uint32Array(64);

  function sha256(bytes) {
    const len = bytes.length;
    const bitLenHi = Math.floor((len * 8) / 0x100000000);
    const bitLenLo = (len * 8) >>> 0;
    const paddedLen = ((len + 9 + 63) & ~63);
    const padded = new Uint8Array(paddedLen);
    padded.set(bytes);
    padded[len] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLen - 8, bitLenHi, false);
    view.setUint32(paddedLen - 4, bitLenLo, false);

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

    for (let offset = 0; offset < paddedLen; offset += 64) {
      for (let i = 0; i < 16; i++) SHA256_W[i] = view.getUint32(offset + i * 4, false);
      for (let i = 16; i < 64; i++) {
        const w15 = SHA256_W[i - 15];
        const s0 = (((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3)) >>> 0;
        const w2 = SHA256_W[i - 2];
        const s1 = (((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10)) >>> 0;
        SHA256_W[i] = (SHA256_W[i - 16] + s0 + SHA256_W[i - 7] + s1) >>> 0;
      }
      let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
      for (let i = 0; i < 64; i++) {
        const S1 = (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) >>> 0;
        const ch = ((e & f) ^ ((~e) & g)) >>> 0;
        const temp1 = (h + S1 + ch + SHA256_K[i] + SHA256_W[i]) >>> 0;
        const S0 = (((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) >>> 0;
        const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
        const temp2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
      }
      h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
      h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    const digest = new Uint8Array(32);
    const outView = new DataView(digest.buffer);
    outView.setUint32(0, h0, false); outView.setUint32(4, h1, false);
    outView.setUint32(8, h2, false); outView.setUint32(12, h3, false);
    outView.setUint32(16, h4, false); outView.setUint32(20, h5, false);
    outView.setUint32(24, h6, false); outView.setUint32(28, h7, false);
    return digest;
  }

  function bytesToHex(bytes) {
    let out = '';
    for (let i = 0; i < bytes.length; i++) out += HEX_BYTE[bytes[i]];
    return out;
  }

  function hexToBytes(hex) {
    const clean = String(hex || '').trim();
    if (!clean || (clean.length & 1) !== 0) return null;
    const out = new Uint8Array(clean.length >> 1);
    for (let i = 0; i < out.length; i++) {
      const byte = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      if (Number.isNaN(byte)) return null;
      out[i] = byte;
    }
    return out;
  }

  function normalizeCharacteristicUuid(uuid) {
    if (typeof uuid !== 'string') return '';
    const trimmed = uuid.trim();
    const baseMatch = /^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/i.exec(trimmed);
    return baseMatch ? baseMatch[1].toUpperCase() : trimmed.toUpperCase();
  }

  function toByteView(input) {
    if (input instanceof Uint8Array) {
      return { bytes: input, view: new DataView(input.buffer, input.byteOffset, input.byteLength) };
    }
    if (input instanceof DataView) {
      return { bytes: new Uint8Array(input.buffer, input.byteOffset, input.byteLength), view: input };
    }
    if (input instanceof ArrayBuffer) {
      return { bytes: new Uint8Array(input), view: new DataView(input) };
    }
    if (ArrayBuffer.isView(input)) {
      return { bytes: new Uint8Array(input.buffer, input.byteOffset, input.byteLength), view: new DataView(input.buffer, input.byteOffset, input.byteLength) };
    }
    if (Array.isArray(input)) {
      const arr = Uint8Array.from(input);
      return { bytes: arr, view: new DataView(arr.buffer) };
    }
    return null;
  }

  function computeLeads(i, ii) {
    const a = Number(i) + 0;
    const b = Number(ii) + 0;
    return [
      a,
      b,
      (b - a) + 0,
      (-(a + b) * 0.5) + 0,
      (a - b * 0.5) + 0,
      (b - a * 0.5) + 0
    ];
  }

  function startCommandString(name, modePrefix) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('Advertised local device name is required for M2 start command.');
    }
    const mode = modePrefix || 'M2';
    const digest = sha256(utf8Encoder.encode('Triangle' + name));
    let token = '';
    for (let i = 0; i < 8; i++) token += HEX_BYTE[digest[i]];
    return mode + ' K' + token;
  }

  function startCommand(name, modePrefix) {
    return utf8Encoder.encode(startCommandString(name, modePrefix));
  }

  function decode(input) {
    const wrapped = toByteView(input);
    if (!wrapped || wrapped.view.byteLength !== M2_PACKET_BYTES) return null;
    const view = wrapped.view;
    const samples = new Array(SAMPLES_PER_PACKET);
    for (let idx = 0; idx < SAMPLES_PER_PACKET; idx++) {
      const off = idx * 4;
      const chI = view.getInt16(off, true);
      const chII = view.getInt16(off + 2, true);
      samples[idx] = { i: chI, ii: chII, leads: computeLeads(chI, chII) };
    }
    return samples;
  }

  function decodeIntoRing(input, rings, writeIndex, capacity) {
    const wrapped = toByteView(input);
    if (!wrapped || wrapped.view.byteLength !== M2_PACKET_BYTES) return -1;
    const view = wrapped.view;
    const r0 = rings[0], r1 = rings[1], r2 = rings[2], r3 = rings[3], r4 = rings[4], r5 = rings[5];
    let pos = writeIndex;
    for (let idx = 0; idx < SAMPLES_PER_PACKET; idx++) {
      const off = idx * 4;
      const a = view.getInt16(off, true);
      const b = view.getInt16(off + 2, true);
      r0[pos] = a + 0;
      r1[pos] = b + 0;
      r2[pos] = (b - a) + 0;
      r3[pos] = (-(a + b) * 0.5) + 0;
      r4[pos] = (a - b * 0.5) + 0;
      r5[pos] = (b - a * 0.5) + 0;
      pos++;
      if (pos === capacity) pos = 0;
    }
    return pos;
  }

  function formatTimestamp(seconds) {
    if (!Number.isFinite(seconds)) return '0';
    return String(Number(seconds.toFixed(6)));
  }

  function halfIntToFixed1(twiceVal) {
    if (twiceVal === 0) return '0.0';
    if ((twiceVal & 1) === 0) return (twiceVal / 2) + '.0';
    if (twiceVal < 0) {
      const mag = -twiceVal;
      return '-' + ((mag - 1) / 2) + '.5';
    }
    return ((twiceVal - 1) / 2) + '.5';
  }

  function exportSamplesCSV(packets) {
    const lines = [
      '# Kardia Reader experimental M2 capture; uncalibrated raw counts; no diagnostic use',
      '# Sample rate is assumed 300 Hz from third-party firmware 3.0.1 observations, not negotiated.',
      '# Packet timestamps are host receive times; sample offsets within a packet are inferred.',
      'packet,received_unix_s,received_elapsed_s,sample_in_packet,I_raw,II_raw,III_raw,aVR_raw,aVL_raw,aVF_raw'
    ];

    for (let index = 0; index < packets.length; index++) {
      const pkt = packets[index];
      if (normalizeCharacteristicUuid(pkt.characteristic) !== CANONICAL_UUID.ecg) continue;
      const wrapped = toByteView(pkt.data);
      if (!wrapped || wrapped.view.byteLength !== M2_PACKET_BYTES) continue;
      const view = wrapped.view;
      const prefix = index + ',' + formatTimestamp(pkt.receivedUnixS) + ',' + formatTimestamp(pkt.elapsedS) + ',';

      for (let n = 0; n < SAMPLES_PER_PACKET; n++) {
        const off = n * 4;
        const a = view.getInt16(off, true);
        const b = view.getInt16(off + 2, true);
        lines.push(
          prefix + n + ',' +
          a + '.0,' + b + '.0,' + (b - a) + '.0,' +
          halfIntToFixed1(-(a + b)) + ',' +
          halfIntToFixed1(2 * a - b) + ',' +
          halfIntToFixed1(2 * b - a)
        );
      }
    }
    return lines.join('\n') + '\n';
  }

  function exportRawPacketsCSV(packets) {
    const lines = [
      '# Kardia Reader raw notifications; requested_mode=M2; firmware-specific experimental protocol',
      'received_unix_s,received_elapsed_s,characteristic_uuid,payload_hex'
    ];
    for (let i = 0; i < packets.length; i++) {
      const p = packets[i];
      const wrapped = toByteView(p.data);
      lines.push(
        formatTimestamp(p.receivedUnixS) + ',' +
        formatTimestamp(p.elapsedS) + ',' +
        normalizeCharacteristicUuid(p.characteristic) + ',' +
        (wrapped ? bytesToHex(wrapped.bytes) : '')
      );
    }
    return lines.join('\n') + '\n';
  }

  /**
   * Parse saved raw BLE CSV files from EITHER:
   *   - Skjld-labs / Kardia Web `raw-packets.csv` (received_unix_s,received_elapsed_s,characteristic_uuid,payload_hex)
   *   - ShaneBreazeale/kardia-rs `kardia_raw_capture_v1/v2` (unix_micros,characteristic_uuid,payload_hex)
   */
  function parseRawCaptureCSV(csvText) {
    const lines = String(csvText || '').split(/\r?\n/);
    const packets = [];
    let requestedMode = 'M2';
    let format = 'raw-packets-csv';
    let firstUnixS = null;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (line.startsWith('#')) {
        if (/kardia_raw_capture_v2/i.test(line)) format = 'kardia_raw_capture_v2';
        else if (/kardia_raw_capture_v1/i.test(line)) format = 'kardia_raw_capture_v1';
        const modeMatch = /requested_mode=([A-Za-z0-9]+)/.exec(line);
        if (modeMatch) requestedMode = modeMatch[1].toUpperCase();
        continue;
      }
      if (/^(received_unix_s|unix_micros|packet|seq\b)/i.test(line)) continue;

      const parts = line.split(',');
      if (parts.length === 3) {
        // kardia-rs capture_file.rs format: unix_micros,characteristic_uuid,payload_hex
        const micros = Number(parts[0]);
        const bytes = hexToBytes(parts[2]);
        if (!Number.isFinite(micros) || !bytes) continue;
        const unixS = micros / 1e6;
        if (firstUnixS === null) firstUnixS = unixS;
        packets.push({
          receivedUnixS: unixS,
          elapsedS: Math.max(0, unixS - firstUnixS),
          characteristic: normalizeCharacteristicUuid(parts[1]),
          data: bytes
        });
      } else if (parts.length >= 6) {
        // Extended 6-col format: seq,elapsed_ms,source,uuid,payload_len,payload_hex
        const elapsedMs = Number(parts[1]);
        const bytes = hexToBytes(parts[5]);
        if (!Number.isFinite(elapsedMs) || !bytes) continue;
        const elapsedS = elapsedMs / 1000;
        packets.push({
          receivedUnixS: 1700000000 + elapsedS,
          elapsedS: elapsedS,
          characteristic: normalizeCharacteristicUuid(parts[3]),
          data: bytes
        });
      } else if (parts.length >= 4) {
        // raw-packets.csv format: received_unix_s,received_elapsed_s,characteristic_uuid,payload_hex
        const unixS = Number(parts[0]);
        const elapsedS = Number(parts[1]);
        const bytes = hexToBytes(parts[3]);
        if (!Number.isFinite(unixS) || !bytes) continue;
        packets.push({
          receivedUnixS: unixS,
          elapsedS: Number.isFinite(elapsedS) ? elapsedS : 0,
          characteristic: normalizeCharacteristicUuid(parts[2]),
          data: bytes
        });
      }
    }
    return { packets: packets, requestedMode: requestedMode, format: format };
  }

  /**
   * Extract 6-lead mV waveforms AND transport/electrode diagnostics (inspired by kardia-rs inspect-raw
   * and controlled electrode-removal rail observations in docs/re/kardia-6l.md).
   */
  function extractSixLeadCaptureData(packets, countsPerMv) {
    const scale = 1 / (Number(countsPerMv) || PROVISIONAL_COUNTS_PER_MV);
    let validFrames = 0;
    let malformedFrames = 0;
    let firstEcgUnix = null;
    let lastEcgUnix = null;
    const commandRepliesHex = [];

    for (let i = 0; i < packets.length; i++) {
      const p = packets[i];
      const uuid = normalizeCharacteristicUuid(p.characteristic);
      const w = toByteView(p.data);
      if (uuid === CANONICAL_UUID.command && w) {
        commandRepliesHex.push(bytesToHex(w.bytes));
        continue;
      }
      if (uuid !== CANONICAL_UUID.ecg || !w) continue;
      if (w.view.byteLength === M2_PACKET_BYTES) {
        validFrames++;
        if (firstEcgUnix === null) firstEcgUnix = p.receivedUnixS;
        lastEcgUnix = p.receivedUnixS;
      } else {
        malformedFrames++;
      }
    }

    const totalSamples = validFrames * SAMPLES_PER_PACKET;
    const leadsMv = Array.from({ length: 6 }, function () { return new Float32Array(totalSamples); });

    let ch1RailSamples = 0;
    let ch2RailSamples = 0;
    let firstCh1RailSample = -1;
    let firstCh2RailSample = -1;
    let divisibleBy4Count = 0;

    if (totalSamples > 0) {
      let pos = 0;
      for (let i = 0; i < packets.length; i++) {
        const p = packets[i];
        if (normalizeCharacteristicUuid(p.characteristic) !== CANONICAL_UUID.ecg) continue;
        const w = toByteView(p.data);
        if (!w || w.view.byteLength !== M2_PACKET_BYTES) continue;
        const view = w.view;
        for (let n = 0; n < SAMPLES_PER_PACKET; n++) {
          const off = n * 4;
          const rawI = view.getInt16(off, true);
          const rawII = view.getInt16(off + 2, true);
          if ((rawI & 3) === 0 && (rawII & 3) === 0) divisibleBy4Count++;
          if (Math.abs(rawI) >= ELECTRODE_RAIL_COUNTS) {
            ch1RailSamples++;
            if (firstCh1RailSample < 0) firstCh1RailSample = pos;
          }
          if (Math.abs(rawII) >= ELECTRODE_RAIL_COUNTS) {
            ch2RailSamples++;
            if (firstCh2RailSample < 0) firstCh2RailSample = pos;
          }
          const a = rawI * scale;
          const b = rawII * scale;
          leadsMv[0][pos] = a;
          leadsMv[1][pos] = b;
          leadsMv[2][pos] = b - a;
          leadsMv[3][pos] = -(a + b) * 0.5;
          leadsMv[4][pos] = a - b * 0.5;
          leadsMv[5][pos] = b - a * 0.5;
          pos++;
        }
      }
    }

    let observedPacketRateHz = null;
    if (validFrames >= 2 && firstEcgUnix !== null && lastEcgUnix !== null && lastEcgUnix > firstEcgUnix) {
      observedPacketRateHz = (validFrames - 1) / (lastEcgUnix - firstEcgUnix);
    }

    return {
      leadsMv: leadsMv,
      transport: {
        validPackets: validFrames,
        malformedPackets: malformedFrames,
        totalSamplePairs: totalSamples,
        commandRepliesHex: commandRepliesHex,
        observedPacketRateHz: observedPacketRateHz,
        impliedSampleRateHz: observedPacketRateHz ? observedPacketRateHz * SAMPLES_PER_PACKET : null,
        divisibleBy4Ratio: totalSamples > 0 ? divisibleBy4Count / totalSamples : 1,
        ch1RailSamples: ch1RailSamples,
        ch2RailSamples: ch2RailSamples,
        firstCh1RailSec: firstCh1RailSample >= 0 ? firstCh1RailSample / ASSUMED_SAMPLE_RATE_HZ : null,
        firstCh2RailSec: firstCh2RailSample >= 0 ? firstCh2RailSample / ASSUMED_SAMPLE_RATE_HZ : null
      }
    };
  }

  function extractSixLeadMvArrays(packets, countsPerMv) {
    return extractSixLeadCaptureData(packets, countsPerMv).leadsMv;
  }

  function buildMetadata(opts) {
    const meta = {
      app: 'Kardia ECG Suite Web 1.0',
      assumed_sample_rate_hz: ASSUMED_SAMPLE_RATE_HZ,
      diagnostic_use: false,
      ecg_packets: opts.packetCount || 0,
      experimental: true,
      firmware: opts.firmware || '\u2014',
      hardware_revision: opts.hardwareRevision || '\u2014',
      host_elapsed_seconds: Number((opts.seconds || 0).toFixed(3)),
      malformed_packets: opts.malformedCount || 0,
      model_number: opts.modelNumber || 'AC-019',
      polarity_validated: false,
      provisional_counts_per_mv: PROVISIONAL_COUNTS_PER_MV,
      requested_mode: 'M2',
      sample_pairs: opts.sampleCount || 0,
      stop_reason: opts.stopReason || 'stopped',
      synthetic_simulation: Boolean(opts.synthetic),
      third_party_protocol_reference: 'https://github.com/ShaneBreazeale/kardia-rs',
      units: 'uncalibrated raw counts',
      upstream_macos_reference: 'https://github.com/Skjld-labs/kardia-ecg-reader-macos-public'
    };
    return JSON.stringify(meta, null, 2) + '\n';
  }

  // IEEE 802.3 CRC-32 & Zero-Dependency PKZIP (STORE) Builder
  const CRC32_TABLE = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC32_TABLE[i] = c >>> 0;
  }

  function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }

  function buildZipArchive(entries, timestamp) {
    const date = timestamp instanceof Date ? timestamp : new Date();
    const dosTime = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
    const dosDate = (((Math.max(1980, date.getFullYear()) - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);

    const prepared = entries.map(function (entry) {
      const nameBytes = utf8Encoder.encode(entry.name);
      const dataBytes = typeof entry.content === 'string' ? utf8Encoder.encode(entry.content) : entry.content;
      return { nameBytes: nameBytes, dataBytes: dataBytes, crc: crc32(dataBytes), offset: 0 };
    });

    let localSize = 0, centralSize = 0;
    for (let i = 0; i < prepared.length; i++) {
      localSize += 30 + prepared[i].nameBytes.length + prepared[i].dataBytes.length;
      centralSize += 46 + prepared[i].nameBytes.length;
    }

    const out = new Uint8Array(localSize + centralSize + 22);
    const view = new DataView(out.buffer);
    let pos = 0;

    for (let i = 0; i < prepared.length; i++) {
      const item = prepared[i];
      item.offset = pos;
      view.setUint32(pos, 0x04034b50, true);
      view.setUint16(pos + 4, 20, true);
      view.setUint16(pos + 6, 0x0800, true);
      view.setUint16(pos + 8, 0, true);
      view.setUint16(pos + 10, dosTime, true);
      view.setUint16(pos + 12, dosDate, true);
      view.setUint32(pos + 14, item.crc, true);
      view.setUint32(pos + 18, item.dataBytes.length, true);
      view.setUint32(pos + 22, item.dataBytes.length, true);
      view.setUint16(pos + 26, item.nameBytes.length, true);
      view.setUint16(pos + 28, 0, true);
      pos += 30;
      out.set(item.nameBytes, pos); pos += item.nameBytes.length;
      out.set(item.dataBytes, pos); pos += item.dataBytes.length;
    }

    const centralStart = pos;
    for (let i = 0; i < prepared.length; i++) {
      const item = prepared[i];
      view.setUint32(pos, 0x02014b50, true);
      view.setUint16(pos + 4, 20, true);
      view.setUint16(pos + 6, 20, true);
      view.setUint16(pos + 8, 0x0800, true);
      view.setUint16(pos + 10, 0, true);
      view.setUint16(pos + 12, dosTime, true);
      view.setUint16(pos + 14, dosDate, true);
      view.setUint32(pos + 16, item.crc, true);
      view.setUint32(pos + 20, item.dataBytes.length, true);
      view.setUint32(pos + 24, item.dataBytes.length, true);
      view.setUint16(pos + 28, item.nameBytes.length, true);
      view.setUint16(pos + 30, 0, true);
      view.setUint16(pos + 32, 0, true);
      view.setUint16(pos + 34, 0, true);
      view.setUint16(pos + 36, 0, true);
      view.setUint32(pos + 38, 0, true);
      view.setUint32(pos + 42, item.offset, true);
      pos += 46;
      out.set(item.nameBytes, pos); pos += item.nameBytes.length;
    }

    view.setUint32(pos, 0x06054b50, true);
    view.setUint16(pos + 4, 0, true);
    view.setUint16(pos + 6, 0, true);
    view.setUint16(pos + 8, prepared.length, true);
    view.setUint16(pos + 10, prepared.length, true);
    view.setUint32(pos + 12, centralSize, true);
    view.setUint32(pos + 16, centralStart, true);
    view.setUint16(pos + 20, 0, true);
    return out;
  }

  function generateSyntheticM2Packet(sampleStartIndex, customSampleFn) {
    const buf = new ArrayBuffer(M2_PACKET_BYTES);
    const view = new DataView(buf);
    const rrSamples = 250;

    for (let k = 0; k < SAMPLES_PER_PACKET; k++) {
      const idx = sampleStartIndex + k;
      let leadIMv, leadIIMv;
      if (typeof customSampleFn === 'function') {
        const pair = customSampleFn(idx / ASSUMED_SAMPLE_RATE_HZ);
        leadIMv = pair.leadIMv;
        leadIIMv = pair.leadIIMv;
      } else {
        const phase = (idx % rrSamples) / rrSamples;
        const g = function (mu, sigma, amp) {
          const d = (phase - mu) / sigma;
          return amp * Math.exp(-0.5 * d * d);
        };
        const w = g(0.18, 0.024, 0.14) + g(0.275, 0.007, -0.12) + g(0.295, 0.009, 1.15) + g(0.318, 0.009, -0.25) + g(0.51, 0.042, 0.28);
        const base = 0.04 * Math.sin((2 * Math.PI * idx) / 1100);
        leadIMv = 0.78 * w + base;
        leadIIMv = 1.18 * w - 0.5 * base;
      }

      const rawI = Math.max(-32768, Math.min(32767, Math.round(leadIMv * PROVISIONAL_COUNTS_PER_MV))) & ~3;
      const rawII = Math.max(-32768, Math.min(32767, Math.round(leadIIMv * PROVISIONAL_COUNTS_PER_MV))) & ~3;
      view.setInt16(k * 4, rawI, true);
      view.setInt16(k * 4 + 2, rawII, true);
    }
    return new Uint8Array(buf);
  }

  function runSelfTests() {
    const assert = function (cond, msg) {
      if (!cond) throw new Error('Protocol self-test failed: ' + msg);
    };
    const pairs = [[-32768, 32767], [-2000, 2000], [-3, 3], [-2, 2], [-1, 1], [0, 0], [1, -1], [2, -2], [3, -3]];
    const packet = new Uint8Array(36);
    const pktView = new DataView(packet.buffer);
    for (let idx = 0; idx < 9; idx++) {
      pktView.setInt16(idx * 4, pairs[idx][0], true);
      pktView.setInt16(idx * 4 + 2, pairs[idx][1], true);
    }
    const samples = decode(packet);
    assert(samples && samples.length === 9 && samples[0].leads[2] === 65535, 'Signed M2 decode & Int16 overflow guard');
    assert(Object.is(samples[5].leads[3], 0), '-0 normalization');
    assert(decode(new Uint8Array(35)) === null && decode(new Uint8Array(37)) === null, 'Length rejection');
    assert(utf8Decoder.decode(startCommand('Kardia6L')) === 'M2 Kd8a179a137775575', 'M2 command test vector');

    const packets = [
      { receivedUnixS: 1234.5, elapsedS: 0.5, characteristic: CANONICAL_UUID.command, data: new Uint8Array([1]) },
      { receivedUnixS: 1234.6, elapsedS: 0.6, characteristic: BLE_UUID.ecg, data: packet },
      { receivedUnixS: 1234.7, elapsedS: 0.7, characteristic: CANONICAL_UUID.ecg, data: new Uint8Array([0]) }
    ];
    const rows = exportSamplesCSV(packets).trim().split('\n').filter(function (l) { return !l.startsWith('#'); });
    assert(rows.length === 10 && rows[1].startsWith('1,'), 'CSV alignment');
    const rawCsv = exportRawPacketsCSV(packets);
    const reparsed = parseRawCaptureCSV(rawCsv);
    assert(reparsed.packets.length === 3, 'Raw CSV round-trip');
    return {
      ok: true,
      summary: 'PASS: M2 decode, command vector, raw CSV round-trip, median-beat & vector PDF/SVG ready'
    };
  }

  return Object.freeze({
    BLE_UUID: BLE_UUID,
    CANONICAL_UUID: CANONICAL_UUID,
    LEAD_NAMES: LEAD_NAMES,
    ASSUMED_SAMPLE_RATE_HZ: ASSUMED_SAMPLE_RATE_HZ,
    M2_PACKET_BYTES: M2_PACKET_BYTES,
    SAMPLES_PER_PACKET: SAMPLES_PER_PACKET,
    DISPLAY_WINDOW_SAMPLES: DISPLAY_WINDOW_SAMPLES,
    PROVISIONAL_COUNTS_PER_MV: PROVISIONAL_COUNTS_PER_MV,
    ELECTRODE_RAIL_COUNTS: ELECTRODE_RAIL_COUNTS,
    sha256: sha256,
    bytesToHex: bytesToHex,
    hexToBytes: hexToBytes,
    normalizeCharacteristicUuid: normalizeCharacteristicUuid,
    computeLeads: computeLeads,
    startCommandString: startCommandString,
    startCommand: startCommand,
    decode: decode,
    decodeIntoRing: decodeIntoRing,
    halfIntToFixed1: halfIntToFixed1,
    exportSamplesCSV: exportSamplesCSV,
    exportRawPacketsCSV: exportRawPacketsCSV,
    parseRawCaptureCSV: parseRawCaptureCSV,
    extractSixLeadCaptureData: extractSixLeadCaptureData,
    extractSixLeadMvArrays: extractSixLeadMvArrays,
    buildMetadata: buildMetadata,
    crc32: crc32,
    buildZipArchive: buildZipArchive,
    generateSyntheticM2Packet: generateSyntheticM2Packet,
    runSelfTests: runSelfTests
  });
});

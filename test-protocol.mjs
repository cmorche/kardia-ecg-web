/**
 * Comprehensive End-to-End Verification & Performance Suite
 * Covers:
 *   1. KardiaMobile 6L BLE M2 Protocol, SHA-256, Raw CSV (macOS + kardia-rs v2),
 *      14-bit ADC / Electrode-Rail Diagnostics, Ring-Buffer & PKZIP (protocol.js)
 *   2. KardiaMobile AC-009 19 kHz Ultrasonic FM Demodulator, Room-Noise Bandpass,
 *      Welch FFT, db4 Wavelet, kardia-rs Aligned Median Complex (QTcB/QTcF + P/QRS/T* Axes),
 *      & Automated EKG Summary Overview / Points of Interest & Concern (dsp.js)
 *   3. Industry-Standard Vector PDF 1.4 & Dimensioned Vector SVG Reports across 6L and AC-009,
 *      including exact ISO 32000-1 xref byte-offset audit (pdf-report.js)
 *   4. Static DOM ID, Embedded Vector Device Guide Diagrams, Attribution, & English-Only Audit
 */
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';

if (!globalThis.crypto) {
  globalThis.crypto = webcrypto;
}

const require = createRequire(import.meta.url);
const P = require('./protocol.js');
const DSP = require('./dsp.js');
const PDF = require('./pdf-report.js');

function verifyPdfBinaryStructure(pdfBytes, expectedPages, expectedMediaBoxPrefix) {
  const text = new TextDecoder('latin1').decode(pdfBytes);
  assert(text.startsWith('%PDF-1.4\n'), 'Missing %PDF-1.4 header');
  assert(text.endsWith('%%EOF\n'), 'Missing %%EOF trailer');
  assert(text.includes(`/Count ${expectedPages} >>`), `Expected /Count ${expectedPages} in Pages dictionary`);
  assert(text.includes(`/MediaBox [0 0 ${expectedMediaBoxPrefix}`), `Unexpected MediaBox: wanted ${expectedMediaBoxPrefix}`);
  assert(text.includes(PDF.pdfHexText('AUTOMATED OVERVIEW').slice(0, 20)), 'Missing Automated Overview hex text in PDF header');

  const startxrefMatch = /startxref\n(\d+)\n%%EOF/.exec(text);
  assert(startxrefMatch, 'Missing startxref pointer');
  const xrefPos = Number(startxrefMatch[1]);
  assert.equal(text.slice(xrefPos, xrefPos + 5), 'xref\n', 'startxref does not point to xref table!');

  const xrefLines = text.slice(xrefPos).split('\n');
  const headerParts = xrefLines[1].trim().split(/\s+/);
  const totalEntries = Number(headerParts[1]);
  assert(totalEntries >= 6 + expectedPages * 2, 'Too few xref entries');

  for (let id = 1; id < totalEntries; id++) {
    const entry = xrefLines[2 + id];
    assert.equal(entry.length, 19, `xref entry ${id} must be 19 chars + LF = 20 bytes (got ${entry.length})`);
    const offset = Number(entry.slice(0, 10));
    const expectedObjHeader = `${id} 0 obj\n`;
    const actualSlice = text.slice(offset, offset + expectedObjHeader.length);
    assert.equal(actualSlice, expectedObjHeader, `xref byte offset mismatch for obj ${id}: got ${JSON.stringify(actualSlice)}`);
  }
}

async function main() {
  console.log('1. Verifying 6L BLE Protocol, SHA-256 vectors & Raw CSV parsers (macOS + kardia-rs v2)...');
  const selfRes = P.runSelfTests();
  assert.equal(selfRes.ok, true);
  for (let len = 0; len < 150; len += 7) {
    const buf = new Uint8Array(len);
    for (let i = 0; i < len; i++) buf[i] = (i * 73 + len) & 0xff;
    const jsHex = P.bytesToHex(P.sha256(buf));
    const wcHex = P.bytesToHex(new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', buf)));
    assert.equal(jsHex, wcHex);
  }

  // Test kardia-rs v2 3-col (unix_micros,characteristic_uuid,payload_hex) & raw-packets.csv round-trip
  const sampleHex = P.bytesToHex(P.generateSyntheticM2Packet(0, () => ({ leadI: 0.4, leadII: 0.9 })));
  const kardiaRsV2Csv = [
    '# kardia_raw_capture_v2',
    '# requested_mode=M2',
    'unix_micros,characteristic_uuid,payload_hex',
    `1700000000012000,ac060002-78fc-48fe-8e23-433b3a1942d0,01`,
    `1700000000042000,ac060003-78fc-48fe-8e23-433b3a1942d0,${sampleHex}`
  ].join('\n');
  const parsedV2 = P.parseRawCaptureCSV(kardiaRsV2Csv);
  assert.equal(parsedV2.format, 'kardia_raw_capture_v2');
  assert.equal(parsedV2.requestedMode, 'M2');
  assert.equal(parsedV2.packets.length, 2);
  const reExported = P.exportRawPacketsCSV(parsedV2.packets);
  assert.equal(P.parseRawCaptureCSV(reExported).packets.length, 2);
  console.log('   ' + selfRes.summary + ' | kardia_raw_capture_v2 + raw-packets.csv parsers OK');

  console.log('2. Benchmarking & verifying AC-009 19 kHz Ultrasonic FM DSP + Automated Overview...');
  const tGen0 = performance.now();
  const fmSynth = DSP.generateSyntheticFmAudio({
    bpm: 72,
    duration: 30,
    rhythm: 'nsr',
    mains: '60',
    wander: 'resp',
    noise: 'clean_drop'
  });
  const tGenMs = performance.now() - tGen0;
  assert.equal(fmSynth.audio.length, 30 * 48000);

  const isolated = DSP.isolateUltrasonicBand(fmSynth.audio.subarray(0, 48000 * 4), fmSynth.fs, 19000);
  assert.equal(isolated.length, 48000 * 4);

  const tDsp0 = performance.now();
  const spec = DSP.computeWelchSpectrum(fmSynth.audio, fmSynth.fs, 4096);
  const pSig = DSP.bandPower(spec.psd, fmSynth.fs, 4096, 18550, 19450);
  const pNoise = 0.5 * (
    DSP.bandPower(spec.psd, fmSynth.fs, 4096, 16500, 17600) +
    DSP.bandPower(spec.psd, fmSynth.fs, 4096, 20400, 21500)
  );
  const snrDb = 10 * Math.log10(pSig / Math.max(1e-18, pNoise));
  assert(snrDb > 15, `Expected strong 19 kHz carrier SNR > 15 dB, got ${snrDb.toFixed(1)} dB`);

  const demod = DSP.demodulateKardiaFM(fmSynth.audio, fmSynth.fs, 19000, 200);
  assert.equal(demod.ecgFs, 600);
  const trim = Math.round(0.45 * demod.ecgFs);
  const rawTrimmed = demod.rawMv.slice(trim, demod.rawMv.length - trim);
  const filt1L = DSP.filterEcgBaseband(rawTrimmed, demod.ecgFs, {
    bandpass: 'standard',
    notch: 'auto',
    wavelet: 'standard'
  });
  const det1L = DSP.detectBeatsAndMetrics(filt1L.denoised, demod.ecgFs);
  const ov1L = DSP.evaluateClinicalOverview({
    isSixLead: false,
    ecgFs: demod.ecgFs,
    leadsMv: [filt1L.denoised],
    beats: det1L.beats,
    metrics: det1L.metrics,
    carrierSnrDb: snrDb
  });
  const tDspMs = performance.now() - tDsp0;

  assert(det1L.metrics !== null, 'Expected valid metrics from 30s 19 kHz FM decode');
  assert(Math.abs(det1L.metrics.hr - 72) < 1.8, `Expected decoded HR ~72 BPM, got ${det1L.metrics.hr.toFixed(2)}`);
  assert(det1L.metrics.qtcF !== null && det1L.metrics.qtcB !== null, 'Expected Fridericia QTcF and Bazett QTcB');
  assert.equal(ov1L.quality, 'GOOD');
  assert.equal(ov1L.severity, 'normal');
  console.log(
    `   30s 48 kHz FM synth: ${tGenMs.toFixed(1)} ms | Full FFT + I/Q Demod + filtfilt + db4 + Median Delineation: ${tDspMs.toFixed(1)} ms (HR=${det1L.metrics.hr.toFixed(1)} BPM, QTcF=${det1L.metrics.qtcF} ms, SNR=+${snrDb.toFixed(1)} dB)`
  );

  // Verify 16-bit PCM WAV encoding
  const wavBytes = DSP.encodeWav16Bytes([fmSynth.audio.subarray(0, 4800)], 48000);
  assert.equal(wavBytes.byteLength, 44 + 4800 * 2);
  assert.equal(new TextDecoder().decode(wavBytes.subarray(0, 4)), 'RIFF');

  console.log('3. Synthesizing 30s 6-Lead M2 Session & testing Automated Overview across 5 rhythm/artifact scenarios...');
  function synth6L(rhythm, bpm, durSec = 24, railCh2 = false) {
    const sched = DSP.buildBeatSchedule(durSec + 1, rhythm, bpm);
    const ptrRef = { idx: 0 };
    const pkts = [];
    const totalPkts = Math.ceil((durSec * 300) / 9);
    for (let p = 0; p < totalPkts; p++) {
      const pkt = P.generateSyntheticM2Packet(p * 9, (tSec) => {
        const pair = DSP.evaluateSyntheticLeadPairMv(tSec, sched.beatList, ptrRef, {
          rhythm,
          wanderAmp: 0.12,
          mainsFreq: 60,
          mainsAmp: 0.05
        });
        if (railCh2) pair.leadIIMv = 4.6; // > 30,000 raw counts => bottom knee electrode rail!
        return pair;
      });
      pkts.push({
        receivedUnixS: 1700000000 + p * 0.03,
        elapsedS: p * 0.03,
        characteristic: P.CANONICAL_UUID.ecg,
        data: pkt
      });
    }
    const ext = P.extractSixLeadCaptureData(pkts, P.PROVISIONAL_COUNTS_PER_MV);
    const filt = ext.leadsMv.map((ch) =>
      DSP.filterEcgBaseband(ch, 300, { bandpass: 'standard', notch: 'auto', wavelet: 'standard' }).denoised
    );
    const ch2Railed = ext.transport.ch2RailSamples / ext.transport.totalSamplePairs > 0.15;
    const det = DSP.detectBeatsAndMetrics(ch2Railed ? filt[0] : filt[1], 300, {
      leadI: filt[0],
      leadII: ch2Railed ? null : filt[1]
    });
    const axis = ch2Railed ? null : (det.metrics?.qrsAxisDeg ?? DSP.computeFrontalAxisDegrees(filt[0], filt[5], det.beats, 300));
    const ov = DSP.evaluateClinicalOverview({
      isSixLead: true,
      ecgFs: 300,
      leadsMv: filt,
      beats: det.beats,
      metrics: det.metrics,
      frontalAxisDeg: axis,
      transport: ext.transport
    });
    return { ext, filt, det, axis, ov };
  }

  const sNsr = synth6L('nsr', 68, 30);
  assert(Math.abs(sNsr.det.metrics.hr - 68) < 1.8);
  assert(sNsr.axis !== null && sNsr.axis >= 20 && sNsr.axis <= 80, `Expected normal QRS axis, got ${sNsr.axis}`);
  assert.equal(sNsr.ov.severity, 'normal');

  const sTachy = synth6L('tachy', 124, 20);
  assert(sTachy.ov.findings.some((f) => f.category === 'Rate' && f.severity !== 'normal'), 'Expected Rate flag for 124 BPM');

  const sBrady = synth6L('brady', 44, 24);
  assert(sBrady.ov.findings.some((f) => f.category === 'Rate' && f.severity === 'concern'), 'Expected Rate concern for 44 BPM');

  const sPvc = synth6L('pvc', 72, 26);
  const ectopyFinding = sPvc.ov.findings.find((f) => f.category === 'Ectopy');
  assert(ectopyFinding && ectopyFinding.inspectTimeSec !== null, 'Expected Ectopy finding with jump timestamp for PVC rhythm');

  const sAfib = synth6L('afib', 92, 26);
  assert(sAfib.ov.findings.some((f) => f.category === 'Rhythm' && f.severity !== 'normal'), 'Expected Rhythm irregularity finding for AFib');

  const sRail = synth6L('nsr', 70, 18, true);
  assert(sRail.ov.findings.some((f) => f.category === 'Electrode Contact' && f.severity === 'concern'), 'Expected Ch2 rail electrode drop concern');

  console.log(
    `   Verified 6 scenarios: NSR (${sNsr.ov.headline}), Tachy, Brady, PVC (jump@${ectopyFinding.inspectTimeSec.toFixed(1)}s), AFib, & Ch2 Knee Electrode Drop!`
  );

  console.log('4. Generating & validating Vector PDF 1.4 + Vector SVG Reports for BOTH models...');
  const tPdf0 = performance.now();
  const pdf6LComplete = PDF.generateVectorPdfBytes({
    isSixLead: true,
    synthetic: true,
    layout: 'standard_6l_complete',
    paperSize: 'letter',
    paperSpeed: 25,
    gainMmPerMv: 10,
    ecgFs: 300,
    leadsMv: sNsr.filt,
    beats: sNsr.det.beats,
    metrics: sNsr.det.metrics,
    overview: sNsr.ov,
    frontalAxisDeg: sNsr.axis,
    sourceLabel: 'Synthetic 6L M2',
    filterSummary: '0.52-40 Hz · Notch(auto) · db4',
    calibrationNote: 'Provisional 6553.6 counts/mV',
    patientName: 'Test Subject',
    patientDob: '1980-01-01',
    patientNotes: '6-lead vector verification'
  });
  verifyPdfBinaryStructure(pdf6LComplete, 4, '792.00 612.00');

  const svg6L = PDF.generateVectorSvgString({
    isSixLead: true,
    synthetic: true,
    layout: 'summary_6l',
    paperSize: 'a4',
    paperSpeed: 25,
    gainMmPerMv: 10,
    ecgFs: 300,
    leadsMv: sPvc.filt,
    beats: sPvc.det.beats,
    metrics: sPvc.det.metrics,
    overview: sPvc.ov,
    frontalAxisDeg: sPvc.axis,
    sourceLabel: 'Synthetic 6L PVC'
  });
  assert(svg6L.startsWith('<?xml') && svg6L.includes('<svg ') && svg6L.includes('width="297mm"'), 'Invalid A4 Vector SVG output');
  assert(svg6L.includes('Summary: '), 'Vector SVG missing Automated Summary text');

  const pdf1LRhythm = PDF.generateVectorPdfBytes({
    isSixLead: false,
    synthetic: true,
    layout: 'rhythm_1l',
    paperSize: 'letter',
    paperSpeed: 25,
    gainMmPerMv: 10,
    ecgFs: demod.ecgFs,
    singleLeadMv: filt1L.denoised,
    singleLeadLabel: 'Lead I (19 kHz FM)',
    beats: det1L.beats,
    metrics: det1L.metrics,
    overview: ov1L,
    sourceLabel: 'AC-009 19 kHz FM',
    calibrationNote: 'FM 200 Hz/mV'
  });
  verifyPdfBinaryStructure(pdf1LRhythm, 1, '792.00 612.00');
  const tPdfMs = performance.now() - tPdf0;
  fs.writeFileSync('/tmp/verify-6l.pdf', pdf6LComplete);
  fs.writeFileSync('/tmp/verify-1l.pdf', pdf1LRhythm);
  console.log(
    `   PDFs & SVG verified: 6L 4-page PDF (${(pdf6LComplete.byteLength / 1024).toFixed(1)} KB), 6L A4 SVG (${(svg6L.length / 1024).toFixed(1)} KB), AC-009 PDF (${(pdf1LRhythm.byteLength / 1024).toFixed(1)} KB) in ${tPdfMs.toFixed(1)} ms`
  );

  console.log('5. Auditing HTML DOM IDs, Embedded Vector Device Guide Diagrams, Attribution & English-Only Cleanliness...');
  const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');

  const dollarRegex = /\$\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  let domChecked = 0;
  while ((m = dollarRegex.exec(appJs)) !== null) {
    const id = m[1];
    assert(html.includes(`id="${id}"`), `Missing DOM id in index.html: #${id}`);
    domChecked++;
  }
  for (let i = 0; i < 6; i++) {
    assert(html.includes(`id="traceCanvas${i}"`), `Missing #traceCanvas${i}`);
    assert(html.includes(`id="scaleNote${i}"`), `Missing #scaleNote${i}`);
  }

  // Verify English-only: zero data-i18n attributes, zero langToggleBtn, zero I18N dictionary
  assert(!html.includes('data-i18n='), 'Found leftover data-i18n attribute in index.html');
  assert(!html.includes('langToggleBtn'), 'Found leftover langToggleBtn in index.html');
  assert(!appJs.includes('langToggleBtn') && !appJs.includes('const I18N'), 'Found leftover multi-language code in app.js');

  // Verify embedded vector SVG diagrams in Device Guide modal
  const svgMatches = html.match(/<svg\b/g) || [];
  assert(svgMatches.length >= 4, `Expected >= 4 embedded <svg> graphics in index.html, found ${svgMatches.length}`);

  // Verify GitHub attribution for all 3 repositories
  assert(html.includes('https://github.com/Skjld-labs/kardia-ecg-reader-macos-public'), 'Missing Skjld-labs attribution');
  assert(html.includes('https://github.com/ShaneBreazeale/kardia-rs'), 'Missing ShaneBreazeale/kardia-rs attribution');
  assert(html.includes('https://github.com/joshuamcateer/kardiadecode'), 'Missing joshuamcateer/kardiadecode attribution');

  console.log(`   Verified ${domChecked} $() DOM bindings, ${svgMatches.length} embedded vector SVGs, 3 GitHub attributions, and 100% English-only build!`);
  console.log('ALL UNIFIED SUITE TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

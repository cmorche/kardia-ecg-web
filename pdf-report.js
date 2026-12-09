/**
 * Kardia ECG Suite — Industry-Standard Vector PDF 1.4, Editable Vector SVG & PNG Generator
 *
 * Credits & Open-Source Attribution:
 *   - ShaneBreazeale/kardia-rs (MIT OR Apache-2.0):
 *     https://github.com/ShaneBreazeale/kardia-rs
 *     Physical A4/Letter millimeter grid geometry, provisional scale disclosure, V1-V6 absence
 *     labeling, QTcB/QTcF + P/QRS/T* axis header, and dimensioned vector SVG export.
 *   - Skjld-labs/kardia-ecg-reader-macos-public:
 *     https://github.com/Skjld-labs/kardia-ecg-reader-macos-public
 *   - joshuamcateer/kardiadecode:
 *     https://github.com/joshuamcateer/kardiadecode
 *
 * Experimental research software — NOT medically validated or for clinical diagnosis.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.KardiaPdfReport = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : window, function () {
  'use strict';

  const PT_PER_MM = 72 / 25.4;

  const PAGE_SIZES = Object.freeze({
    letter: { name: 'US Letter Landscape', widthMm: 279.4, heightMm: 215.9 },
    a4: { name: 'A4 Landscape', widthMm: 297.0, heightMm: 210.0 }
  });

  const SIX_LEAD_LABELS = Object.freeze(['I', 'II', 'III', 'aVR', 'aVL', 'aVF']);

  const WIN_ANSI_EXTRA = Object.freeze({
    0x2013: 0x96, // –
    0x2014: 0x97, // —
    0x2212: 0x96, // −
    0x2022: 0x95, // •
    0x2026: 0x85  // …
  });

  const HEX_2 = new Array(256);
  for (let i = 0; i < 256; i++) HEX_2[i] = i.toString(16).padStart(2, '0').toUpperCase();

  function pdfHexText(text) {
    const s = String(text == null ? '' : text);
    let hex = '<';
    for (let i = 0; i < s.length; i++) {
      const code = s.charCodeAt(i);
      let byte = 0x3f;
      if (code >= 0x20 && code <= 0x7e) byte = code;
      else if (code >= 0xa0 && code <= 0xff) byte = code;
      else if (WIN_ANSI_EXTRA[code] !== undefined) byte = WIN_ANSI_EXTRA[code];
      hex += HEX_2[byte];
    }
    return hex + '>';
  }

  function escapeXml(text) {
    return String(text == null ? '' : text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function f2(n) {
    return Number(n).toFixed(2);
  }

  function truncate(s, maxLen) {
    const str = String(s || '');
    return str.length <= maxLen ? str : (str.slice(0, maxLen - 1) + '\u2026');
  }

  function createPageCanvas(pageSpec) {
    const W = pageSpec.widthMm;
    const H = pageSpec.heightMm;
    const ops = [];
    const xPt = function (mmX) { return mmX * PT_PER_MM; };
    const yPt = function (mmTopY) { return (H - mmTopY) * PT_PER_MM; };

    return {
      widthMm: W,
      heightMm: H,
      push: function (cmd) { ops.push(cmd); },
      save: function () { ops.push('q'); },
      restore: function () { ops.push('Q'); },
      setStrokeRgb: function (r, g, b) { ops.push(f2(r) + ' ' + f2(g) + ' ' + f2(b) + ' RG'); },
      setFillRgb: function (r, g, b) { ops.push(f2(r) + ' ' + f2(g) + ' ' + f2(b) + ' rg'); },
      setLineWidthPt: function (pt) { ops.push(f2(pt) + ' w'); },
      setLineJoinRound: function () { ops.push('1 j 1 J'); },
      fillRectMm: function (x, topY, w, h) {
        ops.push(f2(xPt(x)) + ' ' + f2(yPt(topY + h)) + ' ' + f2(w * PT_PER_MM) + ' ' + f2(h * PT_PER_MM) + ' re f');
      },
      strokeRectMm: function (x, topY, w, h) {
        ops.push(f2(xPt(x)) + ' ' + f2(yPt(topY + h)) + ' ' + f2(w * PT_PER_MM) + ' ' + f2(h * PT_PER_MM) + ' re S');
      },
      clipRectMm: function (x, topY, w, h) {
        ops.push(f2(xPt(x)) + ' ' + f2(yPt(topY + h)) + ' ' + f2(w * PT_PER_MM) + ' ' + f2(h * PT_PER_MM) + ' re W n');
      },
      lineMm: function (x1, y1, x2, y2) {
        ops.push(f2(xPt(x1)) + ' ' + f2(yPt(y1)) + ' m ' + f2(xPt(x2)) + ' ' + f2(yPt(y2)) + ' l S');
      },
      textMm: function (fontKey, sizePt, x, baselineTopY, str) {
        ops.push('BT /' + fontKey + ' ' + f2(sizePt) + ' Tf ' + f2(xPt(x)) + ' ' + f2(yPt(baselineTopY)) + ' Td ' + pdfHexText(str) + ' Tj ET');
      },
      xPt: xPt,
      yPt: yPt,
      buildStream: function () { return ops.join('\n') + '\n'; }
    };
  }

  function drawEcgMillimeterGrid(pc, xMm, topYMm, widthMm, heightMm) {
    pc.save();
    pc.setFillRgb(1.0, 0.994, 0.995);
    pc.fillRectMm(xMm, topYMm, widthMm, heightMm);

    pc.setStrokeRgb(0.955, 0.825, 0.845);
    pc.setLineWidthPt(0.22);
    const colsMm = Math.round(widthMm);
    const rowsMm = Math.round(heightMm);
    const minorSegs = [];
    for (let dx = 1; dx < colsMm; dx++) {
      if (dx % 5 === 0) continue;
      const xp = f2(pc.xPt(xMm + dx));
      minorSegs.push(xp + ' ' + f2(pc.yPt(topYMm)) + ' m ' + xp + ' ' + f2(pc.yPt(topYMm + heightMm)) + ' l');
    }
    for (let dy = 1; dy < rowsMm; dy++) {
      if (dy % 5 === 0) continue;
      const yp = f2(pc.yPt(topYMm + dy));
      minorSegs.push(f2(pc.xPt(xMm)) + ' ' + yp + ' m ' + f2(pc.xPt(xMm + widthMm)) + ' ' + yp + ' l');
    }
    if (minorSegs.length) pc.push(minorSegs.join('\n') + '\nS');

    pc.setStrokeRgb(0.875, 0.545, 0.600);
    pc.setLineWidthPt(0.50);
    const majorSegs = [];
    for (let dx = 5; dx < colsMm; dx += 5) {
      const xp = f2(pc.xPt(xMm + dx));
      majorSegs.push(xp + ' ' + f2(pc.yPt(topYMm)) + ' m ' + xp + ' ' + f2(pc.yPt(topYMm + heightMm)) + ' l');
    }
    for (let dy = 5; dy < rowsMm; dy += 5) {
      const yp = f2(pc.yPt(topYMm + dy));
      majorSegs.push(f2(pc.xPt(xMm)) + ' ' + yp + ' m ' + f2(pc.xPt(xMm + widthMm)) + ' ' + yp + ' l');
    }
    if (majorSegs.length) pc.push(majorSegs.join('\n') + '\nS');

    pc.setStrokeRgb(0.42, 0.48, 0.56);
    pc.setLineWidthPt(0.65);
    pc.strokeRectMm(xMm, topYMm, widthMm, heightMm);
    pc.restore();
  }

  function drawCalibrationPulse(pc, calColXMm, baselineYMm, gainMmPerMv, paperSpeed) {
    const pulseW = Math.min(7.0, Math.max(3.5, (paperSpeed || 25) * 0.20));
    const pulseH = Math.min(18.0, Math.max(2.5, gainMmPerMv * 1.0));
    const padX = (10.0 - pulseW) * 0.5;
    const x0 = calColXMm + 0.8;
    const x1 = calColXMm + padX;
    const x2 = x1 + pulseW;
    const x3 = calColXMm + 9.2;
    const yBase = f2(pc.yPt(baselineYMm));
    const yTop = f2(pc.yPt(baselineYMm - pulseH));

    pc.save();
    pc.setStrokeRgb(0.08, 0.11, 0.16);
    pc.setLineWidthPt(0.85);
    pc.setLineJoinRound();
    pc.push(
      f2(pc.xPt(x0)) + ' ' + yBase + ' m ' +
      f2(pc.xPt(x1)) + ' ' + yBase + ' l ' +
      f2(pc.xPt(x1)) + ' ' + yTop + ' l ' +
      f2(pc.xPt(x2)) + ' ' + yTop + ' l ' +
      f2(pc.xPt(x2)) + ' ' + yBase + ' l ' +
      f2(pc.xPt(x3)) + ' ' + yBase + ' l S'
    );
    pc.restore();
  }

  function drawLeadWaveformSegment(pc, opts) {
    const samples = opts.samples;
    const fs = opts.fs;
    const startSec = opts.startSec;
    const durationSec = opts.durationSec;
    const xStartMm = opts.xStartMm;
    const widthMm = opts.widthMm;
    const topYMm = opts.topYMm;
    const heightMm = opts.heightMm;
    const baselineYMm = opts.baselineYMm;
    const gainMmPerMv = opts.gainMmPerMv;
    const label = opts.label;
    const timeRangeLabel = opts.timeRangeLabel;
    const beats = opts.beats || null;

    pc.save();
    pc.clipRectMm(xStartMm, topYMm + 0.3, widthMm, heightMm - 0.6);

    if (beats && beats.length) {
      pc.setStrokeRgb(0.82, 0.15, 0.28);
      pc.setLineWidthPt(0.65);
      for (let b = 0; b < beats.length; b++) {
        const bt = beats[b].rTime;
        if (bt >= startSec && bt <= startSec + durationSec) {
          const rxMm = xStartMm + ((bt - startSec) / durationSec) * widthMm;
          pc.lineMm(rxMm, topYMm + 0.6, rxMm, topYMm + 2.7);
        }
      }
    }

    if (samples && samples.length > 1 && fs > 0) {
      const i0 = Math.max(0, Math.floor(startSec * fs));
      const i1 = Math.min(samples.length - 1, Math.ceil((startSec + durationSec) * fs));
      if (i1 > i0) {
        pc.setStrokeRgb(0.06, 0.09, 0.15);
        pc.setLineWidthPt(0.82);
        pc.setLineJoinRound();

        const pathCmds = [];
        let started = false;
        for (let i = i0; i <= i1; i++) {
          const t = i / fs;
          if (t < startSec - 0.002 || t > startSec + durationSec + 0.002) continue;
          const xMm = xStartMm + ((t - startSec) / durationSec) * widthMm;
          const yMm = baselineYMm - samples[i] * gainMmPerMv;
          const xp = f2(pc.xPt(xMm));
          const yp = f2(pc.yPt(yMm));
          if (!started) { pathCmds.push(xp + ' ' + yp + ' m'); started = true; }
          else pathCmds.push(xp + ' ' + yp + ' l');
        }
        if (pathCmds.length > 1) {
          const CHUNK = 800;
          for (let c = 0; c < pathCmds.length; c += CHUNK - 1) {
            const slice = pathCmds.slice(c, c + CHUNK);
            if (slice.length < 2) break;
            if (c > 0) slice[0] = slice[0].replace(/ l$/, ' m');
            pc.push(slice.join('\n') + '\nS');
          }
        }
      }
    }
    pc.restore();

    if (label) {
      pc.save();
      pc.setFillRgb(1.0, 1.0, 1.0);
      const badgeW = Math.max(7.5, label.length * 1.72 + 3.6);
      pc.fillRectMm(xStartMm + 1.4, topYMm + 1.4, badgeW, 4.5);
      pc.setFillRgb(0.06, 0.09, 0.16);
      pc.textMm('F2', 8.3, xStartMm + 2.3, topYMm + 4.8, label);

      if (timeRangeLabel) {
        const timeW = timeRangeLabel.length * 1.32 + 2.6;
        pc.setFillRgb(1.0, 0.996, 0.996);
        pc.fillRectMm(xStartMm + 1.4, topYMm + heightMm - 4.5, timeW, 3.4);
        pc.setFillRgb(0.38, 0.45, 0.54);
        pc.textMm('F3', 6.4, xStartMm + 2.1, topYMm + heightMm - 1.9, timeRangeLabel);
      }
      pc.restore();
    }
  }

  /**
   * Draw structured 4-column cardiology header including Automated EKG Summary & Findings!
   */
  function drawReportHeaderAndFooter(pc, report, pageNum, totalPages, marginXMm, totalGridWidthMm) {
    const topY = 7.0;
    const headerH = 31.0;

    pc.save();
    pc.setFillRgb(0.975, 0.982, 0.990);
    pc.fillRectMm(marginXMm, topY, totalGridWidthMm, headerH);
    pc.setStrokeRgb(0.74, 0.79, 0.85);
    pc.setLineWidthPt(0.6);
    pc.strokeRectMm(marginXMm, topY, totalGridWidthMm, headerH);

    // Top dark title bar
    pc.setFillRgb(0.07, 0.11, 0.18);
    pc.fillRectMm(marginXMm, topY, totalGridWidthMm, 7.0);
    pc.setFillRgb(1, 1, 1);

    const modelTitle = report.isSixLead
      ? 'KARDIA 6-LEAD LIMB ECG REPORT (BLE M2)'
      : 'KARDIA SINGLE-LEAD ECG REPORT (19 kHz ULTRASONIC FM)';
    pc.textMm('F2', 9.0, marginXMm + 3.0, topY + 4.8, modelTitle + (report.synthetic ? '  [SYNTHETIC]' : ''));

    const pageTag = 'Page ' + pageNum + ' of ' + totalPages + '  |  ' + (report.recordedIso || new Date().toISOString());
    pc.setFillRgb(0.78, 0.86, 0.94);
    pc.textMm('F3', 7.0, marginXMm + totalGridWidthMm - 84, topY + 4.7, pageTag);

    const bodyTop = topY + 7.0;
    const bodyH = headerH - 7.0;
    const c1W = 54;
    const c2W = 68;
    const c3W = 56;
    const c4W = totalGridWidthMm - c1W - c2W - c3W; // 82 mm for Automated Summary & Findings!

    const x1 = marginXMm;
    const x2 = x1 + c1W;
    const x3 = x2 + c2W;
    const x4 = x3 + c3W;

    pc.setStrokeRgb(0.82, 0.86, 0.91);
    pc.setLineWidthPt(0.45);
    pc.lineMm(x2, bodyTop, x2, topY + headerH);
    pc.lineMm(x3, bodyTop, x3, topY + headerH);
    pc.lineMm(x4, bodyTop, x4, topY + headerH);

    // Col 1: Subject / Capture
    pc.setFillRgb(0.35, 0.42, 0.50);
    pc.textMm('F2', 6.3, x1 + 2.4, bodyTop + 3.6, 'SUBJECT / CAPTURE');
    pc.setFillRgb(0.08, 0.12, 0.18);
    pc.textMm('F2', 7.4, x1 + 2.4, bodyTop + 7.6, 'ID: ' + truncate((report.patientName || '').trim() || 'Unspecified', 23));
    pc.textMm('F1', 6.9, x1 + 2.4, bodyTop + 11.4, 'DOB/Age: ' + truncate((report.patientDob || '').trim() || '\u2014', 22));
    pc.textMm('F1', 6.9, x1 + 2.4, bodyTop + 15.2, 'Span: ' + (report.durationSec || 0).toFixed(1) + 's (' + (report.beatCount || 0) + ' beats)');
    pc.textMm('F1', 6.7, x1 + 2.4, bodyTop + 18.9, 'Notes: ' + truncate((report.patientNotes || '').trim() || 'None', 25));
    pc.setFillRgb(0.45, 0.50, 0.58);
    pc.textMm('F1', 6.1, x1 + 2.4, bodyTop + 22.3, 'Source: ' + truncate(report.sourceLabel || 'Local capture', 26));

    // Col 2: Experimental Measurements (including QTcB + Fridericia QTcF + P/QRS/T* Axes)
    const m = report.metrics;
    const qual = (m && m.quality) ? m.quality : 'N/A';
    pc.setFillRgb(0.68, 0.14, 0.12);
    pc.textMm('F2', 6.3, x2 + 2.4, bodyTop + 3.6, 'MEASUREMENTS - EXPERIMENTAL (Q:' + qual + ')');
    pc.setFillRgb(0.08, 0.12, 0.18);
    if (m && Number.isFinite(m.hr)) {
      pc.textMm('F2', 7.8, x2 + 2.4, bodyTop + 7.6, 'Vent Rate: ' + Math.round(m.hr) + ' BPM  (RR ' + Math.round(m.meanRR) + ' ms)');
      pc.textMm('F3', 6.8, x2 + 2.4, bodyTop + 11.4, 'PR: ' + (m.pr !== null ? Math.round(m.pr) : '--') + ' ms   QRS: ' + (m.qrs !== null ? Math.round(m.qrs) : '--') + ' ms');
      pc.textMm('F3', 6.8, x2 + 2.4, bodyTop + 15.2, 'QT/QTcB: ' + (m.qt || '--') + '/' + (m.qtcB || m.qtc || '--') + '   QTcF: ' + (m.qtcF || '--') + ' ms');
      pc.textMm('F3', 6.8, x2 + 2.4, bodyTop + 18.9, 'SDNN: ' + m.sdnn.toFixed(1) + ' ms  RMSSD: ' + m.rmssd.toFixed(1) + ' ms');
      if (report.isSixLead) {
        const axQrs = (m.qrsAxisDeg !== null && m.qrsAxisDeg !== undefined) ? m.qrsAxisDeg : report.frontalAxisDeg;
        const axStr = 'P/QRS/T*: ' +
          (m.pAxisDeg !== null && m.pAxisDeg !== undefined ? m.pAxisDeg : '--') + '/' +
          (axQrs !== null && axQrs !== undefined ? axQrs : '--') + '/' +
          (m.tAxisDeg !== null && m.tAxisDeg !== undefined ? m.tAxisDeg : '--') + ' deg';
        pc.textMm('F3', 6.6, x2 + 2.4, bodyTop + 22.3, axStr);
      } else {
        pc.textMm('F3', 6.6, x2 + 2.4, bodyTop + 22.3, 'RR-CV: ' + (m.rrCvPercent || 0).toFixed(1) + '%');
      }
    } else {
      pc.textMm('F1', 7.1, x2 + 2.4, bodyTop + 10.5, 'Withheld (<4 clean QRS complexes).');
    }

    // Col 3: Acquisition & Calibration
    pc.setFillRgb(0.35, 0.42, 0.50);
    pc.textMm('F2', 6.3, x3 + 2.4, bodyTop + 3.6, 'SCALE & FILTERING');
    pc.setFillRgb(0.08, 0.12, 0.18);
    pc.textMm('F2', 7.3, x3 + 2.4, bodyTop + 7.6, report.paperSpeed + ' mm/s  \u00b7  ' + report.gainMmPerMv + ' mm/mV');
    pc.textMm('F1', 6.8, x3 + 2.4, bodyTop + 11.4, 'Rate: ' + Math.round(report.ecgFs) + ' Hz  Cal: 1mV x 0.2s');
    pc.textMm('F1', 6.7, x3 + 2.4, bodyTop + 15.2, truncate('Filter: ' + (report.filterSummary || '0.52-40 Hz'), 31));
    pc.textMm('F1', 6.5, x3 + 2.4, bodyTop + 18.9, truncate(report.calibrationNote || '', 32));
    pc.setFillRgb(0.68, 0.14, 0.12);
    pc.textMm('F2', 6.1, x3 + 2.4, bodyTop + 22.3, report.isSixLead ? 'Limb leads only (V1-V6 absent)' : 'Single-lead Lead I strip');

    // Col 4: Automated Research Summary & Points of Interest / Concern!
    const ov = report.overview;
    const isConcern = ov && ov.severity === 'concern';
    const isInterest = ov && ov.severity === 'interest';
    if (isConcern) pc.setFillRgb(0.995, 0.945, 0.950);
    else if (isInterest) pc.setFillRgb(0.995, 0.972, 0.920);
    else pc.setFillRgb(0.945, 0.988, 0.968);
    pc.fillRectMm(x4 + 1.2, bodyTop + 1.2, c4W - 2.4, bodyH - 2.4);

    if (isConcern) pc.setStrokeRgb(0.86, 0.28, 0.36);
    else if (isInterest) pc.setStrokeRgb(0.88, 0.62, 0.20);
    else pc.setStrokeRgb(0.22, 0.72, 0.52);
    pc.setLineWidthPt(0.45);
    pc.strokeRectMm(x4 + 1.2, bodyTop + 1.2, c4W - 2.4, bodyH - 2.4);

    pc.setFillRgb(0.12, 0.16, 0.22);
    pc.textMm('F2', 6.3, x4 + 2.6, bodyTop + 4.4, 'AUTOMATED OVERVIEW (RESEARCH / NON-DIAGNOSTIC)');
    if (ov) {
      pc.textMm('F2', 6.9, x4 + 2.6, bodyTop + 8.1, truncate(ov.headline, 48));
      const topItems = ov.findings.slice(0, 3);
      for (let idx = 0; idx < topItems.length; idx++) {
        const item = topItems[idx];
        const tag = item.severity === 'concern' ? '[!] ' : (item.severity === 'interest' ? '[*] ' : '[OK] ');
        pc.setFillRgb(item.severity === 'concern' ? 0.65 : 0.18, item.severity === 'concern' ? 0.10 : 0.22, 0.18);
        pc.textMm('F1', 6.3, x4 + 2.6, bodyTop + 11.9 + idx * 3.5, truncate(tag + item.title, 52));
      }
    } else {
      pc.textMm('F1', 6.6, x4 + 2.6, bodyTop + 9.5, 'Unvalidated research waveform output.');
    }
    pc.setFillRgb(0.42, 0.30, 0.18);
    pc.textMm('F1', 5.8, x4 + 2.6, bodyTop + 22.4, 'Unvalidated amplitude/polarity/intervals. Not for diagnosis.');
    pc.restore();

    // Footer with explicit attribution to all 3 open-source projects
    const footY = pc.heightMm - 5.5;
    pc.save();
    pc.setFillRgb(0.36, 0.43, 0.52);
    pc.textMm(
      'F1',
      6.3,
      marginXMm,
      footY,
      'Client-side Kardia ECG Suite  \u00b7  Credits: Skjld-labs/kardia-ecg-reader-macos-public, ShaneBreazeale/kardia-rs, joshuamcateer/kardiadecode  \u00b7  Print 100% scale (1 sq = 1 mm).'
    );
    pc.restore();
  }

  function renderSixLead2x3Page(pc, report, startSec, pageNum, totalPages, marginXMm) {
    const calColW = 10.0, dataW = 250.0, totalW = 260.0;
    const gridTopY = 40.5, gridH = 160.0;

    drawReportHeaderAndFooter(pc, report, pageNum, totalPages, marginXMm, totalW);
    drawEcgMillimeterGrid(pc, marginXMm, gridTopY, totalW, gridH);

    const paperSpeed = report.paperSpeed || 25;
    const gain = report.gainMmPerMv || 10;
    const fullWinSec = dataW / paperSpeed;
    const halfWinSec = fullWinSec * 0.5;
    const halfW = dataW * 0.5;
    const rowH = gridH / 4;
    const dataX = marginXMm + calColW;

    pc.save();
    pc.setStrokeRgb(0.55, 0.62, 0.70);
    pc.setLineWidthPt(0.55);
    pc.lineMm(dataX, gridTopY, dataX, gridTopY + gridH);
    pc.lineMm(dataX + halfW, gridTopY, dataX + halfW, gridTopY + rowH * 3);
    pc.lineMm(marginXMm, gridTopY + rowH * 3, marginXMm + totalW, gridTopY + rowH * 3);
    pc.restore();

    const leads = report.leadsMv;
    for (let r = 0; r < 3; r++) {
      const rTop = gridTopY + r * rowH;
      const baseY = rTop + rowH * 0.52;
      drawCalibrationPulse(pc, marginXMm, baseY, gain, paperSpeed);
      drawLeadWaveformSegment(pc, {
        samples: leads[r], fs: report.ecgFs, startSec: startSec, durationSec: halfWinSec,
        xStartMm: dataX, widthMm: halfW, topYMm: rTop, heightMm: rowH, baselineYMm: baseY,
        gainMmPerMv: gain, label: SIX_LEAD_LABELS[r],
        timeRangeLabel: startSec.toFixed(1) + '-' + (startSec + halfWinSec).toFixed(1) + 's'
      });
      drawLeadWaveformSegment(pc, {
        samples: leads[r + 3], fs: report.ecgFs, startSec: startSec + halfWinSec, durationSec: halfWinSec,
        xStartMm: dataX + halfW, widthMm: halfW, topYMm: rTop, heightMm: rowH, baselineYMm: baseY,
        gainMmPerMv: gain, label: SIX_LEAD_LABELS[r + 3],
        timeRangeLabel: (startSec + halfWinSec).toFixed(1) + '-' + (startSec + fullWinSec).toFixed(1) + 's'
      });
    }

    const rhythmTop = gridTopY + 3 * rowH;
    const rhythmBase = rhythmTop + rowH * 0.54;
    drawCalibrationPulse(pc, marginXMm, rhythmBase, gain, paperSpeed);
    drawLeadWaveformSegment(pc, {
      samples: leads[1], fs: report.ecgFs, startSec: startSec, durationSec: fullWinSec,
      xStartMm: dataX, widthMm: dataW, topYMm: rhythmTop, heightMm: rowH, baselineYMm: rhythmBase,
      gainMmPerMv: gain, label: 'II (Rhythm)',
      timeRangeLabel: startSec.toFixed(1) + '-' + (startSec + fullWinSec).toFixed(1) + 's',
      beats: report.beats
    });
  }

  function renderSixLeadFullWidthPage(pc, report, startSec, pageNum, totalPages, marginXMm) {
    const calColW = 10.0, dataW = 250.0, totalW = 260.0;
    const gridTopY = 40.5, gridH = 156.0;

    drawReportHeaderAndFooter(pc, report, pageNum, totalPages, marginXMm, totalW);
    drawEcgMillimeterGrid(pc, marginXMm, gridTopY, totalW, gridH);

    const paperSpeed = report.paperSpeed || 25;
    const gain = report.gainMmPerMv || 10;
    const winSec = dataW / paperSpeed;
    const rowH = gridH / 6;
    const dataX = marginXMm + calColW;

    pc.save();
    pc.setStrokeRgb(0.55, 0.62, 0.70);
    pc.setLineWidthPt(0.55);
    pc.lineMm(dataX, gridTopY, dataX, gridTopY + gridH);
    pc.restore();

    for (let l = 0; l < 6; l++) {
      const rTop = gridTopY + l * rowH;
      const baseY = rTop + rowH * 0.54;
      drawCalibrationPulse(pc, marginXMm, baseY, gain, paperSpeed);
      drawLeadWaveformSegment(pc, {
        samples: report.leadsMv[l], fs: report.ecgFs, startSec: startSec, durationSec: winSec,
        xStartMm: dataX, widthMm: dataW, topYMm: rTop, heightMm: rowH, baselineYMm: baseY,
        gainMmPerMv: gain, label: SIX_LEAD_LABELS[l],
        timeRangeLabel: l === 0 ? (startSec.toFixed(1) + '-' + (startSec + winSec).toFixed(1) + 's') : '',
        beats: l === 0 ? report.beats : null
      });
    }
  }

  function renderSingleLead3RowPage(pc, report, pageStartSec, pageNum, totalPages, marginXMm) {
    const calColW = 10.0, dataW = 250.0, totalW = 260.0;
    const gridTopY = 40.5, gridH = 156.0;

    drawReportHeaderAndFooter(pc, report, pageNum, totalPages, marginXMm, totalW);
    drawEcgMillimeterGrid(pc, marginXMm, gridTopY, totalW, gridH);

    const paperSpeed = report.paperSpeed || 25;
    const gain = report.gainMmPerMv || 10;
    const rowWinSec = dataW / paperSpeed;
    const rowH = gridH / 3;
    const dataX = marginXMm + calColW;
    const leadSignal = report.singleLeadMv || (report.leadsMv && report.leadsMv[0]) || new Float32Array(0);
    const leadName = report.singleLeadLabel || 'Lead I';
    const totalDur = leadSignal.length / Math.max(1, report.ecgFs);

    pc.save();
    pc.setStrokeRgb(0.55, 0.62, 0.70);
    pc.setLineWidthPt(0.55);
    pc.lineMm(dataX, gridTopY, dataX, gridTopY + gridH);
    pc.lineMm(marginXMm, gridTopY + rowH, marginXMm + totalW, gridTopY + rowH);
    pc.lineMm(marginXMm, gridTopY + rowH * 2, marginXMm + totalW, gridTopY + rowH * 2);
    pc.restore();

    for (let r = 0; r < 3; r++) {
      const rStart = pageStartSec + r * rowWinSec;
      const rTop = gridTopY + r * rowH;
      const baseY = rTop + rowH * 0.52;
      drawCalibrationPulse(pc, marginXMm, baseY, gain, paperSpeed);

      if (rStart < totalDur + 0.01) {
        drawLeadWaveformSegment(pc, {
          samples: leadSignal, fs: report.ecgFs, startSec: rStart, durationSec: rowWinSec,
          xStartMm: dataX, widthMm: dataW, topYMm: rTop, heightMm: rowH, baselineYMm: baseY,
          gainMmPerMv: gain, label: leadName,
          timeRangeLabel: rStart.toFixed(1) + ' - ' + (rStart + rowWinSec).toFixed(1) + ' s',
          beats: report.beats
        });
      }
    }
  }

  function generateVectorPdfBytes(report) {
    const pageSpec = PAGE_SIZES[report.paperSize === 'a4' ? 'a4' : 'letter'];
    const marginXMm = (pageSpec.widthMm - 260.0) * 0.5;
    const paperSpeed = report.paperSpeed || 25;
    const rowWinSec = 250.0 / paperSpeed;

    const primarySignal = report.isSixLead
      ? (report.leadsMv && report.leadsMv[0])
      : (report.singleLeadMv || (report.leadsMv && report.leadsMv[0]));
    const totalDur = primarySignal ? primarySignal.length / Math.max(1, report.ecgFs) : 0;
    const reportData = Object.assign({}, report, {
      durationSec: report.durationSec || totalDur,
      beatCount: report.beats ? report.beats.length : 0
    });

    const pageBuilders = [];
    const layout = report.layout || (report.isSixLead ? 'standard_6l_complete' : 'rhythm_1l');

    if (report.isSixLead && (layout === 'standard_6l_complete' || layout === 'summary_6l')) {
      const focusStart = Math.max(0, Math.min(Number(report.focusStartSec) || 0, Math.max(0, totalDur - rowWinSec)));
      pageBuilders.push(function (pc, pNum, pTot) {
        renderSixLead2x3Page(pc, reportData, focusStart, pNum, pTot, marginXMm);
      });
      if (layout === 'standard_6l_complete' && totalDur > 0.1) {
        const contPages = Math.max(1, Math.ceil((totalDur - 0.05) / rowWinSec));
        for (let k = 0; k < contPages; k++) {
          const segStart = k * rowWinSec;
          pageBuilders.push(function (pc, pNum, pTot) {
            renderSixLeadFullWidthPage(pc, reportData, segStart, pNum, pTot, marginXMm);
          });
        }
      }
    } else {
      const pageSec = rowWinSec * 3;
      const numPages = Math.max(1, Math.ceil(Math.max(0.1, totalDur - 0.05) / pageSec));
      for (let p = 0; p < numPages; p++) {
        const pStart = p * pageSec;
        pageBuilders.push(function (pc, pNum, pTot) {
          renderSingleLead3RowPage(pc, reportData, pStart, pNum, pTot, marginXMm);
        });
      }
    }

    const totalPages = pageBuilders.length;
    const contentStreams = [];
    for (let i = 0; i < totalPages; i++) {
      const pc = createPageCanvas(pageSpec);
      pageBuilders[i](pc, i + 1, totalPages);
      contentStreams.push(pc.buildStream());
    }

    const encoder = new TextEncoder();
    const chunks = [];
    let byteOffset = 0;
    const offsets = [0];
    const pushBytes = function (u8) { chunks.push(u8); byteOffset += u8.byteLength; };
    const pushAscii = function (str) { pushBytes(encoder.encode(str)); };

    pushAscii('%PDF-1.4\n');
    pushBytes(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a]));

    const firstPageObjId = 6;
    const pageObjIds = [];
    for (let p = 0; p < totalPages; p++) pageObjIds.push(firstPageObjId + p * 2);
    const totalObjs = 5 + totalPages * 2;

    offsets[1] = byteOffset;
    pushAscii('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
    offsets[2] = byteOffset;
    pushAscii('2 0 obj\n<< /Type /Pages /Kids [' + pageObjIds.map(function (id) { return id + ' 0 R'; }).join(' ') + '] /Count ' + totalPages + ' >>\nendobj\n');
    offsets[3] = byteOffset;
    pushAscii('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
    offsets[4] = byteOffset;
    pushAscii('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');
    offsets[5] = byteOffset;
    pushAscii('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>\nendobj\n');

    const mediaW = f2(pageSpec.widthMm * PT_PER_MM);
    const mediaH = f2(pageSpec.heightMm * PT_PER_MM);

    for (let p = 0; p < totalPages; p++) {
      const pageId = firstPageObjId + p * 2;
      const streamId = pageId + 1;
      const streamBytes = encoder.encode(contentStreams[p]);
      offsets[pageId] = byteOffset;
      pushAscii(pageId + ' 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + mediaW + ' ' + mediaH + '] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> /Contents ' + streamId + ' 0 R >>\nendobj\n');
      offsets[streamId] = byteOffset;
      pushAscii(streamId + ' 0 obj\n<< /Length ' + streamBytes.byteLength + ' >>\nstream\n');
      pushBytes(streamBytes);
      pushAscii('endstream\nendobj\n');
    }

    const xrefStart = byteOffset;
    pushAscii('xref\n0 ' + (totalObjs + 1) + '\n0000000000 65535 f \n');
    for (let id = 1; id <= totalObjs; id++) {
      pushAscii(String(offsets[id]).padStart(10, '0') + ' 00000 n \n');
    }
    pushAscii('trailer\n<< /Size ' + (totalObjs + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefStart + '\n%%EOF\n');

    const out = new Uint8Array(byteOffset);
    let pos = 0;
    for (let i = 0; i < chunks.length; i++) { out.set(chunks[i], pos); pos += chunks[i].byteLength; }
    return out;
  }

  /**
   * Generate an editable, physically dimensioned Vector SVG sheet (inspired by kardia-rs render_svg).
   */
  function generateVectorSvgString(report) {
    const pageSpec = PAGE_SIZES[report.paperSize === 'a4' ? 'a4' : 'letter'];
    const W = pageSpec.widthMm, H = pageSpec.heightMm;
    const marginX = (W - 260.0) * 0.5;
    const gridTop = 40.5, gridH = 156.0, calW = 10.0, dataW = 250.0, totalW = 260.0;
    const paperSpeed = report.paperSpeed || 25;
    const gain = report.gainMmPerMv || 10;
    const winSec = dataW / paperSpeed;
    const startSec = Number(report.focusStartSec) || 0;
    const dataX = marginX + calW;

    const svg = ['<?xml version="1.0" encoding="UTF-8"?>'];
    svg.push('<svg xmlns="http://www.w3.org/2000/svg" width="' + W + 'mm" height="' + H + 'mm" viewBox="0 0 ' + W + ' ' + H + '">');
    svg.push('<rect width="' + W + '" height="' + H + '" fill="#ffffff"/>');
    svg.push('<rect x="' + marginX.toFixed(2) + '" y="7" width="260" height="7" fill="#121c2e"/>');
    svg.push('<text x="' + (marginX + 3).toFixed(2) + '" y="11.8" font-family="Helvetica,Arial,sans-serif" font-size="3.3" font-weight="700" fill="#ffffff">' +
      escapeXml((report.isSixLead ? 'KARDIA 6-LEAD LIMB ECG REPORT (BLE M2)' : 'KARDIA SINGLE-LEAD ECG REPORT (19 kHz FM)') + (report.synthetic ? ' [SYNTHETIC]' : '')) + '</text>');

    const m = report.metrics;
    const mLine = (m && Number.isFinite(m.hr))
      ? ('Vent Rate: ' + Math.round(m.hr) + ' BPM | PR: ' + (m.pr || '--') + ' ms | QRS: ' + (m.qrs || '--') + ' ms | QT/QTcB/QTcF: ' + (m.qt || '--') + '/' + (m.qtcB || '--') + '/' + (m.qtcF || '--') + ' ms')
      : 'Insufficient complexes for interval estimation';
    svg.push('<text x="' + marginX.toFixed(2) + '" y="20" font-family="Courier New,monospace" font-size="2.7" fill="#0f172a">' + escapeXml(mLine) + '</text>');
    if (report.overview) {
      svg.push('<text x="' + marginX.toFixed(2) + '" y="25" font-family="Helvetica,Arial,sans-serif" font-size="2.7" font-weight="700" fill="#b42318">Summary: ' + escapeXml(report.overview.headline) + '</text>');
      svg.push('<text x="' + marginX.toFixed(2) + '" y="29.5" font-family="Helvetica,Arial,sans-serif" font-size="2.35" fill="#334155">' + escapeXml(truncate(report.overview.overviewText, 145)) + '</text>');
    }
    svg.push('<text x="' + marginX.toFixed(2) + '" y="34.5" font-family="Helvetica,Arial,sans-serif" font-size="2.35" fill="#64748b">' +
      escapeXml(paperSpeed + ' mm/s · ' + gain + ' mm/mV · ' + (report.isSixLead ? 'Six limb leads only (V1-V6 absent)' : 'Single-lead Lead I') + ' · Experimental research output — not for diagnosis') + '</text>');

    // Grid
    svg.push('<rect x="' + marginX.toFixed(2) + '" y="' + gridTop + '" width="' + totalW + '" height="' + gridH + '" fill="#fffdfd" stroke="#64748b" stroke-width="0.25"/>');
    svg.push('<g fill="none" shape-rendering="geometricPrecision">');
    for (let dx = 1; dx < totalW; dx++) {
      const major = dx % 5 === 0;
      svg.push('<line x1="' + (marginX + dx).toFixed(2) + '" y1="' + gridTop + '" x2="' + (marginX + dx).toFixed(2) + '" y2="' + (gridTop + gridH) + '" stroke="' + (major ? '#e08b9b' : '#f5d5dc') + '" stroke-width="' + (major ? '0.18' : '0.08') + '"/>');
    }
    for (let dy = 1; dy < gridH; dy++) {
      const major = dy % 5 === 0;
      svg.push('<line x1="' + marginX.toFixed(2) + '" y1="' + (gridTop + dy).toFixed(2) + '" x2="' + (marginX + totalW).toFixed(2) + '" y2="' + (gridTop + dy).toFixed(2) + '" stroke="' + (major ? '#e08b9b' : '#f5d5dc') + '" stroke-width="' + (major ? '0.18' : '0.08') + '"/>');
    }

    const drawSvgTrack = function (samples, t0, dur, x0, wMm, topY, hMm, label) {
      const base = topY + hMm * 0.53;
      const pw = Math.min(7, paperSpeed * 0.2);
      svg.push('<path d="M' + (marginX + 1).toFixed(2) + ' ' + base.toFixed(2) + 'L' + (marginX + 2.5).toFixed(2) + ' ' + base.toFixed(2) + 'L' + (marginX + 2.5).toFixed(2) + ' ' + (base - gain).toFixed(2) + 'L' + (marginX + 2.5 + pw).toFixed(2) + ' ' + (base - gain).toFixed(2) + 'L' + (marginX + 2.5 + pw).toFixed(2) + ' ' + base.toFixed(2) + 'L' + (marginX + 9).toFixed(2) + ' ' + base.toFixed(2) + '" stroke="#0f172a" stroke-width="0.28"/>');
      if (samples && samples.length > 1) {
        const fs = report.ecgFs;
        const i0 = Math.max(0, Math.floor(t0 * fs));
        const i1 = Math.min(samples.length - 1, Math.ceil((t0 + dur) * fs));
        if (i1 > i0) {
          let d = '';
          for (let i = i0; i <= i1; i++) {
            const x = x0 + (((i / fs) - t0) / dur) * wMm;
            const y = Math.max(topY + 0.5, Math.min(topY + hMm - 0.5, base - samples[i] * gain));
            d += (i === i0 ? 'M' : 'L') + x.toFixed(3) + ' ' + y.toFixed(3);
          }
          svg.push('<path d="' + d + '" stroke="#0f172a" stroke-width="0.28" stroke-linejoin="round" stroke-linecap="round"/>');
        }
      }
      svg.push('<text x="' + (x0 + 2).toFixed(2) + '" y="' + (topY + 4.5).toFixed(2) + '" font-family="Helvetica,Arial,sans-serif" font-size="3.1" font-weight="700" fill="#0f172a">' + escapeXml(label) + '</text>');
    };

    if (report.isSixLead && report.leadsMv) {
      const rowH = gridH / 6;
      for (let l = 0; l < 6; l++) {
        drawSvgTrack(report.leadsMv[l], startSec, winSec, dataX, dataW, gridTop + l * rowH, rowH, SIX_LEAD_LABELS[l]);
      }
    } else {
      const sig = report.singleLeadMv || (report.leadsMv && report.leadsMv[0]);
      const rowH = gridH / 3;
      for (let r = 0; r < 3; r++) {
        drawSvgTrack(sig, startSec + r * winSec, winSec, dataX, dataW, gridTop + r * rowH, rowH, (report.singleLeadLabel || 'Lead I') + ' (' + (startSec + r * winSec).toFixed(0) + 's)');
      }
    }
    svg.push('</g>');
    svg.push('<text x="' + marginX.toFixed(2) + '" y="' + (H - 4.5).toFixed(2) + '" font-family="Helvetica,Arial,sans-serif" font-size="2.3" fill="#64748b">Credits: Skjld-labs/kardia-ecg-reader-macos-public, ShaneBreazeale/kardia-rs, joshuamcateer/kardiadecode · Print at 100% scale (1 sq = 1 mm).</text>');
    svg.push('</svg>\n');
    return svg.join('\n');
  }

  function renderHighDpiPngCanvas(report) {
    const pxPerMm = 8;
    const widthMm = 279.4, heightMm = 215.9;
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(widthMm * pxPerMm);
    canvas.height = Math.round(heightMm * pxPerMm);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.scale(pxPerMm, pxPerMm);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, widthMm, heightMm);

    const marginX = (widthMm - 260) * 0.5;
    const gridTop = 39, gridH = 162, calW = 10, dataW = 250, totalW = 260;

    ctx.fillStyle = '#0f172a';
    ctx.fillRect(marginX, 7, totalW, 7.5);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 3.3px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText((report.isSixLead ? 'KARDIA 6-LEAD LIMB ECG CHART (BLE M2)' : 'KARDIA SINGLE-LEAD ECG CHART (19 kHz FM)') + (report.synthetic ? ' [SYNTHETIC]' : ''), marginX + 3, 12.0);

    ctx.fillStyle = '#1e293b';
    ctx.font = '2.6px ui-monospace, SFMono-Regular, Menlo, monospace';
    const m = report.metrics;
    const mLine = (m && Number.isFinite(m.hr))
      ? ('HR: ' + Math.round(m.hr) + ' BPM | RR: ' + Math.round(m.meanRR) + ' ms | PR: ' + (m.pr || '--') + ' ms | QRS: ' + (m.qrs || '--') + ' ms | QTcB/QTcF: ' + (m.qtcB || '--') + '/' + (m.qtcF || '--') + ' ms')
      : ('Source: ' + (report.sourceLabel || 'Local'));
    ctx.fillText(mLine, marginX, 20.0);
    if (report.overview) {
      ctx.fillStyle = report.overview.severity === 'concern' ? '#b91c1c' : '#0f172a';
      ctx.font = 'bold 2.6px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      ctx.fillText('Overview: ' + report.overview.headline, marginX, 25.2);
    }
    ctx.fillStyle = '#475569';
    ctx.font = '2.4px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillText((report.paperSpeed || 25) + ' mm/s, ' + (report.gainMmPerMv || 10) + ' mm/mV  |  ' + (report.filterSummary || '') + '  |  Experimental Research Output (Not for clinical diagnosis)', marginX, 30.2);

    ctx.fillStyle = '#fffdfd';
    ctx.fillRect(marginX, gridTop, totalW, gridH);
    ctx.strokeStyle = 'rgba(225, 29, 72, 0.16)';
    ctx.lineWidth = 0.12;
    ctx.beginPath();
    for (let x = 1; x < totalW; x++) { if (x % 5 !== 0) { ctx.moveTo(marginX + x, gridTop); ctx.lineTo(marginX + x, gridTop + gridH); } }
    for (let y = 1; y < gridH; y++) { if (y % 5 !== 0) { ctx.moveTo(marginX, gridTop + y); ctx.lineTo(marginX + totalW, gridTop + y); } }
    ctx.stroke();

    ctx.strokeStyle = 'rgba(225, 29, 72, 0.38)';
    ctx.lineWidth = 0.24;
    ctx.beginPath();
    for (let x = 5; x < totalW; x += 5) { ctx.moveTo(marginX + x, gridTop); ctx.lineTo(marginX + x, gridTop + gridH); }
    for (let y = 5; y < gridH; y += 5) { ctx.moveTo(marginX, gridTop + y); ctx.lineTo(marginX + totalW, gridTop + y); }
    ctx.stroke();

    ctx.strokeStyle = '#64748b';
    ctx.lineWidth = 0.3;
    ctx.strokeRect(marginX, gridTop, totalW, gridH);

    const paperSpeed = report.paperSpeed || 25;
    const gain = report.gainMmPerMv || 10;
    const winSec = dataW / paperSpeed;
    const startSec = Number(report.focusStartSec) || 0;
    const dataX = marginX + calW;

    const strokeRow = function (samples, t0, dur, x0, wMm, topY, hMm, label) {
      const base = topY + hMm * 0.53;
      const pw = Math.min(7, paperSpeed * 0.2);
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 0.32;
      ctx.beginPath();
      ctx.moveTo(marginX + 1, base); ctx.lineTo(marginX + 2.5, base);
      ctx.lineTo(marginX + 2.5, base - gain); ctx.lineTo(marginX + 2.5 + pw, base - gain);
      ctx.lineTo(marginX + 2.5 + pw, base); ctx.lineTo(marginX + 9, base);
      ctx.stroke();

      ctx.save();
      ctx.beginPath();
      ctx.rect(x0, topY, wMm, hMm);
      ctx.clip();
      if (samples && samples.length > 1) {
        const fs = report.ecgFs;
        const i0 = Math.max(0, Math.floor(t0 * fs));
        const i1 = Math.min(samples.length - 1, Math.ceil((t0 + dur) * fs));
        ctx.beginPath();
        for (let i = i0; i <= i1; i++) {
          const x = x0 + (((i / fs) - t0) / dur) * wMm;
          const y = base - samples[i] * gain;
          if (i === i0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      ctx.restore();

      ctx.fillStyle = '#0f172a';
      ctx.font = 'bold 3.1px ui-monospace, monospace';
      ctx.fillText(label, x0 + 2, topY + 4.5);
    };

    if (report.isSixLead && report.leadsMv) {
      const rowH = gridH / 4;
      const halfWin = winSec * 0.5;
      const halfW = dataW * 0.5;
      for (let r = 0; r < 3; r++) {
        const ry = gridTop + r * rowH;
        strokeRow(report.leadsMv[r], startSec, halfWin, dataX, halfW, ry, rowH, SIX_LEAD_LABELS[r]);
        strokeRow(report.leadsMv[r + 3], startSec + halfWin, halfWin, dataX + halfW, halfW, ry, rowH, SIX_LEAD_LABELS[r + 3]);
      }
      strokeRow(report.leadsMv[1], startSec, winSec, dataX, dataW, gridTop + 3 * rowH, rowH, 'II (Rhythm)');
    } else {
      const sig = report.singleLeadMv || (report.leadsMv && report.leadsMv[0]);
      const rowH = gridH / 3;
      for (let r = 0; r < 3; r++) {
        strokeRow(sig, startSec + r * winSec, winSec, dataX, dataW, gridTop + r * rowH, rowH, (report.singleLeadLabel || 'Lead I') + ' (' + (startSec + r * winSec).toFixed(0) + 's)');
      }
    }
    return canvas;
  }

  return Object.freeze({
    PT_PER_MM: PT_PER_MM,
    PAGE_SIZES: PAGE_SIZES,
    pdfHexText: pdfHexText,
    generateVectorPdfBytes: generateVectorPdfBytes,
    generateVectorSvgString: generateVectorSvgString,
    renderHighDpiPngCanvas: renderHighDpiPngCanvas
  });
});

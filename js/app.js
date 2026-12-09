/*
 * app.js — screens, recording flow, calibration, results and export.
 */
(function () {
  'use strict';

  const CONFIG = { duration: 30, countdown: 3, liveWindow: 5, restCalSec: 5, rulerCalSec: 12 };
  const CAL_KEY = 'tremorAnalyzer.calibration.v1';
  const G = 9.80665;

  const $ = id => document.getElementById(id);
  const fx = (v, d) => (v == null || !isFinite(v)) ? '–' : Number(v).toFixed(d);

  /* ---------------- generic UI helpers ---------------- */
  function show(screen) {
    document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === screen));
    $('btn-home').classList.toggle('hidden', screen === 'screen-patient' || screen === 'screen-rec');
    window.scrollTo(0, 0);
  }
  let toastTimer = null;
  function toast(msg, ms) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2600);
  }
  let audioCtx = null;
  function beep(freq, ms) {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; g.gain.value = 0.15;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(); o.stop(audioCtx.currentTime + ms / 1000);
    } catch (e) { /* no audio */ }
  }
  let wakeLock = null;
  async function keepAwake(on) {
    try {
      if (on && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
      else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    } catch (e) { /* native side keeps the screen on */ }
  }

  /* Segmented buttons */
  document.querySelectorAll('.seg').forEach(seg => {
    seg.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      seg.querySelectorAll('button').forEach(x => x.classList.toggle('on', x === b));
      seg.classList.remove('invalid');
    });
  });
  const segValue = name => { const b = document.querySelector(`.seg[data-name="${name}"] button.on`); return b ? b.dataset.v : ''; };

  /* ---------------- calibration storage ---------------- */
  function loadCal() { try { return JSON.parse(localStorage.getItem(CAL_KEY)) || null; } catch (e) { return null; } }
  function saveCal(c) { try { localStorage.setItem(CAL_KEY, JSON.stringify(c)); } catch (e) { /* ignore */ } }
  function calScale(c) {
    if (!c || !c.rest) return 1;
    return c.rest.accScale * (c.ruler && c.ruler.applied ? c.ruler.factor : 1);
  }
  function renderCalStatus() {
    const c = loadCal(), el = $('cal-status');
    if (!c || !c.rest) {
      el.textContent = 'Not calibrated on this phone. Calibrate once before the first recording.';
      el.classList.remove('cal-ok'); return;
    }
    const d = new Date(c.rest.date);
    let txt = `Calibrated ${d.toLocaleDateString()} · gain ×${fx(c.rest.accScale, 3)}`;
    txt += c.ruler && c.ruler.applied ? ` · distance ×${fx(c.ruler.factor, 3)}` : ' · distance check not applied';
    el.textContent = txt; el.classList.add('cal-ok');
  }

  /* ---------------- patient form ---------------- */
  let patient = null;
  function readPatient() {
    const err = [];
    const name = $('p-name').value.trim(), age = $('p-age').value.trim(), hid = $('p-id').value.trim();
    const gender = segValue('gender');
    $('p-name').classList.toggle('invalid', !name); if (!name) err.push('name');
    const ageOk = age !== '' && +age >= 0 && +age <= 120;
    $('p-age').classList.toggle('invalid', !ageOk); if (!ageOk) err.push('age (0–120)');
    $('p-id').classList.toggle('invalid', !hid); if (!hid) err.push('hospital ID');
    document.querySelector('.seg[data-name="gender"]').classList.toggle('invalid', !gender); if (!gender) err.push('gender');
    if (err.length) { $('form-error').textContent = 'Please enter: ' + err.join(', ') + '.'; return null; }
    const leverTxt = $('p-lever').value.trim(), lever = +leverTxt;
    const leverOk = leverTxt === '' || (lever >= 1 && lever <= 40);
    $('p-lever').classList.toggle('invalid', !leverOk);
    if (!leverOk) { $('form-error').textContent = 'Wrist-to-phone distance must be 1–40 cm (or empty).'; return null; }
    $('form-error').textContent = '';
    return { name, age: +age, gender, hid, dx: $('p-dx').value.trim() || 'Not specified',
      hand: segValue('hand'), condition: segValue('condition'), lever: leverTxt === '' ? null : lever };
  }

  /* ---------------- sensor-backed timed capture (shared by calibration and recording) ---------------- */
  let sensorsReady = false;
  async function ensureSensors() {
    if (!sensorsReady) { await Sensors.init(); sensorsReady = true; }
    const ok = await Sensors.requestPermission();
    if (!ok) throw new Error(Sensors.mode === 'web'
      ? 'Motion sensor access was not allowed. Close the app (or Safari tab) completely, open it again and tap Allow when asked.'
      : 'Motion sensor permission was denied. Allow motion access in the phone settings.');
  }

  function samplesSince(arr, t0, t1) { return arr.filter(s => s[0] >= t0 && (t1 == null || s[0] <= t1)); }
  function lastT() {
    const b = Sensors.buffers;
    const a = b.lin.length ? b.lin : b.acc;
    return a.length ? a[a.length - 1][0] : null;
  }
  function snapshot(t0, t1) {
    const b = Sensors.buffers;
    return { acc: samplesSince(b.acc, t0, t1), lin: samplesSince(b.lin, t0, t1), gyr: samplesSince(b.gyr, t0, t1) };
  }

  /* Run sensors for `seconds` (after an optional settle time); calls onTick(fraction); resolves with samples. */
  function timedCapture(seconds, settle, onTick, isCancelled) {
    return new Promise(async (resolve, reject) => {
      try { await Sensors.start(); } catch (e) { reject(e); return; }
      const tStartWall = performance.now();
      let tRec0 = null;
      const iv = setInterval(async () => {
        const el = (performance.now() - tStartWall) / 1000;
        if (isCancelled && isCancelled()) { clearInterval(iv); await Sensors.stop(); reject(new Error('cancelled')); return; }
        if (el > settle + 1.5 && lastT() == null) {
          clearInterval(iv); await Sensors.stop();
          reject(new Error('No motion sensor data received. This device or browser may not provide an accelerometer.'));
          return;
        }
        if (el >= settle && tRec0 == null) tRec0 = lastT() != null ? lastT() : 0;
        if (tRec0 != null) {
          const f = Math.min(1, (el - settle) / seconds);
          onTick && onTick(f, el);
          // Stop once the sensor timestamps cover the full window (samples arrive slightly late)
          const covered = lastT() != null && lastT() >= tRec0 + seconds;
          if (f >= 1 && (covered || el > settle + seconds + 2)) {
            clearInterval(iv);
            await Sensors.stop();
            resolve(snapshot(tRec0, tRec0 + seconds));
          }
        } else onTick && onTick(0, el);
      }, 100);
    });
  }

  /* ---------------- calibration screen ---------------- */
  let pendingRuler = null;
  async function runRestCal() {
    const btn = $('btn-cal-rest'), box = $('cal-rest-result'), prog = $('cal-rest-progress');
    btn.disabled = true; box.classList.add('hidden'); prog.classList.remove('hidden');
    try {
      await ensureSensors();
      Sensors.setDemoScenario('rest');
      const rec = await timedCapture(CONFIG.restCalSec, 1, f => { prog.firstElementChild.style.width = (f * 100) + '%'; });
      const r = DSP.analyzeRest(rec);
      const prev = loadCal() || {};
      const cal = { rest: Object.assign({ date: Date.now(), source: Sensors.mode }, r), ruler: prev.ruler && prev.ruler.applied ? prev.ruler : null };
      saveCal(cal);
      box.className = 'result-box' + (r.stillOk ? '' : ' warn');
      box.innerHTML =
        `<b>${r.stillOk ? 'Rest calibration saved.' : 'Saved, but check the result.'}</b><br>` +
        `Gravity measured ${fx(r.gMeasured, 3)} m/s² → gain ×${fx(r.accScale, 4)}<br>` +
        `Sampling rate ${fx(r.rate, 0)} Hz · gyroscope ${r.gyroAvailable ? 'yes' : 'no'} · gravity-free acceleration ${r.fusedLinear ? 'yes' : 'no'}<br>` +
        `Noise floor ${fx(r.noiseAccRms, 4)} m/s² (≈ ${fx(r.noiseDispRmsCm * 10, 3)} mm displacement)` +
        (r.stillOk ? '' : '<br>The phone seemed to move, or the gain is far from 1. Repeat on a stable table.');
      renderCalStatus();
    } catch (e) {
      box.className = 'result-box warn'; box.textContent = e.message;
    } finally { box.classList.remove('hidden'); prog.classList.add('hidden'); btn.disabled = false; }
  }

  async function runRulerCal() {
    const btn = $('btn-cal-ruler'), box = $('cal-ruler-result'), prog = $('cal-ruler-progress');
    const known = parseFloat($('cal-known').value);
    const cal = loadCal();
    if (!cal || !cal.rest) { box.className = 'result-box warn'; box.textContent = 'Do the rest calibration (step 1) first.'; box.classList.remove('hidden'); return; }
    if (!(known >= 2 && known <= 40)) { box.className = 'result-box warn'; box.textContent = 'Enter a distance between 2 and 40 cm.'; box.classList.remove('hidden'); return; }
    btn.disabled = true; box.classList.add('hidden'); prog.classList.remove('hidden');
    try {
      await ensureSensors();
      Sensors.setDemoScenario('ruler');
      beep(880, 120);
      const rec = await timedCapture(CONFIG.rulerCalSec, 0.5, f => { prog.firstElementChild.style.width = (f * 100) + '%'; });
      beep(660, 200);
      const r = DSP.analyzeRuler(rec, cal.rest.accScale, known);
      pendingRuler = Object.assign({ knownCm: known, date: Date.now() }, r);
      // Plot the reconstructed displacement so the user can see the cycles
      const src = rec.lin.length ? rec.lin : rec.acc;
      const fs = Math.max(20, Math.min(200, Math.round(DSP.estimateRate(src.map(s => s[0])))));
      const rs = DSP.resample(src.map(s => [s[0], s[1] * cal.rest.accScale, s[2] * cal.rest.accScale, s[3] * cal.rest.accScale]), fs, src[0][0], src[src.length - 1][0]);
      const d = rs.ch.map(c => DSP.fftFilter(c, fs, 0.4, 6, 2, 0.2).map(v => v * 100));
      const pr = DSP.principalAxis(d).proj;
      const canvas = $('cal-ruler-plot'); canvas.classList.remove('hidden');
      new Plot.CanvasPlot(canvas).draw({ title: 'Reconstructed displacement', xlabel: 'Time (s)', ylabel: 'cm', symmetric: true,
        series: [{ x: Array.from(rs.t, v => v - rs.t[0]), y: pr }] });
      box.className = 'result-box' + (r.ok ? '' : ' warn');
      box.innerHTML =
        `Known distance <b>${fx(known, 1)} cm</b> · measured <b>${fx(r.measuredCm, 2)} cm</b> (median of ${r.cycles} strokes)<br>` +
        `Correction factor ×${fx(r.factor, 3)} (${fx((1 / r.factor - 1) * 100, 1)}% error before correction)` +
        (r.ok ? '' : '<br>The result is outside the expected range (too few strokes or factor far from 1). Repeat with smooth, steady strokes.') +
        `<div class="actions"><button class="primary" id="btn-ruler-apply" ${r.ok ? '' : 'disabled'}>Apply factor</button>` +
        `<button class="secondary" id="btn-ruler-skip">Don't apply</button></div>`;
      $('btn-ruler-apply').onclick = () => {
        const c = loadCal(); c.ruler = Object.assign({}, pendingRuler, { applied: true }); saveCal(c);
        renderCalStatus(); toast('Distance correction applied'); box.querySelector('.actions').remove();
      };
      $('btn-ruler-skip').onclick = () => {
        const c = loadCal(); c.ruler = null; saveCal(c); renderCalStatus();
        toast('Distance correction not applied'); box.querySelector('.actions').remove();
      };
    } catch (e) {
      box.className = 'result-box warn'; box.textContent = e.message;
    } finally { box.classList.remove('hidden'); prog.classList.add('hidden'); btn.disabled = false; }
  }

  /* ---------------- recording ---------------- */
  let cancelled = false, liveTimer = null, rafId = null, lastResult = null, lastRecording = null;
  const livePlots = {};

  function liveSamples() { const b = Sensors.buffers; return b.lin.length ? b.lin : b.acc; }

  function drawLive() {
    const scale = calScale(loadCal());
    const src = liveSamples();
    if (src.length > 2) {
      const tEnd = src[src.length - 1][0];
      let i0 = src.length - 1;
      while (i0 > 0 && src[i0][0] > tEnd - CONFIG.liveWindow) i0--;
      const seg = src.slice(i0);
      const m = [1, 2, 3].map(c => seg.reduce((s, v) => s + v[c], 0) / seg.length);
      const t = seg.map(s => s[0] - tEnd + CONFIG.liveWindow);
      livePlots.time.draw({
        title: 'Live acceleration', ylabel: 'm/s²', xmin: 0, xmax: CONFIG.liveWindow, symmetric: true, minSpan: 0.2, legend: true,
        series: ['x', 'y', 'z'].map((lab, c) => ({ x: t, y: seg.map(s => (s[c + 1] - m[c]) * scale), label: lab, width: 1.3 })),
      });
    }
    rafId = requestAnimationFrame(drawLive);
  }

  function updateLiveSpectrum() {
    const scale = calScale(loadCal());
    const sp = DSP.liveSpectrum(liveSamples(), CONFIG.liveWindow, scale);
    if (!sp) return;
    const pk = sp.peak;
    livePlots.fft.draw({
      title: `Live FFT · last ${CONFIG.liveWindow} s`, xlabel: 'Frequency (Hz)', ylabel: 'm/s²', xmin: 0, xmax: 20, zeroBase: true, minSpan: 0.05,
      series: [{ x: sp.f, y: sp.amp, fill: true }],
      markers: isFinite(pk.freq) ? [{ x: pk.freq, y: pk.amp, label: `${fx(pk.freq, 1)} Hz` }] : [],
    });
    const dsp = Array.from(sp.f, (f, k) => (f >= DSP.BAND.lo ? 100 * sp.amp[k] / Math.pow(2 * Math.PI * f, 2) : NaN));
    livePlots.disp.draw({
      title: 'Live displacement spectrum', xlabel: 'Frequency (Hz)', ylabel: 'cm', xmin: 0, xmax: 20, zeroBase: true, minSpan: 0.005,
      series: [{ x: sp.f, y: dsp, color: Plot.THEME.series[1], fill: true }],
    });
    $('live-freq').textContent = fx(pk.freq, 1);
    $('live-disp').textContent = isFinite(pk.freq) ? fx(100 * pk.amp / Math.pow(2 * Math.PI * pk.freq, 2), 2) : '–';
    $('live-rate').textContent = `${Sensors.info.name} · ${fx(sp.fs, 0)} samples/s`;
    // Rotational displacement (gyroscope): angular velocity spectrum / (2πf) = angle amplitude
    const gs = DSP.liveSpectrum(Sensors.buffers.gyr, CONFIG.liveWindow, 1);
    $('live-rot-fft').classList.toggle('hidden', !gs);
    if (gs) {
      const ang = Array.from(gs.f, (f, k) => (f >= DSP.BAND.lo ? gs.amp[k] / (2 * Math.PI * f) : NaN));
      const gp = gs.peak, gAng = isFinite(gp.freq) ? gp.amp / (2 * Math.PI * gp.freq) : NaN;
      livePlots.rot.draw({
        title: 'Live rotational displacement spectrum', xlabel: 'Frequency (Hz)', ylabel: '°', xmin: 0, xmax: 20, zeroBase: true, minSpan: 0.05,
        series: [{ x: gs.f, y: ang, color: Plot.THEME.series[3], fill: true }],
        markers: isFinite(gp.freq) ? [{ x: gp.freq, y: gAng, label: `${fx(gp.freq, 1)} Hz` }] : [],
      });
      $('live-rot').textContent = fx(gAng, 1);
    }
  }

  let liveMax = 0;
  function updateLiveMax() {
    const scale = calScale(loadCal()), src = liveSamples();
    if (src.length < 10) return;
    const seg = src.slice(-Math.min(src.length, 300));
    const m = [1, 2, 3].map(c => seg.reduce((s, v) => s + v[c], 0) / seg.length);
    for (const s of seg.slice(-30)) {
      const a = Math.hypot(s[1] - m[0], s[2] - m[1], s[3] - m[2]) * scale;
      if (a > liveMax) liveMax = a;
    }
    $('live-acc').textContent = fx(liveMax, 2);
  }

  async function startRecording() {
    const p = readPatient();
    if (!p) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    const cal = loadCal();
    if (!cal || !cal.rest) {
      toast('Please calibrate this phone first (rest calibration).', 3500);
      openCalibration(); return;
    }
    patient = p;
    try { await ensureSensors(); } catch (e) { toast(e.message, 4000); return; }
    show('screen-rec');
    $('rec-patient').textContent = `${p.name} · ${p.hid} · ${p.hand} hand · ${p.condition}`;
    ['live-freq', 'live-acc', 'live-disp', 'live-rot'].forEach(id => $(id).textContent = '–');
    $('rec-progress').style.width = '0%';
    livePlots.time = new Plot.CanvasPlot($('live-time'));
    livePlots.fft = new Plot.CanvasPlot($('live-fft'));
    livePlots.disp = new Plot.CanvasPlot($('live-disp-fft'));
    $('live-rot-fft').classList.remove('hidden');
    livePlots.rot = new Plot.CanvasPlot($('live-rot-fft'));
    cancelled = false; liveMax = 0;
    Sensors.setDemoScenario('tremor');
    keepAwake(true);
    rafId = requestAnimationFrame(drawLive);
    liveTimer = setInterval(() => { updateLiveSpectrum(); updateLiveMax(); }, 300);
    let lastCount = null, recording = false;
    try {
      const rec = await timedCapture(CONFIG.duration, CONFIG.countdown, (f, el) => {
        if (el < CONFIG.countdown) {
          const n = Math.ceil(CONFIG.countdown - el);
          $('rec-status').textContent = 'Get ready…'; $('rec-timer').textContent = n;
          if (n !== lastCount) { beep(660, 90); lastCount = n; }
        } else {
          if (!recording) { recording = true; liveMax = 0; beep(990, 220); $('rec-status').textContent = 'Recording – hold still'; }
          $('rec-timer').textContent = Math.max(0, Math.ceil(CONFIG.duration * (1 - f)));
          $('rec-progress').style.width = (f * 100) + '%';
        }
      }, () => cancelled);
      beep(660, 150); setTimeout(() => beep(990, 300), 180);
      stopLive();
      lastRecording = rec;
      lastResult = DSP.analyze(rec, { accScale: calScale(loadCal()) }, { leverCm: patient.lever });
      lastResult.when = new Date();
      lastResult.cal = loadCal();
      lastResult.sensor = Sensors.info.name;
      renderResults();
    } catch (e) {
      stopLive();
      if (e.message !== 'cancelled') toast(e.message, 4500);
      show('screen-patient');
    }
  }

  function stopLive() {
    clearInterval(liveTimer); liveTimer = null;
    if (rafId) cancelAnimationFrame(rafId); rafId = null;
    keepAwake(false);
  }

  /* ---------------- results ---------------- */
  function qualityNotes(r) {
    const notes = [], cal = r.cal;
    if (!r.usedFusedLinear) notes.push('This phone did not provide gravity-free acceleration; hand rotation may add to the measured acceleration.');
    if (r.fs < 50) notes.push(`Low sampling rate (${fx(r.fs, 0)} Hz); frequencies above ${fx(r.fs * 0.45, 0)} Hz are not measured.`);
    if (cal && cal.rest && r.disp.rmsCm < 3 * cal.rest.noiseDispRmsCm) notes.push('Tremor displacement is close to the sensor noise floor; no clear tremor detected.');
    if (r.acc.concentration < 0.3) notes.push('Energy is spread over many frequencies (no dominant tremor peak). Interpret the peak frequency with caution.');
    if (!(cal && cal.ruler && cal.ruler.applied)) notes.push('Distance calibration not applied; displacement relies on the gravity-calibrated accelerometer only.');
    return notes;
  }

  function measurementRows(r) {
    const rows = [
      ['sec', 'Tremor'],
      ['Dominant frequency', `${fx(r.peakFreq, 2)} Hz`],
      ['Peak concentration (±1 Hz / total)', `${fx(r.acc.concentration * 100, 0)} %`],
      ['sec', 'Displacement'],
      ['Amplitude at peak (0-peak)', `${fx(r.disp.peakAmpCm, 3)} cm`],
      ['Peak-to-peak at peak frequency', `${fx(r.disp.peakToPeakCm, 3)} cm`],
      ['RMS displacement (tremor band)', `${fx(r.disp.rmsCm, 3)} cm`],
      ['Maximum excursion (1st–99th pct, main axis)', `${fx(r.disp.maxPeakToPeakCm, 3)} cm`],
      ['sec', 'Acceleration'],
      ['Maximum acceleration', `${fx(r.acc.maxMag, 3)} m/s² (${fx(r.acc.maxMag / G, 3)} g)`],
      ['Amplitude at peak (0-peak)', `${fx(r.acc.peakAmp, 3)} m/s²`],
      ['RMS acceleration (tremor band)', `${fx(r.acc.rms, 3)} m/s²`],
    ];
    if (r.gyro) {
      const gy = r.gyro;
      rows.push(
        ['sec', 'Rotational (angular) displacement – gyroscope'],
        ['Dominant frequency', `${fx(gy.peakFreq, 2)} Hz`],
        ['Angular displacement amplitude (0-peak)', `${fx(gy.angleAmpDeg, 2)} °`],
        ['Angular displacement peak-to-peak', `${fx(gy.anglePeakToPeakDeg, 2)} °`],
        ['RMS angular displacement (tremor band)', `${fx(gy.angleRmsDeg, 2)} °`],
        ['Maximum angular excursion (1st–99th pct)', `${fx(gy.angleMaxPeakToPeakDeg, 2)} °`],
        ['Main rotation axis', `${gy.mainAxis} (${fx(gy.mainAxisShare * 100, 0)} %)`]);
      if (gy.leverCm) rows.push(
        [`Arc displacement at ${fx(gy.leverCm, 1)} cm (0-peak)`, `${fx(gy.arcAmpCm, 3)} cm`],
        [`Arc displacement at ${fx(gy.leverCm, 1)} cm (peak-to-peak)`, `${fx(gy.arcPeakToPeakCm, 3)} cm`]);
      rows.push(
        ['Angular velocity amplitude', `${fx(gy.peakAmp, 2)} °/s`],
        ['RMS angular velocity', `${fx(gy.rms, 2)} °/s`]);
    }
    const cal = r.cal || {};
    rows.push(
      ['sec', 'Recording'],
      ['Duration', `${fx(r.duration, 1)} s`],
      ['Sampling rate (analysed / raw)', `${fx(r.fs, 0)} / ${fx(r.rawRate, 1)} Hz`],
      ['Sensors', r.sensor + (r.gyro ? ' · accel + gyro' : ' · accel only')],
      ['Analysis band', `${fx(r.band.lo, 1)}–${fx(r.band.hi, 1)} Hz`],
      ['Gain calibration', cal.rest ? `×${fx(cal.rest.accScale, 4)} (${new Date(cal.rest.date).toLocaleDateString()})` : 'none'],
      ['Distance calibration', cal.ruler && cal.ruler.applied ? `×${fx(cal.ruler.factor, 3)} (${fx(cal.ruler.knownCm, 1)} cm ruler)` : 'not applied']);
    return rows;
  }

  function plotConfigs(r) {
    const s = r.series, pk = r.peakFreq;
    const kpk = s.f.findIndex(f => f >= pk);
    const peakAcc = kpk > 0 ? Math.max(s.accSpec[kpk - 1], s.accSpec[kpk]) : NaN;
    const peakDisp = kpk > 0 ? Math.max(s.dispSpecCm[kpk - 1], s.dispSpecCm[kpk]) : NaN;
    const cfg = {
      accSpec: { title: 'Acceleration amplitude vs frequency (FFT)', xlabel: 'Frequency (Hz)', ylabel: 'm/s²', xmin: 0, xmax: 20, zeroBase: true, minSpan: 0.02,
        series: [{ x: s.f, y: s.accSpec, fill: true }], markers: [{ x: pk, y: peakAcc, label: `${fx(pk, 2)} Hz` }] },
      dispSpec: { title: 'Displacement vs frequency', xlabel: 'Frequency (Hz)', ylabel: 'cm', xmin: 0, xmax: 20, zeroBase: true, minSpan: 0.002,
        series: [{ x: s.f, y: s.dispSpecCm, color: Plot.THEME.series[1], fill: true }],
        markers: [{ x: pk, y: peakDisp, label: `${fx(pk, 2)} Hz · ${fx(r.disp.peakAmpCm, 2)} cm` }] },
      accTime: { title: 'Tremor acceleration (main axis, band-passed)', xlabel: 'Time (s)', ylabel: 'm/s²', symmetric: true, minSpan: 0.05,
        series: [{ x: s.t, y: s.accAxis, width: 1 }] },
      dispTime: { title: 'Tremor displacement (main axis, double-integrated)', xlabel: 'Time (s)', ylabel: 'cm', symmetric: true, minSpan: 0.005,
        series: [{ x: s.t, y: s.dispAxis, width: 1, color: Plot.THEME.series[1] }] },
    };
    if (r.gyro) {
      const gy = r.gyro, gk = gy.f.findIndex(f => f >= gy.peakFreq);
      const gPeak = gk > 0 ? Math.max(gy.angSpecDeg[gk - 1], gy.angSpecDeg[gk]) : NaN;
      const arc = gy.leverCm ? ` (${fx(gy.arcAmpCm, 2)} cm)` : '';
      cfg.rotSpec = { title: 'Rotational displacement vs frequency', xlabel: 'Frequency (Hz)', ylabel: '°', xmin: 0, xmax: 20, zeroBase: true, minSpan: 0.05,
        series: [{ x: gy.f, y: gy.angSpecDeg, color: Plot.THEME.series[3], fill: true }],
        markers: [{ x: gy.peakFreq, y: gPeak, label: `${fx(gy.peakFreq, 2)} Hz · ${fx(gy.angleAmpDeg, 2)}°${arc}` }] };
      cfg.rotTime = { title: 'Rotational displacement (main axis, integrated gyro)', xlabel: 'Time (s)', ylabel: '°', symmetric: true, minSpan: 0.05,
        series: [{ x: s.t, y: gy.angAxis, width: 1, color: Plot.THEME.series[3] }] };
    }
    return cfg;
  }

  function renderResults() {
    const r = lastResult, p = patient;
    show('screen-res');
    $('res-title').textContent = 'Results';
    $('res-patient').textContent = `${p.name} · ${p.age} y · ${p.gender} · ID ${p.hid} · ${p.dx} · ${p.hand} hand, ${p.condition} · ${r.when.toLocaleString()}`;
    const tiles = [
      ['Dominant frequency', fx(r.peakFreq, 2), 'Hz', ''],
      ['Displacement amplitude', fx(r.disp.peakAmpCm, 2), 'cm', `peak-to-peak ${fx(r.disp.peakToPeakCm, 2)} cm`],
      ['Maximum acceleration', fx(r.acc.maxMag, 2), 'm/s²', `${fx(r.acc.maxMag / G, 3)} g`],
      ['RMS displacement', fx(r.disp.rmsCm, 3), 'cm', 'tremor band'],
    ];
    if (r.gyro) {
      const gy = r.gyro;
      tiles.push(['Rotational displacement', fx(gy.angleAmpDeg, 2), '°', `peak-to-peak ${fx(gy.anglePeakToPeakDeg, 2)}° at ${fx(gy.peakFreq, 1)} Hz`]);
      tiles.push(gy.leverCm
        ? ['Rotational arc displacement', fx(gy.arcAmpCm, 2), 'cm', `p-p ${fx(gy.arcPeakToPeakCm, 2)} cm at ${fx(gy.leverCm, 0)} cm from wrist`]
        : ['Angular velocity', fx(gy.peakAmp, 1), '°/s', 'enter wrist–phone distance for cm']);
    }
    $('res-tiles').innerHTML = tiles.map(t => `<div class="tile"><div class="k">${t[0]}</div><div class="v">${t[1]}<small>${t[2]}</small></div>${t[3] ? `<div class="s">${t[3]}</div>` : ''}</div>`).join('');
    $('res-notes').innerHTML = qualityNotes(r).map(n => `<div class="note">${n}</div>`).join('');
    $('res-table').innerHTML = measurementRows(r).map(row => row[0] === 'sec'
      ? `<tr class="sec"><td colspan="2">${row[1]}</td></tr>` : `<tr><td>${row[0]}</td><td>${row[1]}</td></tr>`).join('');
    $('save-msg').textContent = '';
    requestAnimationFrame(() => {
      const c = plotConfigs(r);
      new Plot.CanvasPlot($('res-acc-spec')).draw(c.accSpec);
      new Plot.CanvasPlot($('res-disp-spec')).draw(c.dispSpec);
      new Plot.CanvasPlot($('res-acc-time')).draw(c.accTime);
      new Plot.CanvasPlot($('res-disp-time')).draw(c.dispTime);
      ['rot-spec', 'rot-time'].forEach(id => $('res-' + id).classList.toggle('hidden', !c.rotSpec));
      if (c.rotSpec) {
        new Plot.CanvasPlot($('res-rot-spec')).draw(c.rotSpec);
        new Plot.CanvasPlot($('res-rot-time')).draw(c.rotTime);
      }
    });
  }

  /* ---------------- report image + CSV ---------------- */
  function buildReportPng() {
    const r = lastResult, p = patient, W = 1240, M = 48;
    const rows = measurementRows(r), notes = qualityNotes(r), cfg = plotConfigs(r);
    const plots = [cfg.accSpec, cfg.dispSpec, cfg.accTime, cfg.dispTime].concat(cfg.rotSpec ? [cfg.rotSpec, cfg.rotTime] : []);
    const plotH = 300, colW = (W - 2 * M - 20) / 2;
    const tableH = rows.length * 26 + 20;
    const H = 150 + 130 + tableH + notes.length * 26 + Math.ceil(plots.length / 2) * (plotH + 20) + 110;
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const ctx = c.getContext('2d'), F = Plot.THEME.font;
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#0f7c8c'; ctx.fillRect(0, 0, W, 110);
    ctx.fillStyle = '#fff'; ctx.font = `700 40px ${F}`; ctx.textBaseline = 'middle';
    ctx.fillText('Tremor Assessment Report', M, 50);
    ctx.font = `20px ${F}`; ctx.fillText(r.when.toLocaleString(), M, 88);
    let y = 150;
    ctx.fillStyle = '#1d2a31'; ctx.textBaseline = 'alphabetic';
    const info = [['Name', p.name], ['Age / gender', `${p.age} y / ${p.gender}`], ['Hospital ID', p.hid],
      ['Suspected diagnosis', p.dx], ['Hand / condition', `${p.hand} / ${p.condition}`],
      ['Recording', `${fx(r.duration, 0)} s at ${fx(r.fs, 0)} Hz` + (p.lever ? ` · wrist–phone ${fx(p.lever, 1)} cm` : '')]];
    info.forEach((kv, i) => {
      const x = M + (i % 2) * (W / 2 - M / 2), yy = y + Math.floor(i / 2) * 36;
      ctx.font = `18px ${F}`; ctx.fillStyle = '#5f6d74'; ctx.fillText(kv[0], x, yy);
      ctx.font = `600 20px ${F}`; ctx.fillStyle = '#1d2a31'; ctx.fillText(kv[1], x + 210, yy);
    });
    y += 3 * 36 + 20;
    rows.forEach(row => {
      if (row[0] === 'sec') {
        y += 8; ctx.font = `700 19px ${F}`; ctx.fillStyle = '#0f7c8c'; ctx.fillText(row[1], M, y); y += 22; return;
      }
      ctx.font = `18px ${F}`; ctx.fillStyle = '#4a565d'; ctx.fillText(row[0], M + 14, y);
      ctx.font = `600 18px ${F}`; ctx.fillStyle = '#1d2a31'; ctx.textAlign = 'right'; ctx.fillText(row[1], W - M, y); ctx.textAlign = 'left';
      y += 24;
    });
    y += 10;
    notes.forEach(n => { ctx.font = `16px ${F}`; ctx.fillStyle = '#7a5300'; ctx.fillText('• ' + n, M, y); y += 26; });
    y += 10;
    plots.forEach((pc, i) => {
      const x = M + (i % 2) * (colW + 20), yy = y + Math.floor(i / 2) * (plotH + 20);
      ctx.save(); ctx.strokeStyle = '#dde4e7'; ctx.strokeRect(x - 0.5, yy - 0.5, colW + 1, plotH + 1);
      ctx.scale(1.6, 1.6);                                   // larger text in the exported image
      Plot.drawPlot(ctx, x / 1.6, yy / 1.6, colW / 1.6, plotH / 1.6, pc);
      ctx.restore();
    });
    y += Math.ceil(plots.length / 2) * (plotH + 20) + 24;
    ctx.font = `15px ${F}`; ctx.fillStyle = '#5f6d74';
    [`Displacement obtained by frequency-domain double integration of gravity-free acceleration (band ${fx(r.band.lo, 1)}–${fx(r.band.hi, 0)} Hz).`,
     'Amplitudes are equivalent sinusoid amplitudes within ±1 Hz of the dominant frequency. Rotation: gyroscope integrated once; arc = angle (rad) × distance.',
     'Generated by Tremor Analyzer (research tool, not a certified medical device).'].forEach((line, i) => ctx.fillText(line, M, y + i * 22));
    y += 3 * 22 + 20;
    const out = document.createElement('canvas'); out.width = W; out.height = Math.min(H, y);
    out.getContext('2d').drawImage(c, 0, 0);
    return out.toDataURL('image/png').split(',')[1];
  }

  function buildCsv() {
    const r = lastResult, p = patient, rec = lastRecording, scale = calScale(r.cal);
    const src = rec.lin.length ? rec.lin : rec.acc;
    const t0 = src[0][0], t1 = src[src.length - 1][0], fs = r.fs;
    const lin = DSP.resample(src, fs, t0, t1), acc = DSP.resample(rec.acc.length ? rec.acc : src, fs, t0, t1);
    const gyr = rec.gyr.length ? DSP.resample(rec.gyr, fs, t0, t1) : null;
    const esc = v => `"${String(v).replace(/"/g, '""')}"`;
    const lines = [
      `# Tremor Analyzer recording`, `# Date,${esc(r.when.toISOString())}`,
      `# Name,${esc(p.name)}`, `# Age,${p.age}`, `# Gender,${esc(p.gender)}`, `# Hospital ID,${esc(p.hid)}`,
      `# Suspected diagnosis,${esc(p.dx)}`, `# Hand,${p.hand}`, `# Condition,${p.condition}`,
      `# Wrist to phone centre (cm),${p.lever == null ? '' : p.lever}`,
      `# Sensor,${esc(r.sensor)}`, `# Sampling rate (Hz),${fs}`, `# Acceleration scale applied,${scale.toFixed(5)}`,
    ];
    measurementRows(r).forEach(row => { if (row[0] !== 'sec') lines.push(`# ${row[0]},${esc(row[1])}`); });
    lines.push('t_s,lin_x_ms2,lin_y_ms2,lin_z_ms2,acc_x_ms2,acc_y_ms2,acc_z_ms2,gyr_x_dps,gyr_y_dps,gyr_z_dps,disp_main_axis_cm,rot_main_axis_deg');
    const ang = r.gyro ? r.gyro.angAxis : null;
    for (let i = 0; i < lin.t.length; i++) {
      const row = [(lin.t[i] - t0).toFixed(4)];
      for (let c = 0; c < 3; c++) row.push((lin.ch[c][i] * scale).toFixed(5));
      for (let c = 0; c < 3; c++) row.push((acc.ch[c][i] * scale).toFixed(5));
      for (let c = 0; c < 3; c++) row.push(gyr ? gyr.ch[c][i].toFixed(4) : '');
      row.push(r.series.dispAxis[i] != null ? r.series.dispAxis[i].toFixed(5) : '');
      row.push(ang && ang[i] != null ? ang[i].toFixed(4) : '');
      lines.push(row.join(','));
    }
    return lines.join('\n');
  }

  function baseName() {
    const d = lastResult.when, z = n => String(n).padStart(2, '0');
    const id = (patient.hid || 'patient').replace(/[^A-Za-z0-9_-]+/g, '_');
    return `Tremor_${id}_${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}`;
  }

  /* Native plugin proxies (calls go straight to the Android/iOS implementation). */
  const pluginCache = {};
  function capPlugin(name) {
    if (pluginCache[name]) return pluginCache[name];
    const C = window.Capacitor;
    if (!C) return null;
    pluginCache[name] = C.registerPlugin ? C.registerPlugin(name) : (C.Plugins && C.Plugins[name]);
    return pluginCache[name];
  }

  async function saveAndShare(name, data, mime, isText) {
    const C = window.Capacitor;
    const native = C && C.isNativePlatform && C.isNativePlatform();
    if (native) {
      const Filesystem = capPlugin('Filesystem');
      const Share = capPlugin('Share');
      const opts = { path: name, data, directory: 'CACHE' };
      if (isText) opts.encoding = 'utf8';
      const w = await Filesystem.writeFile(opts);
      let savedMsg = '';
      try {
        const d = Object.assign({}, opts, { path: 'TremorAnalyzer/' + name, directory: 'DOCUMENTS', recursive: true });
        await Filesystem.writeFile(d);
        savedMsg = `Saved to Documents/TremorAnalyzer/${name}. `;
      } catch (e) { /* app storage only */ }
      $('save-msg').textContent = savedMsg;
      try { await Share.share({ title: name, files: [w.uri] }); } catch (e) { /* user closed the share sheet */ }
    } else {
      const blob = isText ? new Blob([data], { type: mime })
        : new Blob([Uint8Array.from(atob(data), ch => ch.charCodeAt(0))], { type: mime });
      // Phones (iPhone web app especially): open the share sheet (Save to Files, Mail, WhatsApp, ...).
      // Called without an await before it, so it still counts as part of the tap.
      const file = typeof File === 'function' ? new File([blob], name, { type: mime }) : null;
      if (file && navigator.canShare && navigator.share && /Android|iPhone|iPad|iPod|Macintosh/.test(navigator.userAgent)
          && navigator.maxTouchPoints > 0 && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: name });
          $('save-msg').textContent = `Shared ${name}`;
          return;
        } catch (e) {
          if (e && e.name === 'AbortError') return;          // user closed the share sheet
          console.warn('share failed, downloading instead', e);
        }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      $('save-msg').textContent = `Downloaded ${name}`;
    }
  }

  /* ---------------- wiring ---------------- */
  function openCalibration() {
    show('screen-cal');
    ['cal-rest-result', 'cal-ruler-result', 'cal-ruler-plot'].forEach(id => $(id).classList.add('hidden'));
  }

  // primePermission() must run synchronously in the tap handler (iOS motion permission)
  $('btn-start').onclick = () => { Sensors.primePermission(); startRecording(); };
  $('btn-calibrate').onclick = openCalibration;
  $('btn-cal-rest').onclick = () => { Sensors.primePermission(); runRestCal(); };
  $('btn-cal-ruler').onclick = () => { Sensors.primePermission(); runRulerCal(); };
  $('btn-cal-done').onclick = () => { renderCalStatus(); show('screen-patient'); };
  $('btn-home').onclick = () => { renderCalStatus(); show('screen-patient'); };
  $('btn-cancel').onclick = () => { cancelled = true; };
  $('btn-repeat').onclick = () => { Sensors.primePermission(); show('screen-patient'); startRecording(); };
  $('btn-new').onclick = () => {
    $('patient-form').reset();
    document.querySelectorAll('.seg[data-name="gender"] button').forEach(b => b.classList.remove('on'));
    patient = null; lastResult = null; show('screen-patient');
  };
  $('btn-share').onclick = async () => {
    try { await saveAndShare(baseName() + '.png', buildReportPng(), 'image/png', false); }
    catch (e) { toast('Could not save report: ' + e.message, 4000); }
  };
  $('btn-csv').onclick = async () => {
    try { await saveAndShare(baseName() + '.csv', buildCsv(), 'text/csv', true); }
    catch (e) { toast('Could not export data: ' + e.message, 4000); }
  };

  /* ---------------- installable web app (iPhone / browser) ---------------- */
  (function setupWebApp() {
    const C = window.Capacitor;
    if (C && C.isNativePlatform && C.isNativePlatform()) { $('android-link').classList.add('hidden'); return; }   // native app
    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
      navigator.serviceWorker.register('sw.js').catch(e => console.warn('service worker', e));
    }
    const ua = navigator.userAgent;
    const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
    let dismissed = false;
    try { dismissed = localStorage.getItem('tremorAnalyzer.installHintHidden') === '1'; } catch (e) { /* private mode */ }
    if ((isIOS || /[?&]installhint=1/.test(location.search)) && !standalone && !dismissed) {
      $('install-hint').classList.remove('hidden');
    }
    $('btn-hint-close').onclick = () => {
      $('install-hint').classList.add('hidden');
      try { localStorage.setItem('tremorAnalyzer.installHintHidden', '1'); } catch (e) { /* ignore */ }
    };
  })();

  renderCalStatus();
  if (Sensors.isDemo()) window.__tremorDebug = { buildReportPng, buildCsv };
  if (Sensors.isDemo()) toast('Demo mode: simulated sensor data', 3500);
})();

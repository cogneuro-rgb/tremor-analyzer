/*
 * dsp.js — signal processing for the Tremor Analyzer.
 *
 * Everything is done in the frequency domain with zero-phase FFT filters:
 *   acceleration  --(band-pass)-->  tremor acceleration
 *   acceleration  --(divide by -(2*pi*f)^2 in band)-->  displacement
 * Dividing the spectrum by -(2*pi*f)^2 is exactly a double integration
 * of the signal, but without the drift that time-domain double integration
 * accumulates from sensor offset and noise.
 *
 * Works in the browser (window.DSP) and in Node (module.exports) for tests.
 */
(function (root) {
  'use strict';

  const TWO_PI = 2 * Math.PI;

  function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

  /* In-place iterative radix-2 complex FFT. re/im length must be a power of 2. */
  function fft(re, im, inverse) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {           // bit reversal
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (inverse ? TWO_PI : -TWO_PI) / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      const half = len >> 1;
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < half; k++) {
          const a = i + k, b = a + half;
          const tr = re[b] * cr - im[b] * ci;
          const ti = re[b] * ci + im[b] * cr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr; cr = ncr;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  function mean(x) { let s = 0; for (let i = 0; i < x.length; i++) s += x[i]; return x.length ? s / x.length : 0; }
  function rms(x) { let s = 0; for (let i = 0; i < x.length; i++) s += x[i] * x[i]; return x.length ? Math.sqrt(s / x.length) : 0; }
  /* RMS ignoring the tapered ends left by fftFilter (Tukey 10%). */
  function rmsInterior(x) {
    const m = Math.ceil(0.06 * x.length);
    let s = 0, c = 0;
    for (let i = m; i < x.length - m; i++) { s += x[i] * x[i]; c++; }
    return c ? Math.sqrt(s / c) : 0;
  }
  function median(arr) {
    if (!arr.length) return NaN;
    const a = Array.from(arr).sort((p, q) => p - q), m = a.length >> 1;
    return a.length % 2 ? a[m] : 0.5 * (a[m - 1] + a[m]);
  }
  function percentile(arr, p) {
    if (!arr.length) return NaN;
    const a = Array.from(arr).sort((u, v) => u - v);
    const idx = (p / 100) * (a.length - 1), lo = Math.floor(idx), hi = Math.ceil(idx);
    return a[lo] + (a[hi] - a[lo]) * (idx - lo);
  }

  /* Remove the least-squares straight line. */
  function detrend(x) {
    const n = x.length, out = new Float64Array(n);
    if (n < 2) { out.set(x); return out; }
    let st = 0, sx = 0, stt = 0, stx = 0;
    for (let i = 0; i < n; i++) { st += i; sx += x[i]; stt += i * i; stx += i * x[i]; }
    const den = n * stt - st * st;
    const b = den ? (n * stx - st * sx) / den : 0, a = (sx - b * st) / n;
    for (let i = 0; i < n; i++) out[i] = x[i] - (a + b * i);
    return out;
  }

  function hann(n) {
    const w = new Float64Array(n);
    if (n === 1) { w[0] = 1; return w; }
    for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(TWO_PI * i / (n - 1));
    return w;
  }

  /* Tukey (tapered cosine) window, alpha = tapered fraction. */
  function tukey(n, alpha) {
    const w = new Float64Array(n).fill(1);
    const m = Math.floor(alpha * (n - 1) / 2);
    for (let i = 0; i < m; i++) {
      const v = 0.5 * (1 - Math.cos(Math.PI * i / m));
      w[i] = v; w[n - 1 - i] = v;
    }
    return w;
  }

  /* Median sampling interval -> sampling rate. */
  function estimateRate(t) {
    if (t.length < 3) return NaN;
    const d = [];
    for (let i = 1; i < t.length; i++) { const dt = t[i] - t[i - 1]; if (dt > 0) d.push(dt); }
    return 1 / median(d);
  }

  /*
   * Linear-interpolate irregular samples onto a uniform grid.
   * samples: array of [t, x, y, z]; returns {fs, t:Float64Array, ch:[x,y,z]}.
   */
  function resample(samples, fs, tStart, tEnd) {
    const n = Math.max(0, Math.floor((tEnd - tStart) * fs) + 1);
    const t = new Float64Array(n), ch = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
    if (!samples.length || n === 0) return { fs, t, ch };
    let j = 0;
    for (let i = 0; i < n; i++) {
      const ti = tStart + i / fs;
      t[i] = ti;
      while (j < samples.length - 2 && samples[j + 1][0] < ti) j++;
      const L = samples.length - 1;
      const s0 = samples[j], s1 = samples[Math.min(j + 1, L)];
      const sm = samples[Math.max(j - 1, 0)], s2 = samples[Math.min(j + 2, L)];
      const span = s1[0] - s0[0];
      let a = span > 0 ? (ti - s0[0]) / span : 0;
      a = Math.max(0, Math.min(1, a));
      // Catmull-Rom with non-uniform spacing correction of the tangents
      const dm = s0[0] - sm[0], d2 = s2[0] - s1[0];
      const a2 = a * a, a3 = a2 * a;
      const h00 = 2 * a3 - 3 * a2 + 1, h10 = a3 - 2 * a2 + a, h01 = -2 * a3 + 3 * a2, h11 = a3 - a2;
      for (let c = 0; c < 3; c++) {
        const p0 = s0[c + 1], p1 = s1[c + 1];
        const m0 = (dm > 0 && span > 0) ? (p1 - sm[c + 1]) / (span + dm) * span : (p1 - p0);
        const m1 = (d2 > 0 && span > 0) ? (s2[c + 1] - p0) / (span + d2) * span : (p1 - p0);
        ch[c][i] = h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1;
      }
    }
    return { fs, t, ch };
  }

  /*
   * Single-sided amplitude spectrum with a Hann window, scaled so that a
   * sinusoid of amplitude A produces a peak of height A.
   */
  function amplitudeSpectrum(x, fs, nfft) {
    const n = x.length;
    nfft = nfft || nextPow2(n);
    const w = hann(n), xd = detrend(x);
    const re = new Float64Array(nfft), im = new Float64Array(nfft);
    let sw = 0;
    for (let i = 0; i < n; i++) { re[i] = xd[i] * w[i]; sw += w[i]; }
    fft(re, im, false);
    const nb = (nfft >> 1) + 1, f = new Float64Array(nb), amp = new Float64Array(nb);
    for (let k = 0; k < nb; k++) {
      f[k] = k * fs / nfft;
      const mag = Math.hypot(re[k], im[k]) / sw;
      amp[k] = (k === 0 || k === nfft / 2) ? mag : 2 * mag;
    }
    return { f, amp };
  }

  /* Orientation-independent spectrum of a 3-axis signal: sqrt(sum of axis amplitude^2). */
  function vectorSpectrum(ch, fs, nfft) {
    const parts = ch.map(c => amplitudeSpectrum(c, fs, nfft));
    const f = parts[0].f, amp = new Float64Array(f.length);
    for (let k = 0; k < f.length; k++) {
      let s = 0;
      for (const p of parts) s += p.amp[k] * p.amp[k];
      amp[k] = Math.sqrt(s);
    }
    return { f, amp };
  }

  /* Smooth (raised-cosine) pass-band gain: 0 below f1-taper, 1 from f1 to f2, 0 above f2+taper. */
  function bandGain(f, f1, f2, taper) {
    if (f < f1 - taper || f > f2 + taper) return 0;
    if (f < f1) return 0.5 * (1 - Math.cos(Math.PI * (f - (f1 - taper)) / taper));
    if (f > f2) return 0.5 * (1 + Math.cos(Math.PI * (f - f2) / taper));
    return 1;
  }

  /*
   * Zero-phase band-pass and optional integration in the frequency domain.
   * order 0 -> band-passed signal (same units)
   * order 1 -> single integral (e.g. velocity, angle)
   * order 2 -> double integral (e.g. displacement from acceleration)
   */
  function fftFilter(x, fs, f1, f2, order, taper) {
    const n = x.length;
    taper = taper == null ? Math.min(0.5, f1 * 0.5) : taper;
    const nfft = nextPow2(2 * n);
    const xd = detrend(x), w = tukey(n, 0.1);
    const re = new Float64Array(nfft), im = new Float64Array(nfft);
    for (let i = 0; i < n; i++) re[i] = xd[i] * w[i];
    fft(re, im, false);
    for (let k = 0; k < nfft; k++) {
      const kk = k <= nfft / 2 ? k : k - nfft;            // signed frequency index
      const f = kk * fs / nfft, af = Math.abs(f);
      let g = bandGain(af, f1, f2, taper);
      if (g === 0 || af === 0) { re[k] = 0; im[k] = 0; continue; }
      const wv = TWO_PI * f;
      let r = re[k] * g, i = im[k] * g;
      if (order === 1) {                                    // X / (j w)
        const nr = i / wv, ni = -r / wv; r = nr; i = ni;
      } else if (order === 2) {                             // X / (-(w^2))
        r = -r / (wv * wv); i = -i / (wv * wv);
      }
      re[k] = r; im[k] = i;
    }
    fft(re, im, true);
    return re.slice(0, n);
  }

  /* Highest peak of amp within [fmin, fmax], refined by parabolic interpolation. */
  function findPeak(f, amp, fmin, fmax) {
    let best = -1;
    for (let k = 1; k < f.length - 1; k++) {
      if (f[k] < fmin || f[k] > fmax) continue;
      if (best < 0 || amp[k] > amp[best]) best = k;
    }
    if (best < 0) return { freq: NaN, amp: NaN, idx: -1 };
    const a = amp[best - 1], b = amp[best], c = amp[best + 1];
    const den = a - 2 * b + c;
    const p = den !== 0 ? 0.5 * (a - c) / den : 0;
    const df = f[1] - f[0];
    return { freq: f[best] + p * df, amp: b - 0.25 * (a - c) * p, idx: best };
  }

  /* Principal direction (largest variance) of a 3-axis signal via power iteration. */
  function principalAxis(ch) {
    const n = ch[0].length, C = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    const m = ch.map(mean);
    for (let i = 0; i < n; i++)
      for (let a = 0; a < 3; a++)
        for (let b = 0; b < 3; b++) C[a][b] += (ch[a][i] - m[a]) * (ch[b][i] - m[b]);
    let v = [1, 1, 1];
    for (let it = 0; it < 100; it++) {
      const nv = [0, 1, 2].map(a => C[a][0] * v[0] + C[a][1] * v[1] + C[a][2] * v[2]);
      const nn = Math.hypot(nv[0], nv[1], nv[2]) || 1;
      v = nv.map(q => q / nn);
    }
    const proj = new Float64Array(n);
    for (let i = 0; i < n; i++) proj[i] = (ch[0][i] - m[0]) * v[0] + (ch[1][i] - m[1]) * v[1] + (ch[2][i] - m[2]) * v[2];
    return { axis: v, proj };
  }

  /* Median peak-to-peak excursion over complete cycles (between upward zero crossings). */
  function cyclePeakToPeak(x) {
    const xm = mean(x), cross = [];
    for (let i = 1; i < x.length; i++) if (x[i - 1] - xm < 0 && x[i] - xm >= 0) cross.push(i);
    const pp = [];
    for (let c = 1; c < cross.length; c++) {
      let lo = Infinity, hi = -Infinity;
      for (let i = cross[c - 1]; i < cross[c]; i++) { if (x[i] < lo) lo = x[i]; if (x[i] > hi) hi = x[i]; }
      pp.push(hi - lo);
    }
    return { median: median(pp), cycles: pp.length };
  }

  function magnitude(ch) {
    const n = ch[0].length, out = new Float64Array(n);
    for (let i = 0; i < n; i++) out[i] = Math.hypot(ch[0][i], ch[1][i], ch[2][i]);
    return out;
  }

  function scaleSamples(samples, k) {
    return samples.map(s => [s[0], s[1] * k, s[2] * k, s[3] * k]);
  }

  /* Tremor analysis settings (Hz). */
  const BAND = { lo: 1.5, hi: 20, peakHalfWidth: 1.0 };

  /*
   * Full analysis of a recording.
   * rec: { lin: [[t,x,y,z]...] m/s^2 (gravity removed), gyr: [[t,x,y,z]...] deg/s,
   *        acc: raw accel incl. gravity, linIsFused: bool }
   * cal: { accScale } multiplicative gain from calibration.
   */
  function analyze(rec, cal, opts) {
    opts = opts || {};
    const accScale = (cal && cal.accScale) || 1;
    const src = rec.lin.length ? rec.lin : rec.acc;
    if (src.length < 50) throw new Error('Too few samples were recorded.');
    const tStart = src[0][0], tEnd = src[src.length - 1][0];
    const rawRate = estimateRate(src.map(s => s[0]));
    const fs = Math.max(20, Math.min(200, Math.round(rawRate)));
    const r = resample(scaleSamples(src, accScale), fs, tStart, tEnd);
    const ch = r.ch, n = r.t.length;
    const hi = Math.min(BAND.hi, 0.45 * fs);

    // Spectra
    const nfft = Math.max(4096, nextPow2(n * 2));
    const accSpec = vectorSpectrum(ch, fs, nfft);
    const pk = findPeak(accSpec.f, accSpec.amp, Math.max(BAND.lo, 2), hi);
    const dispSpecCm = new Float64Array(accSpec.f.length);
    for (let k = 0; k < accSpec.f.length; k++) {
      const f = accSpec.f[k];
      dispSpecCm[k] = (f >= BAND.lo && f <= hi) ? 100 * accSpec.amp[k] / Math.pow(TWO_PI * f, 2) : NaN;
    }

    // Time-domain tremor signals
    const accBand = ch.map(c => fftFilter(c, fs, BAND.lo, hi, 0));
    const accBandMag = magnitude(accBand);
    const dispBand = ch.map(c => fftFilter(c, fs, BAND.lo, hi, 2).map(v => v * 100)); // cm
    const pcaDisp = principalAxis(dispBand);
    const pcaAcc = principalAxis(accBand);

    // Narrow band around the dominant frequency -> equivalent sinusoid amplitude
    const f1 = Math.max(BAND.lo, pk.freq - BAND.peakHalfWidth), f2 = Math.min(hi, pk.freq + BAND.peakHalfWidth);
    const accPeakBand = ch.map(c => fftFilter(c, fs, f1, f2, 0, 0.3));
    const dispPeakBand = ch.map(c => fftFilter(c, fs, f1, f2, 2, 0.3).map(v => v * 100));
    const sumSq = arrs => arrs.reduce((s, a) => s + rmsInterior(a) ** 2, 0);
    const accPeakRms = Math.sqrt(sumSq(accPeakBand));
    const accBandRms = Math.sqrt(sumSq(accBand));
    const dispPeakRms = Math.sqrt(sumSq(dispPeakBand));
    const dispBandRms = Math.sqrt(sumSq(dispBand));

    const res = {
      fs, rawRate, n, duration: (n - 1) / fs, samplesRecorded: src.length,
      usedFusedLinear: rec.lin.length > 0,
      band: { lo: BAND.lo, hi },
      peakFreq: pk.freq,
      acc: {
        maxMag: Math.max(...accBandMag),                    // m/s^2, tremor band
        rms: accBandRms,
        peakAmp: Math.SQRT2 * accPeakRms,                   // equivalent sinusoid amplitude at f0
        spectralPeak: pk.amp,
        concentration: accBandRms > 0 ? (accPeakRms * accPeakRms) / (accBandRms * accBandRms) : NaN,
      },
      disp: {
        peakAmpCm: Math.SQRT2 * dispPeakRms,                // amplitude (0-peak) at f0
        peakToPeakCm: 2 * Math.SQRT2 * dispPeakRms,
        rmsCm: dispBandRms,
        maxPeakToPeakCm: percentile(pcaDisp.proj, 99) - percentile(pcaDisp.proj, 1),
      },
      series: {
        t: Array.from(r.t, v => v - r.t[0]),
        accAxis: pcaAcc.proj, dispAxis: pcaDisp.proj, accMag: accBandMag,
        f: accSpec.f, accSpec: accSpec.amp, dispSpecCm,
      },
    };

    // Gyroscope (deg/s) if present
    if (rec.gyr && rec.gyr.length > 50) {
      const g = resample(rec.gyr, fs, tStart, tEnd).ch;
      const gSpec = vectorSpectrum(g, fs, nfft);
      const gpk = findPeak(gSpec.f, gSpec.amp, Math.max(BAND.lo, 2), hi);
      const gf1 = Math.max(BAND.lo, gpk.freq - BAND.peakHalfWidth), gf2 = Math.min(hi, gpk.freq + BAND.peakHalfWidth);
      const gPeak = Math.sqrt(sumSq(g.map(c => fftFilter(c, fs, gf1, gf2, 0, 0.3))));
      const angPeak = Math.sqrt(sumSq(g.map(c => fftFilter(c, fs, gf1, gf2, 1, 0.3))));
      // Rotational (angular) displacement: angular velocity integrated once, tremor band
      const angBand = g.map(c => fftFilter(c, fs, BAND.lo, hi, 1));          // degrees
      const pcaAng = principalAxis(angBand);
      const angSpecDeg = new Float64Array(gSpec.f.length);                   // angle amplitude vs frequency
      for (let k = 0; k < gSpec.f.length; k++) {
        const f = gSpec.f[k];
        angSpecDeg[k] = (f >= BAND.lo && f <= hi) ? gSpec.amp[k] / (TWO_PI * f) : NaN;
      }
      const leverCm = opts.leverCm > 0 ? opts.leverCm : null;
      const angleAmpDeg = Math.SQRT2 * angPeak;
      const DEG = Math.PI / 180;
      // Phone axes when it lies flat in the palm, screen up, top towards the fingers
      const AXIS_NAMES = ['x (across the phone): wrist flexion / extension',
        'y (along the phone): forearm pronation / supination',
        'z (through the screen): radial / ulnar deviation'];
      const ai = pcaAng.axis.map(Math.abs).reduce((b, v, i, a) => (v > a[b] ? i : b), 0);
      res.gyro = {
        peakFreq: gpk.freq,
        peakAmp: Math.SQRT2 * gPeak,                    // deg/s
        angleAmpDeg,                                    // degrees (0-peak) at the dominant frequency
        anglePeakToPeakDeg: 2 * angleAmpDeg,
        angleRmsDeg: Math.sqrt(sumSq(angBand)),         // tremor band
        angleMaxPeakToPeakDeg: percentile(pcaAng.proj, 99) - percentile(pcaAng.proj, 1),
        mainAxis: AXIS_NAMES[ai], mainAxisShare: Math.abs(pcaAng.axis[ai]),
        leverCm,
        arcAmpCm: leverCm ? angleAmpDeg * DEG * leverCm : NaN,               // s = r·θ
        arcPeakToPeakCm: leverCm ? 2 * angleAmpDeg * DEG * leverCm : NaN,
        rms: Math.sqrt(sumSq(g.map(c => fftFilter(c, fs, BAND.lo, hi, 0)))),
        f: gSpec.f, spec: gSpec.amp, angSpecDeg, angAxis: pcaAng.proj,
      };
    }
    return res;
  }

  /* Live spectrum of the most recent window (for the on-screen FFT during recording). */
  function liveSpectrum(samples, windowSec, scale) {
    if (samples.length < 32) return null;
    const tEnd = samples[samples.length - 1][0];
    let i0 = samples.length - 1;
    while (i0 > 0 && samples[i0][0] > tEnd - windowSec) i0--;
    const seg = samples.slice(i0);
    if (seg.length < 32) return null;
    const rate = estimateRate(seg.map(s => s[0]));
    const fs = Math.max(20, Math.min(200, Math.round(rate)));
    const r = resample(scaleSamples(seg, scale || 1), fs, seg[0][0], tEnd);
    const sp = vectorSpectrum(r.ch, fs, Math.max(1024, nextPow2(r.t.length)));
    const pk = findPeak(sp.f, sp.amp, 2, Math.min(BAND.hi, 0.45 * fs));
    return { f: sp.f, amp: sp.amp, peak: pk, fs };
  }

  /*
   * Rest calibration: phone lying still on a table.
   * Gravity magnitude gives the accelerometer gain; residual motion gives the noise floor.
   */
  function analyzeRest(rec) {
    const G = 9.80665;
    const acc = rec.acc;
    if (acc.length < 50) throw new Error('Too few samples during calibration.');
    const mags = acc.map(s => Math.hypot(s[1], s[2], s[3]));
    const gMeas = mean(mags);
    const accScale = G / gMeas;
    const src = rec.lin.length ? rec.lin : acc;
    const rate = estimateRate(src.map(s => s[0]));
    const fs = Math.max(20, Math.min(200, Math.round(rate)));
    const r = resample(scaleSamples(src, accScale), fs, src[0][0], src[src.length - 1][0]);
    const hi = Math.min(BAND.hi, 0.45 * fs);
    const aB = r.ch.map(c => fftFilter(c, fs, BAND.lo, hi, 0));
    const dB = r.ch.map(c => fftFilter(c, fs, BAND.lo, hi, 2));
    const sumSq = arrs => arrs.reduce((s, a) => s + rmsInterior(a) ** 2, 0);
    const motion = Math.sqrt(sumSq(aB));
    return {
      gMeasured: gMeas, accScale, rate,
      noiseAccRms: motion,                          // m/s^2
      noiseDispRmsCm: 100 * Math.sqrt(sumSq(dB)),   // cm
      gyroAvailable: rec.gyr.length > 10,
      fusedLinear: rec.lin.length > 10,
      // Big residual motion means the phone was not still.
      stillOk: motion < 0.15 && Math.abs(accScale - 1) < 0.1,
    };
  }

  /*
   * Distance calibration: phone slid back and forth between two marks a known
   * distance apart. Returns the measured peak-to-peak excursion (cm) obtained by
   * double integration and the correction factor known/measured.
   */
  function analyzeRuler(rec, accScale, knownCm) {
    const src = rec.lin.length ? rec.lin : rec.acc;
    if (src.length < 100) throw new Error('Too few samples during distance calibration.');
    const rate = estimateRate(src.map(s => s[0]));
    const fs = Math.max(20, Math.min(200, Math.round(rate)));
    const r = resample(scaleSamples(src, accScale || 1), fs, src[0][0], src[src.length - 1][0]);
    const d = r.ch.map(c => fftFilter(c, fs, 0.4, 6, 2, 0.2).map(v => v * 100));
    const trim = Math.round(fs * 1.0);                // drop 1 s at each end (filter edge)
    const pca = principalAxis(d.map(c => c.slice(trim, c.length - trim)));
    const cyc = cyclePeakToPeak(pca.proj);
    const factor = knownCm / cyc.median;
    return {
      measuredCm: cyc.median, cycles: cyc.cycles, factor,
      ok: cyc.cycles >= 3 && factor > 0.6 && factor < 1.6,
    };
  }

  const DSP = {
    BAND, nextPow2, fft, mean, rms, rmsInterior, median, percentile, detrend, hann, tukey,
    estimateRate, resample, amplitudeSpectrum, vectorSpectrum, fftFilter, findPeak,
    principalAxis, cyclePeakToPeak, magnitude, analyze, liveSpectrum, analyzeRest, analyzeRuler,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = DSP;
  else root.DSP = DSP;
})(typeof window !== 'undefined' ? window : this);

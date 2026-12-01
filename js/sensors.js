/*
 * sensors.js — one interface over three motion sources:
 *   'native' : Android plugin "TremorSensors" (SensorManager, ~100 Hz, hardware timestamps)
 *   'web'    : W3C DeviceMotion events (iOS app and browsers, ~60 Hz)
 *   'demo'   : synthetic signals for testing on a computer (enable with ?demo=1)
 *
 * Every source delivers samples as [t_seconds, x, y, z]:
 *   acc = accelerometer including gravity (m/s^2)
 *   lin = linear acceleration, gravity removed by the OS sensor fusion (m/s^2)
 *   gyr = angular velocity (deg/s)
 */
(function (root) {
  'use strict';

  const RAD2DEG = 180 / Math.PI;
  const buf = { acc: [], lin: [], gyr: [] };
  let mode = null, running = false, pollTimer = null, demoTimer = null, motionHandler = null;
  let nativePlugin = null, info = { acc: false, lin: false, gyr: false };

  let nativeCached;
  function getNativePlugin() {
    if (nativeCached !== undefined) return nativeCached;
    const C = root.Capacitor;
    nativeCached = null;
    if (!C || !C.isNativePlatform || !C.isNativePlatform()) return null;
    if (C.getPlatform && C.getPlatform() !== 'android') return null;
    nativeCached = (C.registerPlugin ? C.registerPlugin('TremorSensors') : null) || (C.Plugins && C.Plugins.TremorSensors) || null;
    return nativeCached;
  }

  function isDemo() { return /[?&]demo=1/.test(root.location.search) || root.location.hash === '#demo'; }

  async function init() {
    if (isDemo()) { mode = 'demo'; info = { acc: true, lin: true, gyr: true, name: 'Simulated sensors (demo)' }; return info; }
    const p = getNativePlugin();
    if (p) {
      try {
        const a = await p.available();
        nativePlugin = p; mode = 'native';
        info = { acc: !!a.accelerometer, lin: !!a.linear, gyr: !!a.gyroscope, name: a.name || 'Android sensors' };
        return info;
      } catch (e) { console.warn('Native sensor plugin unavailable, using DeviceMotion', e); }
    }
    mode = 'web';
    info = { acc: 'DeviceMotionEvent' in root, lin: null, gyr: null, name: 'Device motion API' };
    return info;
  }

  /*
   * iOS 13+ requires DeviceMotionEvent.requestPermission() to be called synchronously
   * inside the user's tap (before any await). Button handlers call primePermission() first.
   */
  let permPromise = null;
  function primePermission() {
    const DME = root.DeviceMotionEvent;
    if (!permPromise && !isDemo() && !getNativePlugin() && DME && typeof DME.requestPermission === 'function') {
      permPromise = DME.requestPermission().then(r => r === 'granted', () => false);
    }
  }

  async function requestPermission() {
    if (mode !== 'web') return true;
    if (permPromise) {
      const ok = await permPromise;
      if (!ok) permPromise = null;          // allow another attempt on the next tap
      return ok;
    }
    const DME = root.DeviceMotionEvent;
    if (DME && typeof DME.requestPermission === 'function') {
      try { return (await DME.requestPermission()) === 'granted'; } catch (e) { return false; }
    }
    return true;
  }

  function clear() { buf.acc = []; buf.lin = []; buf.gyr = []; }

  function unpack(flat, out, scale) {
    if (!flat) return;
    for (let i = 0; i + 3 < flat.length; i += 4)
      out.push([flat[i], flat[i + 1] * scale, flat[i + 2] * scale, flat[i + 3] * scale]);
  }

  async function poll() {
    if (!running || !nativePlugin) return;
    try {
      const d = await nativePlugin.drain();
      unpack(d.acc, buf.acc, 1);
      unpack(d.lin, buf.lin, 1);
      unpack(d.gyr, buf.gyr, RAD2DEG);
    } catch (e) { console.warn('drain failed', e); }
  }

  function onMotion(e) {
    const t = (e.timeStamp || performance.now()) / 1000;
    const g = e.accelerationIncludingGravity, a = e.acceleration, r = e.rotationRate;
    if (g && g.x != null) buf.acc.push([t, g.x, g.y, g.z]);
    if (a && a.x != null) { buf.lin.push([t, a.x, a.y, a.z]); info.lin = true; }
    if (r && r.alpha != null) { buf.gyr.push([t, r.beta, r.gamma, r.alpha]); info.gyr = true; }
  }

  /* ---------- Demo signal generator ---------- */
  const demo = { scenario: 'tremor', t: 0, seed: 7 };
  function rnd() { demo.seed = (demo.seed * 16807) % 2147483647; return demo.seed / 2147483647 - 0.5; }
  function demoTick() {
    const fs = 100, TWO_PI = 2 * Math.PI;
    for (let k = 0; k < 5; k++) {                       // 5 samples every 50 ms
      const t = demo.t; demo.t += 1 / fs;
      let lin = [0, 0, 0], gyr = [0, 0, 0], tilt = 0;
      if (demo.scenario === 'rest') {
        lin = [0.004 * rnd(), 0.004 * rnd(), 0.004 * rnd()];
        gyr = [0.05 * rnd(), 0.05 * rnd(), 0.05 * rnd()];
      } else if (demo.scenario === 'ruler') {             // 10 cm p-p at 0.9 Hz, sensor reads 4% low
        const a = 0.96 * Math.pow(TWO_PI * 0.9, 2) * 0.05 * Math.sin(TWO_PI * 0.9 * t);
        lin = [a + 0.03 * rnd(), 0.03 * rnd(), 0.02 * rnd()];
      } else {                                            // 5.6 Hz tremor, ~0.25 cm amplitude, waxing/waning
        const f = 5.6 + 0.15 * Math.sin(TWO_PI * 0.07 * t);
        const env = 1 + 0.25 * Math.sin(TWO_PI * 0.11 * t);
        const a = -env * Math.pow(TWO_PI * f, 2) * 0.0025 * Math.sin(TWO_PI * 5.6 * t);
        lin = [0.55 * a + 0.05 * rnd(), 0.75 * a + 0.05 * rnd(), 0.35 * a + 0.05 * rnd()];
        const w = env * TWO_PI * 5.6 * 2.5 * Math.cos(TWO_PI * 5.6 * t);
        gyr = [w + rnd(), 0.4 * w + rnd(), rnd()];
        tilt = 0.04 * Math.sin(TWO_PI * 5.6 * t);
      }
      buf.lin.push([t, ...lin]);
      buf.acc.push([t, lin[0] + 9.70 * Math.sin(tilt), lin[1], lin[2] + 9.70 * Math.cos(tilt)]);
      buf.gyr.push([t, ...gyr]);
    }
  }

  async function start() {
    clear();
    running = true;
    if (mode === 'native') {
      await nativePlugin.start({ periodUs: 10000 });
      pollTimer = setInterval(poll, 100);
    } else if (mode === 'demo') {
      demo.t = 0; demoTimer = setInterval(demoTick, 50);
    } else {
      motionHandler = onMotion;
      root.addEventListener('devicemotion', motionHandler);
    }
  }

  async function stop() {
    running = false;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (demoTimer) { clearInterval(demoTimer); demoTimer = null; }
    if (motionHandler) { root.removeEventListener('devicemotion', motionHandler); motionHandler = null; }
    if (mode === 'native' && nativePlugin) {
      await poll();
      try { await nativePlugin.stop(); } catch (e) { /* ignore */ }
    }
  }

  root.Sensors = {
    init, start, stop, clear, requestPermission, primePermission, buffers: buf, isDemo,
    get mode() { return mode; }, get info() { return info; },
    setDemoScenario(s) { demo.scenario = s; },
  };
})(window);

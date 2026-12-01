/*
 * plot.js — small, dependency-free canvas line plots (live and static).
 */
(function (root) {
  'use strict';

  const THEME = {
    bg: '#ffffff', grid: '#e7ecef', axis: '#9aa6ad', text: '#4a565d', title: '#1d2a31',
    series: ['#0f7c8c', '#d1495b', '#edae49', '#5c6bc0'],
    font: '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
  };

  function niceStep(range, target) {
    const raw = range / Math.max(1, target);
    const p = Math.pow(10, Math.floor(Math.log10(raw)));
    const m = raw / p;
    return (m < 1.5 ? 1 : m < 3 ? 2 : m < 7 ? 5 : 10) * p;
  }

  function fmt(v, step) {
    const d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
    return v.toFixed(Math.min(d, 4));
  }

  /*
   * Draw a plot into rectangle (x, y, w, h) of a 2D context (CSS pixels).
   * cfg: { series:[{x, y, color, width, label, fill}], xmin, xmax, ymin, ymax,
   *        symmetric, xlabel, ylabel, title, markers:[{x, y, label}], legend }
   */
  function drawPlot(ctx, x, y, w, h, cfg) {
    const series = cfg.series || [];
    ctx.save();
    ctx.fillStyle = THEME.bg;
    ctx.fillRect(x, y, w, h);
    const titleH = cfg.title ? 22 : 6;
    const padL = 52, padR = 12, padT = titleH + 4, padB = cfg.xlabel ? 38 : 22;
    const px = x + padL, py = y + padT, pw = w - padL - padR, ph = h - padT - padB;

    let xmin = cfg.xmin, xmax = cfg.xmax, ymin = cfg.ymin, ymax = cfg.ymax;
    if (xmin == null || xmax == null) {
      let lo = Infinity, hi = -Infinity;
      for (const s of series) if (s.x.length) { lo = Math.min(lo, s.x[0]); hi = Math.max(hi, s.x[s.x.length - 1]); }
      if (xmin == null) xmin = isFinite(lo) ? lo : 0;
      if (xmax == null) xmax = isFinite(hi) ? hi : 1;
    }
    if (ymin == null || ymax == null) {
      let lo = Infinity, hi = -Infinity;
      for (const s of series) for (let i = 0; i < s.y.length; i++) {
        const xv = s.x[i], yv = s.y[i];
        if (xv < xmin || xv > xmax || !isFinite(yv)) continue;
        if (yv < lo) lo = yv; if (yv > hi) hi = yv;
      }
      if (!isFinite(lo)) { lo = 0; hi = 1; }
      if (cfg.symmetric) { const a = Math.max(Math.abs(lo), Math.abs(hi), cfg.minSpan || 1e-3); lo = -a; hi = a; }
      if (cfg.zeroBase) lo = 0;
      if (hi - lo < (cfg.minSpan || 1e-9)) hi = lo + (cfg.minSpan || 1);
      const padY = (hi - lo) * 0.08;
      if (ymin == null) ymin = cfg.zeroBase ? 0 : lo - padY;
      if (ymax == null) ymax = hi + padY;
    }
    const sx = v => px + (v - xmin) / (xmax - xmin) * pw;
    const sy = v => py + ph - (v - ymin) / (ymax - ymin) * ph;

    // Title
    ctx.font = `600 13px ${THEME.font}`;
    ctx.fillStyle = THEME.title;
    ctx.textBaseline = 'top';
    if (cfg.title) ctx.fillText(cfg.title, x + 8, y + 5);

    // Grid + ticks
    ctx.font = `11px ${THEME.font}`;
    ctx.fillStyle = THEME.text;
    ctx.strokeStyle = THEME.grid;
    ctx.lineWidth = 1;
    const xs = niceStep(xmax - xmin, Math.max(3, Math.floor(pw / 70)));
    ctx.textAlign = 'center'; ctx.textBaseline = 'top';
    for (let v = Math.ceil(xmin / xs) * xs; v <= xmax + 1e-9; v += xs) {
      const X = Math.round(sx(v)) + 0.5;
      ctx.beginPath(); ctx.moveTo(X, py); ctx.lineTo(X, py + ph); ctx.stroke();
      ctx.fillText(fmt(v, xs), X, py + ph + 4);
    }
    const ys = niceStep(ymax - ymin, Math.max(4, Math.floor(ph / 35)));
    ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
    for (let v = Math.ceil(ymin / ys) * ys; v <= ymax + 1e-9; v += ys) {
      const Y = Math.round(sy(v)) + 0.5;
      ctx.beginPath(); ctx.moveTo(px, Y); ctx.lineTo(px + pw, Y); ctx.stroke();
      ctx.fillText(fmt(v, ys), px - 5, Y);
    }
    ctx.strokeStyle = THEME.axis;
    ctx.strokeRect(px + 0.5, py + 0.5, pw, ph);

    // Axis labels
    ctx.fillStyle = THEME.text;
    if (cfg.xlabel) { ctx.textAlign = 'center'; ctx.textBaseline = 'bottom'; ctx.fillText(cfg.xlabel, px + pw / 2, y + h - 3); }
    if (cfg.ylabel) {
      ctx.save(); ctx.translate(x + 11, py + ph / 2); ctx.rotate(-Math.PI / 2);
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(cfg.ylabel, 0, 0); ctx.restore();
    }

    // Series (clipped)
    ctx.save();
    ctx.beginPath(); ctx.rect(px, py, pw, ph); ctx.clip();
    series.forEach((s, si) => {
      const col = s.color || THEME.series[si % THEME.series.length];
      ctx.strokeStyle = col; ctx.lineWidth = s.width || 1.5; ctx.lineJoin = 'round';
      ctx.beginPath();
      let started = false, firstX = null, lastX = null;
      for (let i = 0; i < s.x.length; i++) {
        const xv = s.x[i], yv = s.y[i];
        if (xv < xmin || xv > xmax || !isFinite(yv)) { started = false; continue; }
        const X = sx(xv), Y = sy(yv);
        if (!started) { ctx.moveTo(X, Y); started = true; if (firstX == null) firstX = X; } else ctx.lineTo(X, Y);
        lastX = X;
      }
      ctx.stroke();
      if (s.fill && firstX != null) {
        ctx.lineTo(lastX, sy(Math.max(ymin, 0))); ctx.lineTo(firstX, sy(Math.max(ymin, 0))); ctx.closePath();
        ctx.globalAlpha = 0.12; ctx.fillStyle = col; ctx.fill(); ctx.globalAlpha = 1;
      }
    });
    ctx.restore();

    // Markers (e.g., spectral peak)
    for (const m of cfg.markers || []) {
      if (!isFinite(m.x) || !isFinite(m.y)) continue;
      const X = sx(m.x), Y = sy(m.y);
      ctx.fillStyle = '#d1495b';
      ctx.beginPath(); ctx.arc(X, Y, 4, 0, 2 * Math.PI); ctx.fill();
      if (m.label) {
        ctx.font = `600 11px ${THEME.font}`;
        ctx.textBaseline = 'bottom';
        ctx.textAlign = X > px + pw * 0.7 ? 'right' : 'left';
        ctx.fillStyle = THEME.title;
        ctx.fillText(m.label, X + (ctx.textAlign === 'left' ? 7 : -7), Math.max(py + 14, Y - 4));
      }
    }

    // Legend
    if (cfg.legend) {
      ctx.font = `11px ${THEME.font}`;
      ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
      let lx = px + pw - 6;
      const items = series.filter(s => s.label).reverse();
      items.forEach((s, i) => {
        const tw = ctx.measureText(s.label).width;
        lx -= tw + 22;
        const col = s.color || THEME.series[(series.indexOf(s)) % THEME.series.length];
        ctx.fillStyle = col; ctx.fillRect(lx, y + 9, 12, 3);
        ctx.fillStyle = THEME.text; ctx.fillText(s.label, lx + 16, y + 11);
      });
    }
    ctx.restore();
  }

  /* Canvas wrapper that keeps the backing store matched to CSS size x devicePixelRatio. */
  class CanvasPlot {
    constructor(canvas) { this.canvas = canvas; this.ctx = canvas.getContext('2d'); }
    draw(cfg) {
      const c = this.canvas, dpr = window.devicePixelRatio || 1;
      const w = c.clientWidth, h = c.clientHeight;
      if (!w || !h) return;
      if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
        c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
      }
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      drawPlot(this.ctx, 0, 0, w, h, cfg);
    }
  }

  root.Plot = { drawPlot, CanvasPlot, THEME };
})(window);

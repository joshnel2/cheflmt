// Small SVG charts for the Valley pages and My dashboard. No library, CSP-safe (no inline styles: colours come from
// classes .s1–.s3 defined in app.css for light and dark). Every chart has a hover tooltip, a legend when it has more
// than one series, and a table view of the same numbers.
import { esc } from './common.js';

const W_BAR = 24;     // max bar thickness
const GAP = 2;        // surface gap between adjacent bars
const R = 4;          // rounded data end

// ---------------------------------------------------------------- formatting
export function fmtMoney(v, { compact = false, cents = false } = {}) {
  if (v === null || v === undefined || Number.isNaN(Number(v))) return '—';
  const n = Number(v);
  const s = n < 0 ? '−' : '';
  const a = Math.abs(n);
  if (compact && a >= 1e6) return `${s}$${(a / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (compact && a >= 1e3) return `${s}$${(a / 1e3).toFixed(a >= 1e4 && a % 1000 === 0 ? 0 : 1).replace(/\.0$/, '')}k`;
  return `${s}$${a.toLocaleString('en-US', { minimumFractionDigits: cents ? 2 : 0, maximumFractionDigits: cents ? 2 : 0 })}`;
}
export const fmtPct = (v) => (v === null || v === undefined ? '—' : `${Number(v).toFixed(1)}%`);
export const fmtNum = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 1 }));
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function fmtPeriod(k) {
  const s = String(k ?? '');
  if (/^\d{4}-\d{2}$/.test(s)) return `${MONTHS[Number(s.slice(5, 7)) - 1]} ’${s.slice(2, 4)}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return `${MONTHS[Number(s.slice(5, 7)) - 1]} ${Number(s.slice(8, 10))}`;
  return s;
}

// ---------------------------------------------------------------- shared pieces
function niceTicks(min, max, count = 4) {
  if (min === max) { max = min + 1; }
  const span = max - min;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => span / s <= count) || 10 * mag;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const out = [];
  for (let v = lo; v <= hi + step / 2; v += step) out.push(Math.round(v * 1e6) / 1e6);
  return out;
}

let tip;
function tooltip() {
  if (!tip) {
    tip = document.createElement('div');
    tip.className = 'chart-tip hidden';
    tip.setAttribute('role', 'status');
    document.body.appendChild(tip);
  }
  return tip;
}
function showTip(evt, title, rows) {
  const t = tooltip();
  t.replaceChildren();
  const h = document.createElement('div');
  h.className = 'tip-title';
  h.textContent = title;
  t.appendChild(h);
  for (const r of rows) {
    const line = document.createElement('div');
    line.className = 'tip-row';
    if (r.slot) {
      const sw = document.createElement('span');
      sw.className = `swatch s${r.slot}`;
      line.appendChild(sw);
    }
    const name = document.createElement('span');
    name.className = 'tip-name';
    name.textContent = r.name;
    const val = document.createElement('span');
    val.className = 'tip-val';
    val.textContent = r.value;
    line.append(name, val);
    t.appendChild(line);
  }
  t.classList.remove('hidden');
  const pad = 14;
  const { innerWidth: vw } = window;
  const box = t.getBoundingClientRect();
  let x = evt.clientX + pad;
  if (x + box.width > vw - 8) x = evt.clientX - box.width - pad;
  t.style.left = `${Math.max(8, x)}px`;
  t.style.top = `${Math.max(8, evt.clientY - box.height - pad)}px`;
}
function hideTip() { if (tip) tip.classList.add('hidden'); }

// Bind a plot's hover logic to both mouse and touch. On touch, a tap shows the tooltip and dragging
// moves it along the chart; vertical swipes still scroll the page (CSS touch-action: pan-y on .plot).
function pointable(plot, move, leave) {
  plot.addEventListener('mousemove', move);
  plot.addEventListener('mouseleave', leave);
  let active = false;
  plot.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse') return;
    try { e.target.releasePointerCapture?.(e.pointerId); } catch { /* no capture */ }
    active = true;
    move(e);
  });
  plot.addEventListener('pointermove', (e) => {
    if (e.pointerType === 'mouse' || !active) return;
    move(e);
    e.preventDefault();
  });
  const end = (e) => { if (e.pointerType === 'mouse') return; active = false; leave(e); };
  plot.addEventListener('pointerup', end);
  plot.addEventListener('pointercancel', end);
}

// Figure frame: title, optional legend, a Chart/Table toggle, then the plot (re-drawn on resize).
// badge: a short caveat shown beside the title (e.g. "Estimate - account mapping not confirmed").
function frame(el, { title, note, badge, series = [], table, draw }) {
  el.classList.add('figure');
  el.innerHTML = `<div class="fig-head"><h3>${esc(title)}</h3>${badge ? `<span class="est">${esc(badge)}</span>` : ''}
      <button type="button" class="btn ghost small fig-toggle" aria-pressed="false">Table</button></div>
    ${series.length > 1 ? `<div class="legend">${series.map((s) => `<span class="legend-item"><span class="swatch s${s.slot}"></span>${esc(s.name)}</span>`).join('')}</div>` : ''}
    <div class="plot"></div><div class="fig-table hidden"></div>
    ${note ? `<p class="muted small fig-note">${esc(note)}</p>` : ''}`;
  const plot = el.querySelector('.plot');
  const tbl = el.querySelector('.fig-table');
  tbl.innerHTML = table;
  const btn = el.querySelector('.fig-toggle');
  btn.addEventListener('click', () => {
    const on = btn.getAttribute('aria-pressed') !== 'true';
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = on ? 'Chart' : 'Table';
    plot.classList.toggle('hidden', on);
    tbl.classList.toggle('hidden', !on);
  });
  let lastW = 0;
  const render = () => {
    const w = Math.round(plot.clientWidth || el.clientWidth || 600);
    if (w === lastW || w < 50) return;
    lastW = w;
    plot.innerHTML = draw(w);
  };
  render();
  if (window.ResizeObserver) {
    let t;
    new ResizeObserver(() => { clearTimeout(t); t = setTimeout(render, 80); }).observe(plot);
  }
  return plot;
}

function dataTable(head, rows) {
  return `<table class="data"><thead><tr>${head.map((h, i) => `<th class="${i ? 'num' : ''}">${esc(h)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${r.map((c, i) => `<td class="${i ? 'num' : ''}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
}

function yAxis(ticks, y, x0, x1, fmt) {
  return ticks.map((t) => `<line class="grid${t === 0 ? ' zero' : ''}" x1="${x0}" x2="${x1}" y1="${y(t)}" y2="${y(t)}"/>
    <text class="tick" x="${x0 - 8}" y="${y(t) + 4}" text-anchor="end">${esc(fmt(t))}</text>`).join('');
}

function xLabels(cats, cx, yPos, w) {
  const every = Math.max(1, Math.ceil((cats.length * 52) / Math.max(1, w)));
  const last = cats.length - 1;
  // Always label the last point; drop a regular label that would crowd it.
  const show = (i) => i === last || (i % every === 0 && (last - i >= every || every === 1));
  return cats.map((c, i) => (show(i) ? `<text class="tick" x="${cx(i)}" y="${yPos}" text-anchor="middle">${esc(fmtPeriod(c))}</text>` : '')).join('');
}

// A bar whose data end (away from the baseline) is rounded.
function barPath(x, y0, y1, w) {
  const h = Math.abs(y1 - y0);
  if (h < 0.5) return '';
  const r = Math.min(R, h, w / 2);
  if (y1 < y0) { // positive: rounded top
    return `M${x},${y0}V${y1 + r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 + r}V${y0}Z`;
  }
  return `M${x},${y0}V${y1 - r}Q${x},${y1} ${x + r},${y1}H${x + w - r}Q${x + w},${y1} ${x + w},${y1 - r}V${y0}Z`;
}

const M = { top: 14, right: 16, bottom: 28, left: 58 };

// ---------------------------------------------------------------- grouped columns (time on x, 1–3 series)
// series: [{ name, values: [], slot: 1..3 }]
export function columns(el, { title, note, badge, categories, series, format = (v) => fmtMoney(v, { compact: true }), tipFormat = (v) => fmtMoney(v), height = 240 }) {
  const table = dataTable(['Period', ...series.map((s) => s.name)], categories.map((c, i) => [fmtPeriod(c), ...series.map((s) => tipFormat(s.values[i]))]));
  const plot = frame(el, {
    title, note, badge, series, table,
    draw: (w) => {
      if (!categories.length) return '<p class="muted small">No data in this period.</p>';
      const all = series.flatMap((s) => s.values.map(Number).filter(Number.isFinite));
      const ticks = niceTicks(Math.min(0, ...all), Math.max(0, ...all));
      const x0 = M.left; const x1 = w - M.right; const y0 = M.top; const y1 = height - M.bottom;
      const y = (v) => y1 - ((v - ticks[0]) / (ticks.at(-1) - ticks[0])) * (y1 - y0);
      const band = (x1 - x0) / categories.length;
      const bw = Math.max(3, Math.min(W_BAR, (band * 0.72 - GAP * (series.length - 1)) / series.length));
      const gw = bw * series.length + GAP * (series.length - 1);
      const cx = (i) => x0 + band * i + band / 2;
      let bars = '';
      categories.forEach((c, i) => {
        series.forEach((s, j) => {
          const v = Number(s.values[i]);
          if (!Number.isFinite(v)) return;
          bars += `<path class="bar s${s.slot}" d="${barPath(cx(i) - gw / 2 + j * (bw + GAP), y(0), y(v), bw)}"/>`;
        });
        bars += `<rect class="hit" data-i="${i}" x="${x0 + band * i}" y="${y0}" width="${band}" height="${y1 - y0}"/>`;
      });
      return `<svg class="chart" viewBox="0 0 ${w} ${height}" width="${w}" height="${height}" role="img" aria-label="${esc(title)}">
        ${yAxis(ticks, y, x0, x1, format)}${bars}${xLabels(categories, cx, height - 8, w)}</svg>`;
    },
  });
  pointable(plot, (e) => {
    const h = e.target.closest('.hit');
    if (!h) return hideTip();
    const i = Number(h.dataset.i);
    showTip(e, fmtPeriod(categories[i]), series.map((s) => ({ slot: s.slot, name: s.name, value: tipFormat(s.values[i]) })));
  }, hideTip);
}

// ---------------------------------------------------------------- lines (time on x, 1–3 series), crosshair tooltip
export function lines(el, { title, note, badge, categories, series, format = (v) => fmtMoney(v, { compact: true }), tipFormat = (v) => fmtMoney(v), height = 240, zero = true }) {
  const table = dataTable(['Period', ...series.map((s) => s.name)], categories.map((c, i) => [fmtPeriod(c), ...series.map((s) => tipFormat(s.values[i]))]));
  let geom = null;
  const plot = frame(el, {
    title, note, badge, series, table,
    draw: (w) => {
      if (!categories.length) return '<p class="muted small">No data in this period.</p>';
      const all = series.flatMap((s) => s.values.filter((v) => v !== null && v !== undefined).map(Number));
      if (!all.length) return '<p class="muted small">No data in this period.</p>';
      const ticks = niceTicks(zero ? Math.min(0, ...all) : Math.min(...all), zero ? Math.max(0, ...all) : Math.max(...all));
      // Direct labels at the line ends need room on the right when there are several series.
      const right = series.length > 1 ? 86 : M.right;
      const x0 = M.left; const x1 = w - right; const y0 = M.top; const y1 = height - M.bottom;
      const y = (v) => y1 - ((v - ticks[0]) / (ticks.at(-1) - ticks[0])) * (y1 - y0);
      const cx = (i) => (categories.length === 1 ? (x0 + x1) / 2 : x0 + ((x1 - x0) * i) / (categories.length - 1));
      geom = { x0, x1, cx, n: categories.length };
      let paths = '';
      let labels = '';
      const ends = [];
      for (const s of series) {
        let d = '';
        let pen = false;
        s.values.forEach((v, i) => {
          if (v === null || v === undefined) { pen = false; return; }
          d += `${pen ? 'L' : 'M'}${cx(i).toFixed(1)},${y(Number(v)).toFixed(1)}`;
          pen = true;
        });
        paths += `<path class="line s${s.slot}" d="${d}"/>`;
        // a lone point still needs a mark
        s.values.forEach((v, i) => {
          const solo = v !== null && v !== undefined && (s.values[i - 1] === null || s.values[i - 1] === undefined) && (s.values[i + 1] === null || s.values[i + 1] === undefined);
          if (solo) paths += `<circle class="dot s${s.slot}" cx="${cx(i)}" cy="${y(Number(v))}" r="4"/>`;
        });
        const li = s.values.map((v, i) => (v === null || v === undefined ? -1 : i)).filter((i) => i >= 0).at(-1);
        if (series.length > 1 && li !== undefined) ends.push({ y: y(Number(s.values[li])), x: cx(li), name: s.name });
      }
      ends.sort((a, b) => a.y - b.y);
      for (let k = 1; k < ends.length; k++) if (ends[k].y - ends[k - 1].y < 13) ends[k].y = ends[k - 1].y + 13;
      for (const e of ends) labels += `<text class="direct" x="${e.x + 8}" y="${e.y + 4}">${esc(e.name)}</text>`;
      return `<svg class="chart" viewBox="0 0 ${w} ${height}" width="${w}" height="${height}" role="img" aria-label="${esc(title)}">
        ${yAxis(ticks, y, x0, x1, format)}${paths}${labels}${xLabels(categories, cx, height - 8, w)}
        <g class="cross hidden"><line class="crosshair" y1="${y0}" y2="${y1}"/>${series.map((s) => `<circle class="marker s${s.slot}" r="4"/>`).join('')}</g>
        <rect class="hit" x="${x0 - 10}" y="${y0}" width="${x1 - x0 + 20}" height="${y1 - y0}"/></svg>`;
    },
  });
  pointable(plot, (e) => {
    const svg = plot.querySelector('svg');
    if (!svg || !geom || !e.target.closest('.hit')) return;
    const r = svg.getBoundingClientRect();
    const px = ((e.clientX - r.left) / r.width) * svg.viewBox.baseVal.width;
    const i = geom.n === 1 ? 0 : Math.max(0, Math.min(geom.n - 1, Math.round(((px - geom.x0) / (geom.x1 - geom.x0)) * (geom.n - 1))));
    const g = svg.querySelector('.cross');
    g.classList.remove('hidden');
    const xi = geom.cx(i);
    const ln = g.querySelector('line');
    ln.setAttribute('x1', xi);
    ln.setAttribute('x2', xi);
    const ys = svg.querySelectorAll('.line');
    g.querySelectorAll('.marker').forEach((m, k) => {
      const v = series[k].values[i];
      if (v === null || v === undefined) { m.setAttribute('r', 0); return; }
      // read the y back from the path's point i
      const seg = ys[k].getAttribute('d').match(/[ML][^ML]+/g) || [];
      const idx = series[k].values.slice(0, i + 1).filter((x) => x !== null && x !== undefined).length - 1;
      const pt = seg[idx] ? seg[idx].slice(1).split(',') : null;
      m.setAttribute('r', 4);
      m.setAttribute('cx', xi);
      if (pt) m.setAttribute('cy', pt[1]);
    });
    showTip(e, fmtPeriod(categories[i]), series.map((s) => ({ slot: s.slot, name: s.name, value: tipFormat(s.values[i]) })));
  }, () => {
    hideTip();
    plot.querySelector('.cross')?.classList.add('hidden');
  });
}

// ---------------------------------------------------------------- horizontal bars (ranking or buckets, one series)
// rows: [{ label, value, sub? }]
export function hbars(el, { title, note, badge, rows, format = (v) => fmtMoney(v), slot = 1 }) {
  const table = dataTable(['', 'Amount'], rows.map((r) => [r.label, format(r.value)]));
  const plot = frame(el, {
    title, note, badge, table,
    draw: (w) => {
      if (!rows.length) return '<p class="muted small">Nothing to show.</p>';
      const max = Math.max(...rows.map((r) => Math.abs(Number(r.value) || 0)), 1);
      const labelW = Math.min(200, Math.max(90, w * 0.32));
      const valW = 76;
      const barMax = Math.max(40, w - labelW - valW - 12);
      const rowH = 30;
      const h = rows.length * rowH + 4;
      const body = rows.map((r, i) => {
        const v = Math.max(0, Number(r.value) || 0);
        const bw = (v / max) * barMax;
        const yy = i * rowH + 4;
        const label = String(r.label ?? '');
        const short = label.length > labelW / 7 ? `${label.slice(0, Math.floor(labelW / 7) - 1)}…` : label;
        return `<text class="cat" x="${labelW - 10}" y="${yy + 15}" text-anchor="end">${esc(short)}</text>
          ${bw >= 1 ? `<path class="bar s${slot}" d="M${labelW},${yy + 3}H${labelW + bw - Math.min(R, bw)}Q${labelW + bw},${yy + 3} ${labelW + bw},${yy + 3 + Math.min(R, bw)}V${yy + 21 - Math.min(R, bw)}Q${labelW + bw},${yy + 21} ${labelW + bw - Math.min(R, bw)},${yy + 21}H${labelW}Z"/>` : ''}
          <text class="val" x="${labelW + bw + 8}" y="${yy + 16}">${esc(format(r.value))}</text>
          <rect class="hit" data-i="${i}" x="0" y="${yy}" width="${w}" height="${rowH}"/>`;
      }).join('');
      return `<svg class="chart" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(title)}">${body}</svg>`;
    },
  });
  pointable(plot, (e) => {
    const hEl = e.target.closest('.hit');
    if (!hEl) return hideTip();
    const r = rows[Number(hEl.dataset.i)];
    showTip(e, String(r.label), [{ name: 'Amount', value: format(r.value) }, ...(r.sub ? [{ name: '', value: r.sub }] : [])]);
  }, hideTip);
}

// ---------------------------------------------------------------- stat tiles
// tiles: [{ label, value, sub?, tone?: 'warn'|'bad'|'good', badge? }]
export function tiles(list) {
  return `<div class="tiles">${list.map((t) => `<div class="stat tile${t.tone ? ` ${t.tone}` : ''}">
    <div class="label">${esc(t.label)}</div><div class="value">${esc(t.value)}</div>${t.sub ? `<div class="sub" title="${esc(t.sub)}">${esc(t.sub)}</div>` : ''}${t.badge ? `<span class="est">${esc(t.badge)}</span>` : ''}</div>`).join('')}</div>`;
}

// Change vs a prior value, as text ("▲ 12% vs Jun").
export function delta(cur, prev, label) {
  if (cur === null || cur === undefined || !prev) return label ? `${label}: —` : '';
  const p = ((Number(cur) - Number(prev)) / Math.abs(Number(prev))) * 100;
  return `${p >= 0 ? '▲' : '▼'} ${Math.abs(p).toFixed(0)}% vs ${label}`;
}

// Generic table from rows and column specs: [{ key, label, fmt?, num? }]
export function table(rows, cols, empty = 'Nothing to show.') {
  if (!rows || !rows.length) return `<p class="muted small">${esc(empty)}</p>`;
  return `<div class="table-wrap"><table class="data"><thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('')}</tr></thead>
    <tbody>${rows.map((r) => `<tr>${cols.map((c) => {
      const v = typeof c.key === 'function' ? c.key(r) : r[c.key];
      return `<td class="${c.num ? 'num' : ''}">${c.html ? c.html(r) : esc(c.fmt ? c.fmt(v, r) : v ?? '—')}</td>`;
    }).join('')}</tr>`).join('')}</tbody></table></div>`;
}

// Status: icon + label + colour, never colour alone.
const SEV = { critical: ['bad', '⛔', 'Critical'], serious: ['warn', '▲', 'Serious'], warning: ['', '●', 'Watch'] };
export function exceptionList(ex, { empty = 'Nothing needs attention right now.' } = {}) {
  if (!ex || !ex.items || !ex.items.length) return `<p class="muted">${esc(empty)}</p>`;
  return `<ul class="list exceptions">${ex.items.map((x) => {
    const [cls, icon, word] = SEV[x.severity] || SEV.warning;
    return `<li><span class="chip ${cls}" aria-label="${esc(word)}"><span aria-hidden="true">${icon}</span> ${esc(word)}</span>
      <div class="main"><a class="title" href="${esc(x.link)}">${esc(x.title)}</a><div class="line">${esc(x.detail || '')}</div></div></li>`;
  }).join('')}</ul>`;
}

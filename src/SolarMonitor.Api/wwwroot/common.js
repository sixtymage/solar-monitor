'use strict';

// Shared by history.js and balance.js: the date range (presets, inputs, URL), formatting,
// fetching, DOM and CSV helpers, and uPlot axis styling. Dates are the house's local dates.

const $ = (id) => document.getElementById(id);
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_DAYS = 366;   // the API's limit

// ─── Dates (local, yyyy-mm-dd) ────────────────────────────────────────────────

const pad = (n) => String(n).padStart(2, '0');
const isoDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parseDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const addDays = (s, n) => { const d = parseDate(s); d.setDate(d.getDate() + n); return isoDate(d); };
const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86_400_000);
const today = () => isoDate(new Date());
const fmtDay = (s, opts) => parseDate(s).toLocaleDateString(undefined, opts);

function presetRange(p) {
  const t = today();
  switch (p) {
    case 'today': return [t, t];
    case 'yesterday': { const y = addDays(t, -1); return [y, y]; }
    case '7': return [addDays(t, -6), t];
    case '30': return [addDays(t, -29), t];
    case 'month': return [`${t.slice(0, 8)}01`, t];
    case 'year': return [`${t.slice(0, 5)}01-01`, t];
    default: return [t, t];
  }
}

function rangeLabel(from, to) {
  const long = { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' };
  if (from === to) {
    return from === today() ? 'Today so far' : fmtDay(from, long);
  }
  return `${fmtDay(from, { day: 'numeric', month: 'short', year: from.slice(0, 4) === to.slice(0, 4) ? undefined : 'numeric' })} – ${fmtDay(to, { day: 'numeric', month: 'short', year: 'numeric' })}`;
}

// ─── Formatting ───────────────────────────────────────────────────────────────

const fmtKwh = (v) => (v == null ? '–' : Math.abs(v) >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1));
const kwhText = (v) => (v == null ? '–' : `${fmtKwh(v)} kWh`);
const kwText = (w) => (w == null ? '–' : Math.abs(w) < 1000 ? `${Math.round(w)} W` : `${(w / 1000).toFixed(2)} kW`);
const pct = (part, whole) => (whole > 0 && part != null ? `${Math.round((part / whole) * 100)}%` : '–');

// ─── Range: presets, inputs and the URL ───────────────────────────────────────

const range = { from: null, to: null };
const span = () => daysBetween(range.from, range.to) + 1;

/** Reads from/to (and any extra keys) from the URL; falls back to the given preset. */
function readUrl(defaultPreset, extraKeys = []) {
  const q = new URLSearchParams(location.search);
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '');
  [range.from, range.to] = ok(q.get('from')) && ok(q.get('to')) ? [q.get('from'), q.get('to')] : presetRange(defaultPreset);
  return Object.fromEntries(extraKeys.map((k) => [k, q.get(k)]));
}

function writeUrl(extra = {}) {
  const q = new URLSearchParams({ from: range.from, to: range.to });
  for (const [k, v] of Object.entries(extra)) if (v != null) q.set(k, v);
  history.replaceState(null, '', `?${q}`);
  // The other pages open on the same range.
  for (const a of document.querySelectorAll('a[data-keep-range]')) {
    a.search = `?from=${range.from}&to=${range.to}`;
  }
}

function normaliseRange() {
  if (range.from > range.to) [range.from, range.to] = [range.to, range.from];
  if (span() > MAX_DAYS) range.from = addDays(range.to, -(MAX_DAYS - 1));
}

function syncRange() {
  $('from').value = range.from;
  $('to').value = range.to;
  for (const b of document.querySelectorAll('[data-preset]')) {
    const [f, t] = presetRange(b.dataset.preset);
    b.setAttribute('aria-pressed', String(f === range.from && t === range.to));
  }
}

/** Presets and the two date inputs call onChange after updating `range`. */
function wireRange(onChange) {
  for (const b of document.querySelectorAll('[data-preset]')) {
    b.addEventListener('click', () => { [range.from, range.to] = presetRange(b.dataset.preset); onChange(); });
  }
  $('from').addEventListener('change', (e) => { if (e.target.value) { range.from = e.target.value; onChange(); } });
  $('to').addEventListener('change', (e) => { if (e.target.value) { range.to = e.target.value; onChange(); } });
  $('filters').addEventListener('submit', (e) => e.preventDefault());
}

// ─── Fetching and status ──────────────────────────────────────────────────────

async function fetchJson(url) {
  const res = await fetch(url, { cache: 'no-store' });
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try { msg = (await res.json()).detail ?? msg; } catch { /* not JSON */ }
    throw new Error(msg);
  }
  return res.json();
}

function setStatus(text, bad) {
  const s = $('status');
  s.textContent = text;
  s.classList.toggle('stale', !!bad);
}

let requestNo = 0;

/** Runs a load, dimming the previous render meanwhile; a newer load supersedes an older one. */
async function loading(work) {
  const mine = ++requestNo;
  document.body.classList.add('loading');
  try {
    const result = await work();
    if (mine === requestNo) return result;
  } catch (e) {
    if (mine === requestNo) setStatus(`couldn't load: ${e.message}`, true);
  } finally {
    if (mine === requestNo) document.body.classList.remove('loading');
  }
  return undefined;
}

// ─── Daily data ───────────────────────────────────────────────────────────────

// A day the logging didn't cover end to end (including today, so far).
const covers = (i) => i.firstReading.slice(11, 16) <= '00:15' && i.lastReading.slice(11, 16) >= '23:45';
const isPartialDay = (d) => d.inverters.some((i) => !covers(i));

/** Names across the period, sorted: identity (and colour) follows the inverter, not the day. */
function inverterNames(daily, power) {
  const names = new Set();
  for (const d of daily.days) for (const i of d.inverters) names.add(i.name);
  if (power?.inverters) for (const s of power.inverters) names.add(s.name);
  return [...names].sort();
}

/**
 * Sums each energy figure over the period: for all inverters (null), one (a name), or a combination
 * (a Set of names).
 */
function periodTotals(daily, which) {
  const keys = ['pv', 'load', 'gridBuy', 'gridSell', 'batteryCharge', 'batteryDischarge'];
  const t = Object.fromEntries(keys.map((k) => [k, 0]));
  const counts = which == null ? () => true : typeof which === 'string' ? (n) => n === which : (n) => which.has(n);
  let socMin = null, socMax = null;
  for (const d of daily.days) {
    for (const i of d.inverters) {
      if (!counts(i.name)) continue;
      for (const k of keys) t[k] += i.energy[k] ?? 0;
      if (i.socMin != null) socMin = socMin == null ? i.socMin : Math.min(socMin, i.socMin);
      if (i.socMax != null) socMax = socMax == null ? i.socMax : Math.max(socMax, i.socMax);
    }
  }
  return { ...t, socMin, socMax, days: daily.days.length };
}

// ─── DOM ──────────────────────────────────────────────────────────────────────

// Text always goes in through textContent: inverter names come from the API.
function make(tag, attrs = {}, text) {
  const ns = ['svg', 'g', 'path', 'rect', 'line', 'text', 'title'].includes(tag) ? SVG_NS : null;
  const node = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  if (text != null) node.textContent = text;
  return node;
}

const keyMark = (color, kind) => make('span', { class: kind, style: `background:${color}` });

function fillTable(table, headCells, rows, footCells) {
  const tr = (cells, tag) => {
    const row = make('tr');
    for (const c of cells) {
      const cell = make(tag, c.cls ? { class: c.cls } : {});
      if (c.node) cell.append(c.node);
      if (c.text != null) cell.append(document.createTextNode(c.text));
      row.append(cell);
    }
    return row;
  };
  const thead = make('thead'); thead.append(tr(headCells, 'th'));
  const tbody = make('tbody'); tbody.append(...rows.map((r) => tr(r, 'td')));
  const parts = [thead, tbody];
  if (footCells) { const tfoot = make('tfoot'); tfoot.append(tr(footCells, 'td')); parts.push(tfoot); }
  table.replaceChildren(...parts);
}

// ─── CSV ──────────────────────────────────────────────────────────────────────

const csvCell = (v) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csvLines = (rows) => rows.map((r) => r.map(csvCell).join(',')).join('\r\n');

/** Every quantity, every inverter, every day; plus an all-inverters row per day. */
function dailyCsv(daily) {
  const rows = [['date', 'inverter', 'pv_kwh', 'load_kwh', 'grid_buy_kwh', 'grid_sell_kwh', 'battery_charge_kwh',
    'battery_discharge_kwh', 'soc_min', 'soc_max', 'first_reading', 'last_reading', 'readings']];
  for (const d of daily.days) {
    for (const i of d.inverters) {
      const e = i.energy;
      rows.push([d.date, i.name, e.pv, e.load, e.gridBuy, e.gridSell, e.batteryCharge, e.batteryDischarge,
        i.socMin, i.socMax, i.firstReading, i.lastReading, i.readings]);
    }
    const t = d.total;
    rows.push([d.date, 'All inverters', t.pv, t.load, t.gridBuy, t.gridSell, t.batteryCharge, t.batteryDischarge,
      d.socMin, d.socMax, '', '', '']);
  }
  return csvLines(rows);
}

let csvUrl = null;
function setCsv(text, name) {
  if (csvUrl) URL.revokeObjectURL(csvUrl);
  csvUrl = URL.createObjectURL(new Blob(['﻿', text], { type: 'text/csv;charset=utf-8' }));
  const a = $('csv');
  a.href = csvUrl;
  a.download = `${name}-${range.from}-to-${range.to}.csv`;
}

// ─── Bars (SVG) ───────────────────────────────────────────────────────────────

/** Clean axis steps: 1, 2, 2.5 or 5 × a power of ten, about four of them up to max. */
function niceScale(max) {
  if (!(max > 0)) return { step: 5, top: 20 };
  const rough = max / 4;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= rough);
  return { step, top: Math.ceil(max / step - 1e-9) * step };
}

/**
 * A bar with its data end rounded and square at the baseline. Up: (x, y) is the top-left and the
 * baseline is at y + h. Down: (x, y) is on the baseline and the bar hangs below it.
 */
function barPath(x, y, w, h, r, up = true) {
  r = Math.min(r, h, w / 2);
  if (up) return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  return `M${x},${y}V${y + h - r}Q${x},${y + h} ${x + r},${y + h}H${x + w - r}Q${x + w},${y + h} ${x + w},${y + h - r}V${y}Z`;
}

/** Places a tooltip beside x (chart coordinates), vertically centred on y, kept inside the card. */
function placeTip(tip, card, chart, x, y) {
  tip.hidden = false;
  const c = card.getBoundingClientRect();
  const ch = chart.getBoundingClientRect();
  const left = ch.left - c.left + x + 14;
  const flip = left + tip.offsetWidth > c.width - 8;
  tip.style.left = `${flip ? left - tip.offsetWidth - 28 : left}px`;
  tip.style.top = `${Math.max(8, ch.top - c.top + y - tip.offsetHeight / 2)}px`;
}

// ─── uPlot styling ────────────────────────────────────────────────────────────

const axisStyle = () => ({ stroke: cssVar('--muted'), grid: { stroke: cssVar('--border'), width: 1 }, ticks: { stroke: cssVar('--border') } });

// Local time, 24-hour; midnight ticks (and day-or-longer steps) carry the date.
function timeTicks(u, splits, i, space, incr) {
  return splits.map((ts) => {
    const d = new Date(ts * 1000);
    if (incr >= 86_400 * 28) return d.toLocaleDateString(undefined, { month: 'short', year: '2-digit' });
    if (incr >= 86_400 || (d.getHours() === 0 && d.getMinutes() === 0)) {
      return d.toLocaleDateString(undefined, { weekday: incr >= 86_400 * 2 ? undefined : 'short', day: 'numeric', month: 'short' });
    }
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  });
}

const timeValue = (u, ts) => (ts == null ? '–' : new Date(ts * 1000).toLocaleString(undefined,
  { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }));

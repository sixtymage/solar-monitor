'use strict';

// History: the Now page's view for any date range. The period's totals, a chart, the figures per
// inverter, and per day. One day is a line chart of power, as on Now; longer ranges are bars of
// energy, a group per day (or per month beyond 62 days), unless Lines is chosen. The inverter
// buttons narrow the totals, chart and per-day figures to any combination of inverters (A + C, say):
// from "All", a click picks that one; further clicks add or remove. Series colours are Now's.

const MONTHLY_AFTER_DAYS = 62;
const ENERGY_KEYS = ['pv', 'load', 'gridBuy', 'gridSell', 'batteryCharge', 'batteryDischarge'];

// The bars keep the line chart's signs: up is solar, house use, buying and discharging; down is
// selling and charging.
const SERIES = [
  { key: 'solar', label: 'Solar', color: '--pv', up: 'pv' },
  { key: 'house', label: 'House', color: '--load', up: 'load' },
  { key: 'grid', label: 'Grid', color: '--grid', up: 'gridBuy', down: 'gridSell', upText: 'bought', downText: 'sold' },
  { key: 'battery', label: 'Battery', color: '--batt', up: 'batteryDischarge', down: 'batteryCharge', upText: 'discharged', downText: 'charged' },
];

let selected = null;          // a Set of chosen inverter names; null = all of them
let names = [];               // every inverter in the period, sorted
let chartMode = 'bars';       // for ranges longer than a day: 'bars' or 'lines'
const shown = new Set(SERIES.map((s) => s.key));
let data = null;              // { daily, power }; power only when lines are drawn
let plot = null;
let socPlot = null;

const bucketFor = (days) => (days <= 1 ? 120 : days <= 3 ? 600 : days <= 7 ? 1800 : days <= 31 ? 3600 : days <= 93 ? 10800 : 86400);
const useLines = () => span() === 1 || chartMode === 'lines';

function bucketText(s) {
  if (s >= 86_400) return 'daily';
  if (s >= 3600) return `${s / 3600}-hour`;
  return `${Math.round(s / 60)}-minute`;
}

// ─── Loading ──────────────────────────────────────────────────────────────────

function urlExtras() {
  return { inverters: selected ? [...selected].sort().join('|') : null, chart: chartMode === 'lines' ? 'lines' : null };
}

// ─── Which inverters ──────────────────────────────────────────────────────────

const isAll = () => selected == null;
const chosen = () => (isAll() ? names : names.filter((n) => selected.has(n)));
const chosenFilter = () => (isAll() ? null : selected);
const scopeName = () => (isAll() ? 'All inverters' : chosen().join(' + '));

function selectAll() {
  selected = null;
  writeUrl(urlExtras());
  render();
}

// From "All", a click picks just that inverter; after that, clicks add or remove. Removing the last
// one, or choosing every one, is "All" again.
function toggleInverter(name) {
  if (isAll()) {
    selected = new Set([name]);
  } else if (selected.has(name)) {
    selected.delete(name);
    if (selected.size === 0) selected = null;
  } else {
    selected.add(name);
    if (names.every((n) => selected.has(n))) selected = null;
  }
  writeUrl(urlExtras());
  render();
}

async function load() {
  normaliseRange();
  syncRange();
  syncMode();
  writeUrl(urlExtras());
  const lines = useLines();
  const result = await loading(async () => {
    const q = `from=${range.from}&to=${range.to}`;
    const [daily, power] = await Promise.all([
      fetchJson(`api/daily?${q}`),
      lines ? fetchJson(`api/history?${q}&perInverter=true&bucketSeconds=${bucketFor(span())}`) : null,
    ]);
    return { daily, power };
  });
  if (!result) return;
  data = result;
  render();
  setStatus(`${span()} day${span() === 1 ? '' : 's'} · times in ${data.daily.timeZone}`);
}

function render() {
  if (!data) return;
  names = inverterNames(data.daily, data.power);
  if (selected) {
    // Forget inverters this period doesn't have; none left, or all of them, is "All".
    selected = new Set([...selected].filter((n) => names.includes(n)));
    if (selected.size === 0 || names.every((n) => selected.has(n))) selected = null;
  }
  renderScope();
  renderTiles();
  const model = dayRows();
  if (useLines() && data.power) renderLines(); else renderBars(model);
  renderPhases();
  renderDayTable(model);
  setCsv(dailyCsv(data.daily), 'solar-daily');
}

function renderScope() {
  const all = make('button', { type: 'button', 'aria-pressed': String(isAll()), title: 'The whole house' }, 'All inverters');
  all.addEventListener('click', selectAll);
  const each = names.map((n) => {
    const on = !isAll() && selected.has(n);
    const b = make('button', { type: 'button', 'aria-pressed': String(on),
      title: isAll() ? `Just ${n}; then click others to add them` : on ? `Remove ${n}` : `Add ${n}` }, n);
    b.addEventListener('click', () => toggleInverter(n));
    return b;
  });
  $('scope').replaceChildren(all, ...each);
}

function syncMode() {
  const oneDay = span() === 1;
  for (const b of document.querySelectorAll('[data-mode]')) {
    b.setAttribute('aria-pressed', String(oneDay ? b.dataset.mode === 'lines' : b.dataset.mode === chartMode));
    b.disabled = oneDay;
    b.title = oneDay ? 'One day is always a line chart' : '';
  }
}

// ─── Tiles: the period's totals, as on Now ────────────────────────────────────

function renderTiles() {
  const t = periodTotals(data.daily, chosenFilter());
  const perDay = (v) => (t.days > 1 ? `${kwhText(v / t.days)} a day on average` : range.to === today() ? 'so far today' : '');

  $('pv').textContent = kwhText(t.pv);
  $('pv-sub').textContent = perDay(t.pv);
  $('load').textContent = kwhText(t.load);
  $('load-sub').textContent = perDay(t.load);

  const net = t.gridBuy - t.gridSell;
  $('grid-label').textContent = net >= 0 ? 'Grid · net bought' : 'Grid · net sold';
  $('grid').textContent = kwhText(Math.abs(net));
  $('grid-sub').textContent = `bought ${kwhText(t.gridBuy)} · sold ${kwhText(t.gridSell)}`;

  $('soc').textContent = t.socMin == null ? '–' : t.socMin === t.socMax ? `${t.socMin}%` : `${t.socMin}–${t.socMax}%`;
  $('batt-sub').textContent = `charged ${kwhText(t.batteryCharge)} · discharged ${kwhText(t.batteryDischarge)}`;
}

// ─── Rows per day (or month), for the bars and the table ─────────────────────

function dayRows() {
  const monthly = span() > MONTHLY_AFTER_DAYS;
  const byDate = new Map(data.daily.days.map((d) => [d.date, d]));
  const rows = [];
  const rowFor = new Map();

  // Every day (or month) in the range gets a row, so a gap in the data shows as a gap.
  for (let s = range.from; s <= range.to; s = addDays(s, 1)) {
    const key = monthly ? s.slice(0, 7) : s;
    if (!rowFor.has(key)) {
      const r = {
        key,
        label: monthly ? fmtDay(`${key}-01`, { month: 'long', year: 'numeric' }) : fmtDay(s, { weekday: 'short', day: 'numeric', month: 'short' }),
        sums: Object.fromEntries(ENERGY_KEYS.map((k) => [k, null])),
        socMin: null, socMax: null, partial: false,
      };
      rowFor.set(key, r);
      rows.push(r);
    }
    const r = rowFor.get(key);
    const d = byDate.get(s);
    if (!d) { if (monthly && s <= today()) r.partial = true; continue; }

    const want = chosen();
    const inv = d.inverters.filter((i) => want.includes(i.name));
    if (!inv.length) continue;
    // Part-recorded if a chosen inverter is missing that day or didn't log all of it.
    if (inv.length < want.length || inv.some((i) => !covers(i))) r.partial = true;
    for (const i of inv) {
      for (const k of ENERGY_KEYS) {
        if (i.energy[k] != null) r.sums[k] = (r.sums[k] ?? 0) + i.energy[k];
      }
      if (i.socMin != null) r.socMin = r.socMin == null ? i.socMin : Math.min(r.socMin, i.socMin);
      if (i.socMax != null) r.socMax = r.socMax == null ? i.socMax : Math.max(r.socMax, i.socMax);
    }
  }

  const short = (r) => (monthly
    ? fmtDay(`${r.key}-01`, { month: 'short' })
    : rows.length <= 14 ? fmtDay(r.key, { weekday: 'short', day: 'numeric' }) : fmtDay(r.key, { day: 'numeric', month: 'short' }));
  for (const r of rows) r.short = short(r);
  return { monthly, rows };
}

// ─── Bars: a group per day (or month) ─────────────────────────────────────────

function renderBarLegend() {
  const legend = $('barlegend');
  legend.replaceChildren(...SERIES.map((s) => {
    const b = make('button', { type: 'button', class: 'toggle', 'aria-pressed': String(shown.has(s.key)),
      title: s.down ? `${s.label}: ${s.upText} up, ${s.downText} down` : s.label });
    b.append(keyMark(cssVar(s.color), 'swatch'), document.createTextNode(s.down ? `${s.label} (${s.upText} ↑ ${s.downText} ↓)` : s.label));
    b.addEventListener('click', () => {
      if (shown.has(s.key) && shown.size === 1) return;   // keep at least one
      if (shown.has(s.key)) shown.delete(s.key); else shown.add(s.key);
      render();
    });
    return b;
  }));
  legend.hidden = false;
}

function renderBars(model) {
  if (plot) { plot.destroy(); plot = null; }
  if (socPlot) { socPlot.destroy(); socPlot = null; }
  $('chart').hidden = true;
  $('socchart').hidden = true;
  const box = $('bars');
  box.hidden = false;
  box.replaceChildren();
  hideTip();
  renderBarLegend();

  const per = model.monthly ? 'month' : 'day';
  $('chart-title').textContent = `${rangeLabel(range.from, range.to)} · ${scopeName()} · per ${per}`;
  $('chart-note').textContent = `kWh per ${per}. Above the line: solar, house use, bought from the grid, battery discharged. Below: sold to the grid, battery charged. Click a series in the legend to hide or show it; hover or tab to a ${per} for its figures.`;

  const vis = SERIES.filter((s) => shown.has(s.key));
  const rows = model.rows;
  const W = Math.max(320, box.clientWidth), H = 330, AXIS = 30, L = 50, R = 8, T = 26;
  const plotW = W - L - R, plotH = H - T;

  // One scale for both directions, stepped from the larger side.
  const upMax = Math.max(0, ...rows.flatMap((r) => vis.map((s) => r.sums[s.up] ?? 0)));
  const downMax = Math.max(0, ...rows.flatMap((r) => vis.filter((s) => s.down).map((s) => r.sums[s.down] ?? 0)));
  const { step } = niceScale(Math.max(upMax, downMax));
  const top = Math.max(step, Math.ceil(upMax / step - 1e-9) * step);
  const bottom = Math.ceil(downMax / step - 1e-9) * step;
  const y = (v) => T + ((top - v) / (top + bottom)) * plotH;

  const svg = make('svg', { width: W, height: H + AXIS, viewBox: `0 0 ${W} ${H + AXIS}`, role: 'img',
    'aria-label': `Energy per ${per}, ${range.from} to ${range.to}, ${scopeName()}. The figures are in the per-${per} table below.` });

  const decimals = step < 1 ? 1 : 0;
  for (let v = -bottom; v <= top + 1e-9; v += step) {
    const at = Math.abs(v) < 1e-9 ? 0 : v;
    svg.append(make('line', { class: at === 0 ? 'base' : 'grid', x1: L, x2: W - R, y1: y(at), y2: y(at) }));
    svg.append(make('text', { x: L - 8, y: y(at) + 4, 'text-anchor': 'end' }, `${at < 0 ? '−' : ''}${Math.abs(at).toFixed(decimals)}`));
  }
  svg.append(make('text', { x: L - 8, y: 12, 'text-anchor': 'end' }, 'kWh'));

  const band = plotW / Math.max(1, rows.length);
  const gap = 2;   // surface gap between neighbouring bars
  const groupW = Math.min(band * 0.78, vis.length * 24 + (vis.length - 1) * gap);
  const bw = Math.max(1.5, (groupW - (vis.length - 1) * gap) / vis.length);
  const every = Math.max(1, Math.ceil((model.monthly ? 34 : rows.length <= 14 ? 58 : 50) / band));
  const hits = make('g');
  const bars = make('g', { class: 'bars' });

  rows.forEach((r, i) => {
    const bandX = L + band * i;
    const x0 = bandX + (band - groupW) / 2;

    const hit = make('rect', { class: 'hit', x: bandX, y: T, width: band, height: plotH, tabindex: 0,
      'aria-label': `${r.label}: ${SERIES.map((s) => `${s.label} ${kwhText(r.sums[s.up])}`).join(', ')}` });
    const show = () => showTip(r, bandX + band / 2, y(0));
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('pointerleave', hideTip);
    hit.addEventListener('blur', hideTip);
    hits.append(hit);

    vis.forEach((s, j) => {
      const bx = x0 + j * (bw + gap);
      const fill = cssVar(s.color);
      const cls = r.partial ? 'partial' : '';
      const upV = r.sums[s.up];
      if (upV > 0) {
        const h = y(0) - y(upV);
        if (h >= 0.5) bars.append(make('path', { d: barPath(bx, y(upV), bw, h, 4, true), fill, class: cls }));
      }
      const downV = s.down ? r.sums[s.down] : null;
      if (downV > 0) {
        const h = y(-downV) - y(0);
        if (h >= 0.5) bars.append(make('path', { d: barPath(bx, y(0), bw, h, 4, false), fill, class: cls }));
      }
    });

    if (i % every === 0) svg.append(make('text', { x: bandX + band / 2, y: H + 18, 'text-anchor': 'middle' }, r.short));
  });

  svg.append(hits, bars);

  if (!rows.some((r) => r.sums.pv != null)) {
    svg.append(make('text', { class: 'empty', x: L + plotW / 2, y: T + plotH / 2, 'text-anchor': 'middle' }, 'No readings in this period'));
  }
  box.append(svg);
}

function showTip(r, x, yMid) {
  const tip = $('tip');
  const rowsEl = SERIES.map((s) => {
    const row = make('div', { class: 'tt-row' });
    const value = s.down
      ? `${s.upText} ${kwhText(r.sums[s.up])} · ${s.downText} ${kwhText(r.sums[s.down])}`
      : kwhText(r.sums[s.up]);
    row.append(keyMark(cssVar(s.color), 'swatch'), make('span', {}, s.label), make('strong', {}, value));
    return row;
  });
  const soc = make('div', { class: 'tt-row' });
  soc.append(keyMark(cssVar('--soc'), 'swatch'), make('span', {}, 'Battery %'),
    make('strong', {}, r.socMin == null ? '–' : `${r.socMin}–${r.socMax}%`));
  const title = make('div', { class: 'tt-title' }, `${r.label} · ${scopeName()}`);
  const note = r.partial ? [make('div', { class: 'tt-note' }, r.key >= today().slice(0, r.key.length) ? 'so far' : 'not a full record')] : [];
  tip.replaceChildren(title, ...rowsEl, soc, ...note);
  placeTip(tip, $('chart-card'), $('bars'), x, yMid);
}

function hideTip() { $('tip').hidden = true; }

// ─── Lines: power, as on Now; battery % beneath ───────────────────────────────

function renderLines() {
  $('bars').hidden = true;
  $('barlegend').hidden = true;
  $('chart').hidden = false;
  $('socchart').hidden = false;
  hideTip();

  const p = data.power;
  // All: the house series. A combination: the chosen inverters' series added bucket by bucket.
  const parts = p.inverters.filter((x) => chosen().includes(x.name));
  const val = (k) => (isAll() ? p[k] : p.t.map((_, i) => {
    const vs = parts.map((x) => x[k][i]).filter((v) => v != null);
    return vs.length ? vs.reduce((a, b) => a + b, 0) : null;
  }));

  $('chart-title').textContent = `${rangeLabel(range.from, range.to)} · ${scopeName()}`;
  $('chart-note').textContent = `kW, ${bucketText(p.bucketSeconds)} averages. Grid: + buying, − selling. Battery: + discharging, − charging. Battery % is shared by all three inverters.`;

  const fmtW = (u, v) => kwText(v);
  const line = (label, color, extra = {}) => ({ label, stroke: color, width: 1.5, value: fmtW, ...extra });
  const x = { ...axisStyle(), values: timeTicks, space: 60 };
  const left = { ...axisStyle(), size: 50, values: (u, vals) => vals.map((v) => `${(v / 1000).toFixed(1)}k`) };
  const width = Math.max(320, $('chart-card').clientWidth - 34);

  const opts = {
    width,
    height: 320,
    cursor: { sync: { key: 'history' } },
    scales: { x: { time: true } },
    series: [
      { value: timeValue },
      line('Solar', cssVar('--pv'), { fill: `${cssVar('--pv')}22` }),
      line('House', cssVar('--load')),
      line('Grid (+ import)', cssVar('--grid')),
      line('Battery (+ discharge)', cssVar('--batt')),
    ],
    axes: [x, left],
  };
  if (plot) plot.destroy();
  $('chart').replaceChildren();
  plot = new uPlot(opts, [p.t, val('pv'), val('load'), val('grid'), val('battery')], $('chart'));

  // Battery % gets its own small chart, not a second axis: one scale per chart.
  const socOpts = {
    width,
    height: 130,
    cursor: { sync: { key: 'history' } },
    scales: { x: { time: true }, pct: { range: [0, 100] } },
    series: [
      { value: timeValue },
      { label: 'Battery %', stroke: cssVar('--soc'), width: 1.5, fill: `${cssVar('--soc')}18`, scale: 'pct',
        value: (u, v) => (v == null ? '–' : `${v.toFixed(0)}%`) },
    ],
    axes: [{ ...x, size: 30 }, { ...axisStyle(), scale: 'pct', size: 50, splits: () => [0, 50, 100], values: (u, vals) => vals.map((v) => `${v}%`) }],
  };
  if (socPlot) socPlot.destroy();
  $('socchart').replaceChildren();
  socPlot = new uPlot(socOpts, [p.t, p.soc], $('socchart'));
}

// ─── Per inverter, for the period ─────────────────────────────────────────────

function renderPhases() {
  const head = ['Inverter', 'Solar', 'House', 'Bought', 'Sold', 'Battery charged', 'Battery discharged'].map((text) => ({ text }));
  const cells = (t) => ENERGY_KEYS.map((k) => ({ text: fmtKwh(t[k]) }));
  const on = (nm) => !isAll() && selected.has(nm);
  const rows = names.map((nm) => {
    const b = make('button', { type: 'button', class: 'linklike', 'aria-pressed': String(on(nm)) }, nm);
    b.addEventListener('click', () => toggleInverter(nm));
    return [{ node: b }, ...cells(periodTotals(data.daily, nm))];
  });
  const allBtn = make('button', { type: 'button', class: 'linklike', 'aria-pressed': String(isAll()) }, 'All inverters');
  allBtn.addEventListener('click', selectAll);
  const foot = [{ node: allBtn }, ...cells(periodTotals(data.daily, null))];

  // With a combination chosen, its own total sits under the rows.
  const extra = !isAll() && selected.size > 1 ? [[{ text: scopeName(), cls: 'combo' }, ...cells(periodTotals(data.daily, selected))]] : [];
  fillTable($('phases'), head, [...rows, ...extra], foot);

  [...$('phases').tBodies[0].rows].forEach((r, i) => r.classList.toggle('selected', i < names.length ? on(names[i]) : true));
  $('phases').tFoot.rows[0].classList.toggle('selected', isAll());
}

// ─── Per day (or month) table ─────────────────────────────────────────────────

function renderDayTable(model) {
  const { monthly, rows } = model;
  const per = monthly ? 'month' : 'day';
  $('table-title').textContent = `Per ${per} · ${scopeName()}`;
  const head = [monthly ? 'Month' : 'Date', 'Solar', 'House', 'Bought', 'Sold', 'Battery charged', 'Battery discharged', 'Battery %']
    .map((text) => ({ text }));
  const body = rows.map((r) => [
    { text: r.partial ? `${r.label} *` : r.label },
    ...ENERGY_KEYS.map((k) => ({ text: fmtKwh(r.sums[k]) })),
    { text: r.socMin == null ? '–' : `${r.socMin}–${r.socMax}%`, cls: 'muted' },
  ]);
  const foot = [{ text: 'Total' }, ...ENERGY_KEYS.map((k) => ({ text: fmtKwh(rows.reduce((a, r) => a + (r.sums[k] ?? 0), 0)) })), { text: '' }];
  fillTable($('table'), head, body, foot);
  $('table-note').textContent = rows.some((r) => r.partial)
    ? `kWh. * Not a full ${per} of readings: today so far, a gap in the logging, or an inverter missing. Those figures cover what was logged.`
    : 'kWh.';
}

// ─── Wiring ───────────────────────────────────────────────────────────────────

wireRange(load);

for (const b of document.querySelectorAll('[data-mode]')) {
  b.addEventListener('click', () => {
    if (chartMode === b.dataset.mode) return;
    chartMode = b.dataset.mode;
    load();   // lines need the power series; bars don't
  });
}

let lastWidth = 0;
new ResizeObserver(() => {
  const w = $('chart-card').clientWidth;
  if (Math.abs(w - lastWidth) < 4 || !data) return;
  lastWidth = w;
  if (plot) {
    plot.setSize({ width: w - 34, height: 320 });
    socPlot?.setSize({ width: w - 34, height: 130 });
  } else {
    render();
  }
}).observe($('chart-card'));
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);

const extras = readUrl('7', ['inverters', 'inverter', 'chart']);
const fromUrl = (extras.inverters ?? extras.inverter ?? '').split('|').filter(Boolean);
selected = fromUrl.length ? new Set(fromUrl) : null;   // pruned against the period's inverters on render
chartMode = extras.chart === 'lines' ? 'lines' : 'bars';
load();

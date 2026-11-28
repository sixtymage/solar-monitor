'use strict';

// Balance: how the three phases compare, for talking about rebalancing the DB. Each phase's share
// of every quantity, the chosen quantity per day stacked by inverter, an average day per phase, and
// the period's figures per inverter. Inverters carry the categorical colours (--inv1..3).

const MEASURES = [
  { key: 'load', label: 'House use', power: 'load' },
  { key: 'pv', label: 'Solar', power: 'pv' },
  { key: 'gridBuy', label: 'Bought from the grid', power: 'grid' },
  { key: 'gridSell', label: 'Sold to the grid', power: 'grid' },
  { key: 'batteryCharge', label: 'Battery charged', power: 'battery' },
  { key: 'batteryDischarge', label: 'Battery discharged', power: 'battery' },
];
const POWER_LABEL = {
  load: 'House use', pv: 'Solar', grid: 'Grid (+ buying, − selling)', battery: 'Battery (+ discharging, − charging)',
};
const MONTHLY_AFTER_DAYS = 62;   // longer ranges show a bar per month
const FINE_UP_TO_DAYS = 93;      // the average day uses 15-minute slots up to here, hourly beyond

let measureKey = 'load';
let data = null;                 // { daily, power }
let profilePlot = null;

const measure = () => MEASURES.find((m) => m.key === measureKey) ?? MEASURES[0];
const invColor = (k) => cssVar(`--inv${k + 1}`) || cssVar('--house');

// ─── Loading ──────────────────────────────────────────────────────────────────

async function load() {
  normaliseRange();
  syncRange();
  writeUrl({ measure: measureKey });
  const result = await loading(async () => {
    const q = `from=${range.from}&to=${range.to}`;
    const bucket = span() <= FINE_UP_TO_DAYS ? 900 : 3600;
    const [daily, power] = await Promise.all([
      fetchJson(`api/daily?${q}`),
      fetchJson(`api/history?${q}&perInverter=true&bucketSeconds=${bucket}`),
    ]);
    return { daily, power };
  });
  if (!result) return;
  data = result;
  render();
  setStatus(`${rangeLabel(range.from, range.to)} · times in ${data.daily.timeZone}`);
}

function render() {
  if (!data) return;
  const names = inverterNames(data.daily, data.power);
  renderLegend(names);
  renderShares(names);
  const model = energyModel(names);
  renderDayChart(model, names);
  renderDayTable(model, names);
  renderProfile(names);
  renderInverterTable(names);
  setCsv(dailyCsv(data.daily), 'solar-daily');
}

function renderLegend(names) {
  $('legend').replaceChildren(...names.map((nm, k) => {
    const item = make('span', { class: 'key' });
    item.append(keyMark(invColor(k), 'swatch'), document.createTextNode(nm));
    return item;
  }));
}

// ─── Each phase's share: one segmented bar per quantity ───────────────────────

function renderShares(names) {
  const totals = names.map((nm) => periodTotals(data.daily, nm));
  $('share-sub').textContent = `${rangeLabel(range.from, range.to)}. Each bar is the whole house's total, split by inverter.`;

  const rows = MEASURES.map((m) => {
    const values = totals.map((t) => t[m.key]);
    const whole = values.reduce((a, b) => a + b, 0);
    const row = make('div', { class: 'share-row' });
    const bar = make('div', { class: 'sharebar', role: 'img',
      'aria-label': `${m.label}: ${names.map((nm, k) => `${nm} ${pct(values[k], whole)}`).join(', ')}` });

    values.forEach((v, k) => {
      if (!(v > 0)) return;   // a part at zero draws nothing
      const seg = make('div', { class: 'seg', style: `flex:${v} 1 0;background:${invColor(k)}`,
        title: `${names[k]}: ${kwhText(v)} (${pct(v, whole)})` });
      seg.append(make('span', {}, pct(v, whole)));
      bar.append(seg);
    });
    if (!(whole > 0)) bar.append(make('div', { class: 'seg empty' }, 'none'));

    row.append(make('div', { class: 'share-label' }, m.label), bar, make('div', { class: 'share-total' }, kwhText(whole)));
    return row;
  });

  $('shares').replaceChildren(...rows);

  // A label that doesn't fit its block is dropped, not clipped: the figure stays in the table.
  for (const seg of document.querySelectorAll('.sharebar .seg span')) {
    if (seg.scrollWidth > seg.parentElement.clientWidth - 8) seg.hidden = true;
  }
}

// ─── Per day (or month), stacked by inverter ──────────────────────────────────

function energyModel(names) {
  const monthly = span() > MONTHLY_AFTER_DAYS;
  const byDate = new Map(data.daily.days.map((d) => [d.date, d]));
  const rows = [];
  const rowFor = new Map();

  // Every day (or month) in the range gets a slot, so a gap in the data shows as a gap.
  for (let s = range.from; s <= range.to; s = addDays(s, 1)) {
    const key = monthly ? s.slice(0, 7) : s;
    if (!rowFor.has(key)) {
      const r = {
        key,
        label: monthly ? fmtDay(`${key}-01`, { month: 'long', year: 'numeric' }) : fmtDay(s, { weekday: 'short', day: 'numeric', month: 'short' }),
        values: new Map(names.map((nm) => [nm, null])),
        total: null,
        partial: false,
      };
      rowFor.set(key, r);
      rows.push(r);
    }
    const r = rowFor.get(key);
    const d = byDate.get(s);
    if (!d) {
      // A day with no readings is a gap (its bar is absent). A month missing a day is part-recorded.
      if (monthly && s <= today()) r.partial = true;
      continue;
    }
    if (isPartialDay(d) || d.inverters.length < names.length) r.partial = true;
    for (const i of d.inverters) {
      const v = i.energy[measureKey];
      if (v == null) { r.partial = true; continue; }
      r.values.set(i.name, (r.values.get(i.name) ?? 0) + v);
    }
  }

  for (const r of rows) {
    const vals = [...r.values.values()].filter((v) => v != null);
    r.total = vals.length ? vals.reduce((a, b) => a + b, 0) : null;
    r.short = monthly
      ? fmtDay(`${r.key}-01`, { month: 'short' })
      : rows.length <= 14 ? fmtDay(r.key, { weekday: 'short', day: 'numeric' }) : fmtDay(r.key, { day: 'numeric', month: 'short' });
  }

  return { monthly, rows };
}

function renderDayChart(model, names) {
  const m = measure();
  const box = $('daychart');
  box.replaceChildren();
  hideTip();

  const per = model.monthly ? 'month' : 'day';
  $('day-title').textContent = `${m.label} per ${per}, by inverter`;
  $('day-sub').textContent = 'kWh, each bar split by inverter. Hover or tab to a bar for its figures.';

  const W = Math.max(320, box.clientWidth), H = 300, AXIS = 30, L = 46, R = 8, T = 30;
  const plotW = W - L - R, plotH = H - T;
  const rows = model.rows;
  const max = Math.max(0, ...rows.map((r) => r.total ?? 0));
  const { step, top } = niceScale(max);
  const y = (v) => T + plotH - (v / top) * plotH;

  const svg = make('svg', { width: W, height: H + AXIS, viewBox: `0 0 ${W} ${H + AXIS}`, role: 'img',
    'aria-label': `${m.label} per ${per} by inverter, ${range.from} to ${range.to}. The figures are in the table below.` });

  const decimals = step < 1 ? 1 : 0;
  for (let v = 0; v <= top + 1e-9; v += step) {
    svg.append(make('line', { class: v === 0 ? 'base' : 'grid', x1: L, x2: W - R, y1: y(v), y2: y(v) }));
    svg.append(make('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, v.toFixed(decimals)));
  }
  svg.append(make('text', { x: L - 8, y: 12, 'text-anchor': 'end' }, 'kWh'));

  const band = plotW / Math.max(1, rows.length);
  const bw = Math.max(3, Math.min(24, band * 0.62));
  const every = Math.max(1, Math.ceil((model.monthly ? 34 : rows.length <= 14 ? 58 : 50) / band));
  const hits = make('g');
  const bars = make('g', { class: 'bars' });
  let biggest = null;

  rows.forEach((r, i) => {
    const cx = L + band * (i + 0.5);
    const x0 = cx - bw / 2;

    // The hit target is the whole band, bigger than the bar, and sits behind it.
    const hit = make('rect', { class: 'hit', x: L + band * i, y: T, width: band, height: plotH, tabindex: 0,
      'aria-label': `${r.label}: ${r.total == null ? 'no data' : kwhText(r.total)}` });
    const show = () => showTip(r, names, cx, y(r.total ?? 0));
    hit.addEventListener('pointerenter', show);
    hit.addEventListener('focus', show);
    hit.addEventListener('pointerleave', hideTip);
    hit.addEventListener('blur', hideTip);
    hits.append(hit);

    // Segments bottom-up in inverter order, a 2px surface gap between them.
    const segs = names.map((nm, k) => ({ k, v: r.values.get(nm) })).filter((s) => s.v > 0);
    let base = 0;
    segs.forEach((s, j) => {
      const yTop = y(base + s.v);
      const h = y(base) - yTop - (j > 0 ? 2 : 0);
      base += s.v;
      if (h < 0.5) return;
      bars.append(make('path', { d: barPath(x0, yTop, bw, h, j === segs.length - 1 ? 4 : 0), fill: invColor(s.k),
        class: r.partial ? 'partial' : '' }));
    });

    if (r.total != null && (!biggest || r.total > biggest.total)) biggest = { ...r, cx };
    if (i % every === 0) svg.append(make('text', { x: cx, y: H + 18, 'text-anchor': 'middle' }, r.short));
  });

  svg.append(hits, bars);

  // One direct label: the biggest bar's total, on its cap.
  if (biggest && biggest.total > 0) {
    svg.append(make('text', { class: 'cap', x: biggest.cx, y: y(biggest.total) - 6, 'text-anchor': 'middle' }, fmtKwh(biggest.total)));
  }
  if (!rows.some((r) => r.total != null)) {
    svg.append(make('text', { class: 'empty', x: L + plotW / 2, y: T + plotH / 2, 'text-anchor': 'middle' }, 'No readings in this period'));
  }

  box.append(svg);
}

function showTip(r, names, cx, cy) {
  const tip = $('tip');
  const rowsEl = names.map((nm, k) => {
    const row = make('div', { class: 'tt-row' });
    row.append(keyMark(invColor(k), 'swatch'), make('span', {}, nm), make('strong', {}, kwhText(r.values.get(nm))));
    return row;
  });
  const total = make('div', { class: 'tt-row tt-total' });
  total.append(make('span', {}, 'All inverters'), make('strong', {}, kwhText(r.total)));
  const title = make('div', { class: 'tt-title' }, `${r.label} · ${measure().label}`);
  const note = r.partial ? [make('div', { class: 'tt-note' }, r.key >= today().slice(0, r.key.length) ? 'so far' : 'not a full record')] : [];
  tip.replaceChildren(title, ...rowsEl, total, ...note);
  placeTip(tip, $('day-card'), $('daychart'), cx, cy);
}

function hideTip() { $('tip').hidden = true; }

function renderDayTable(model, names) {
  const per = model.monthly ? 'month' : 'day';
  $('table-title').textContent = `${measure().label} per ${per}, kWh`;
  const head = [{ text: model.monthly ? 'Month' : 'Date' },
    ...names.map((nm, k) => ({ node: keyMark(invColor(k), 'swatch'), text: ` ${nm}` })), { text: 'All inverters' }];
  const rows = model.rows.map((r) => [
    { text: r.partial ? `${r.label} *` : r.label },
    ...names.map((nm) => ({ text: fmtKwh(r.values.get(nm)) })),
    { text: fmtKwh(r.total), cls: 'total' },
  ]);
  const foot = [{ text: 'Total' },
    ...names.map((nm) => ({ text: fmtKwh(model.rows.reduce((a, r) => a + (r.values.get(nm) ?? 0), 0)) })),
    { text: fmtKwh(model.rows.reduce((a, r) => a + (r.total ?? 0), 0)), cls: 'total' }];
  fillTable($('table'), head, rows, foot);
  $('table-note').textContent = model.rows.some((r) => r.partial)
    ? `* Not a full ${per} of readings: today so far, a gap in the logging, or an inverter missing. Those figures cover what was logged.`
    : '';
}

// ─── An average day per phase ─────────────────────────────────────────────────

function renderProfile(names) {
  const m = measure();
  const p = data.power;
  const slotMin = Math.max(1, Math.round(p.bucketSeconds / 60));
  const slots = Math.round(1440 / slotMin);
  const days = span();

  $('profile-title').textContent = days === 1
    ? `${POWER_LABEL[m.power]} through the day, by inverter`
    : `${POWER_LABEL[m.power]}: an average day, by inverter`;
  $('profile-sub').textContent = days === 1
    ? `kW, ${slotMin}-minute averages. When each phase is busy.`
    : `kW, averaged by time of day over the ${days} days, in ${slotMin}-minute slots. When each phase is busy.`;

  // Average each series by local time of day.
  const average = (values) => {
    const sum = new Array(slots).fill(0), n = new Array(slots).fill(0);
    p.t.forEach((t, i) => {
      const v = values?.[i];
      if (v == null) return;
      const d = new Date(t * 1000);
      const slot = Math.floor((d.getHours() * 60 + d.getMinutes()) / slotMin) % slots;
      sum[slot] += v;
      n[slot] += 1;
    });
    return sum.map((s, k) => (n[k] ? s / n[k] : null));
  };

  const x = Array.from({ length: slots }, (_, k) => (k * slotMin) / 60);
  const cols = [x];
  const series = [{ label: 'Time', value: (u, h) => (h == null ? '–' : `${pad(Math.floor(h))}:${pad(Math.round((h % 1) * 60))}`) }];
  const fmt = (u, v) => kwText(v);
  names.forEach((nm, k) => {
    cols.push(average(p.inverters.find((s) => s.name === nm)?.[m.power]));
    series.push({ label: nm, stroke: invColor(k), width: 2, value: fmt });
  });
  cols.push(average(p[m.power]));
  series.push({ label: 'All inverters', stroke: cssVar('--house'), width: 2, value: fmt });

  const box = $('profile');
  const opts = {
    width: Math.max(320, box.clientWidth),
    height: 300,
    series,
    scales: { x: { time: false, range: [0, 24] } },
    axes: [
      { ...axisStyle(), splits: () => [0, 3, 6, 9, 12, 15, 18, 21, 24], values: (u, vals) => vals.map((v) => `${pad(v % 24)}:00`) },
      { ...axisStyle(), size: 52, values: (u, vals) => vals.map((v) => (v / 1000).toFixed(1)), label: 'kW', labelSize: 18 },
    ],
    cursor: { points: { size: 8 } },
  };
  if (profilePlot) profilePlot.destroy();
  box.replaceChildren();
  profilePlot = new uPlot(opts, cols, box);
}

// ─── Per inverter, for the period ─────────────────────────────────────────────

function renderInverterTable(names) {
  const t = names.map((nm) => periodTotals(data.daily, nm));
  const all = periodTotals(data.daily, null);
  const keys = ['load', 'pv', 'gridBuy', 'gridSell', 'batteryCharge', 'batteryDischarge'];
  const share = (k, v) => pct(v, all[k]);

  const head = [{ text: 'Inverter' }, { text: 'House use' }, { text: 'share' }, { text: 'Solar' }, { text: 'share' },
    { text: 'Bought' }, { text: 'Sold' }, { text: 'Battery charged' }, { text: 'Battery discharged' }];
  const cells = (row) => [
    { text: fmtKwh(row.load) }, { text: share('load', row.load), cls: 'muted' },
    { text: fmtKwh(row.pv) }, { text: share('pv', row.pv), cls: 'muted' },
    ...keys.slice(2).map((k) => ({ text: fmtKwh(row[k]) })),
  ];
  const rows = names.map((nm, k) => [{ node: keyMark(invColor(k), 'swatch'), text: ` ${nm}` }, ...cells(t[k])]);
  const foot = [{ text: 'All inverters' }, ...cells(all)];
  fillTable($('invtable'), head, rows, foot);
}

// ─── Wiring ───────────────────────────────────────────────────────────────────

function syncMeasure() {
  const sel = $('measure');
  if (!sel.options.length) sel.append(...MEASURES.map((m) => new Option(m.label, m.key)));
  if (!MEASURES.some((m) => m.key === measureKey)) measureKey = 'load';
  sel.value = measureKey;
}

wireRange(load);
$('measure').addEventListener('change', (e) => { measureKey = e.target.value; writeUrl({ measure: measureKey }); render(); });

let lastWidth = 0;
new ResizeObserver(() => {
  const w = $('daychart').clientWidth;
  if (Math.abs(w - lastWidth) < 4) return;
  lastWidth = w;
  render();
}).observe($('daychart'));
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', render);

measureKey = readUrl('7', ['measure']).measure ?? 'load';
syncMeasure();
load();

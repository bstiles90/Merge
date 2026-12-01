// Soak-test report: the engine's summary of a run (SoakRecorder::report) as one self-contained
// HTML page — pass/fail checks, headline numbers, charts over time, the load distribution and
// every timestamped warning and error. Opens in any browser; no network needed.

export interface SoakCheck {
  name: string;
  pass: boolean | null | undefined;
  value: string;
  rule: string;
}
export interface SoakEvent {
  time: string;
  t: number;
  level: 'info' | 'warning' | 'error' | string;
  kind: string;
  text: string;
}
export interface SoakReport {
  name: string;
  started: number;
  folder: string;
  system: string;
  duration: number;
  samples: number;
  playingSeconds: number;
  recordingSeconds: number;
  dsp: { avg: number; peak: number; p50?: number; p95?: number; p99?: number; p999?: number; blocks: number; hist: number[]; histWidth: number };
  late: number;
  xruns: number;
  disk: number;
  noAudioSeconds: number;
  stuckEpisodes: number;
  stuckMaxMs: number;
  memory: { start: number; end: number; max: number; growthPerHour: number };
  criticalPath: { avg: number; max: number };
  warnings: number;
  errors: number;
  gaps: number;
  checks: SoakCheck[];
  pass: boolean;
  events: SoakEvent[];
  /** [t, avg, peak, memMB, path, late, xruns, noAudio, stuckMs, playing] */
  series: (number | boolean)[][];
}

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function fmtDuration(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h} h ${String(m).padStart(2, '0')} min` : m ? `${m} min ${String(r).padStart(2, '0')} s` : `${r} s`;
}
/** elapsed time: "2:05:30" (h:mm:ss) or "5:30" (m:ss) */
const clock = (sec: number) => {
  const s = Math.max(0, Math.round(sec));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`;
};
/** axis ticks: "0", "30m", "1h", "1h30" */
const axisTime = (sec: number) => {
  const m = Math.round(sec / 60), h = Math.floor(m / 60), mm = m % 60;
  if (sec < 120 && sec % 60) return `${Math.round(sec)}s`;
  return sec === 0 ? '0' : h ? (mm ? `${h}h${String(mm).padStart(2, '0')}` : `${h}h`) : `${m}m`;
};
const pctTick = (v: number) => `${+(v * 100).toFixed(1)}%`;
const pct = (x: number | undefined | null) => (x == null || !Number.isFinite(x) ? '—' : `${Math.round(x * 100)}%`);

/** Nice round ticks from 0 to at least `max`. */
function ticks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((k) => k >= raw) ?? raw;
  const out: number[] = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(+v.toFixed(6));
  if (out[out.length - 1] < max) out.push(+(out[out.length - 1] + step).toFixed(6));
  return out;
}
function timeTicks(duration: number): number[] {
  const steps = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200];
  const step = steps.find((s) => duration / s <= 8) ?? 86400;
  const out: number[] = [];
  for (let t = 0; t <= duration; t += step) out.push(t);
  return out;
}

interface Line {
  key: string;
  label: string;
  color: string; // a CSS var
  values: number[];
}

const W = 880, H = 220, L = 64, R = 96, T = 14, B = 28;

/** A time-series chart: lines over elapsed time, optional reference line and event ticks. */
function timeChart(opts: {
  id: string;
  t: number[];
  duration: number;
  lines: Line[];
  yMax: number;
  /** start the scale here instead of 0 (memory: so slow growth shows) */
  yMin?: number;
  yFmt: (v: number) => string;
  ref?: { value: number; label: string };
  marks?: { t: number; label: string }[];
}): string {
  const { t, duration, lines, yFmt } = opts;
  const y0 = opts.yMin ?? 0;
  const yTicks = ticks(opts.yMax - y0).map((v) => v + y0);
  const yTop = yTicks[yTicks.length - 1];
  const x = (v: number) => L + (duration > 0 ? (v / duration) * (W - L - R) : 0);
  const y = (v: number) => T + (1 - (Math.min(v, yTop) - y0) / (yTop - y0 || 1)) * (H - T - B);
  const grid = yTicks
    .map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${esc(yFmt(v))}</text>`)
    .join('');
  const xt = timeTicks(duration)
    .map((v) => `<text class="tick" x="${x(v)}" y="${H - 8}" text-anchor="middle">${axisTime(v)}</text>`)
    .join('');
  const paths = lines
    .map((ln) => {
      let d = '';
      ln.values.forEach((v, i) => {
        if (!Number.isFinite(v) || v < 0) return;
        d += `${d ? 'L' : 'M'}${x(t[i]).toFixed(1)},${y(v).toFixed(1)}`;
      });
      const last = ln.values.length - 1;
      const label =
        lines.length > 1 && last >= 0 && Number.isFinite(ln.values[last])
          ? `<text class="direct" x="${W - R + 6}" y="${y(ln.values[last]) + 4}">${esc(ln.label)}</text>`
          : '';
      return `<path d="${d}" fill="none" stroke="var(${ln.color})" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>${label}`;
    })
    .join('');
  const ref = opts.ref
    ? `<line class="ref" x1="${L}" x2="${W - R}" y1="${y(opts.ref.value)}" y2="${y(opts.ref.value)}"/><text class="reflabel" x="${W - R + 6}" y="${y(opts.ref.value) + 4}">${esc(opts.ref.label)}</text>`
    : '';
  const marks = (opts.marks ?? [])
    .map((m) => `<line class="mark" x1="${x(m.t)}" x2="${x(m.t)}" y1="${H - B}" y2="${H - B - 10}"><title>${esc(m.label)}</title></line>`)
    .join('');
  const data = esc(JSON.stringify({ t, lines: lines.map((l) => ({ label: l.label, values: l.values })), duration, L, R, W }));
  return `<figure class="chart" data-chart="${data}" data-fmt="${opts.id}">
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(lines.map((l) => l.label).join(', '))} over elapsed time">
${grid}${xt}<line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>${ref}${paths}${marks}
<line class="hair" x1="0" x2="0" y1="${T}" y2="${H - B}" visibility="hidden"/>
<rect class="hit" x="${L}" y="${T}" width="${W - L - R}" height="${H - T - B}" fill="transparent"/>
</svg><div class="tip" hidden></div></figure>`;
}

/** Bars: per-block DSP load distribution, with the percentiles marked. */
function histChart(r: SoakReport): string {
  const hist = r.dsp.hist ?? [];
  const total = hist.reduce((a, b) => a + b, 0);
  if (!total) return '<p class="muted">No per-block load data.</p>';
  const width = r.dsp.histWidth || 0.02;
  let last = hist.length - 1;
  while (last > 0 && !hist[last]) last--;
  const bins = Math.max(Math.min(hist.length, last + 3), Math.ceil(1.05 / width));
  const share = hist.slice(0, bins).map((h) => h / total);
  const yMax = Math.max(...share);
  const yTicks = ticks(yMax);
  const yTop = yTicks[yTicks.length - 1];
  const bw = (W - L - R) / bins;
  const x = (load: number) => L + (load / width) * bw;
  const y = (v: number) => T + (1 - v / yTop) * (H - T - B);
  const bars = share
    .map((s, i) => {
      if (!s) return '';
      const h = Math.max(1, H - B - y(s));
      const over = (i + 1) * width > 1.0001;
      return `<rect class="${over ? 'bar over' : 'bar'}" x="${(L + i * bw + 1).toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${Math.max(1, bw - 2).toFixed(1)}" height="${h.toFixed(1)}" rx="${Math.min(2, bw / 4).toFixed(1)}"><title>${Math.round(i * width * 100)}–${Math.round((i + 1) * width * 100)}% load: ${(s * 100).toFixed(2)}% of blocks</title></rect>`;
    })
    .join('');
  const grid = yTicks
    .map((v) => `<line class="grid" x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${L - 8}" y="${y(v) + 4}" text-anchor="end">${pctTick(v)}</text>`)
    .join('');
  const xt = ticks(bins * width, 6)
    .filter((v) => v <= bins * width + 1e-9)
    .map((v) => `<text class="tick" x="${x(v)}" y="${H - 8}" text-anchor="middle">${Math.round(v * 100)}%</text>`)
    .join('');
  const p = (name: string, v: number | undefined, row: number) =>
    v == null ? '' : `<line class="pline" x1="${x(v)}" x2="${x(v)}" y1="${T}" y2="${H - B}"/><text class="plabel" x="${x(v) + 4}" y="${T + 12 + row * 14}">${name} ${pct(v)}</text>`;
  const deadline = `<line class="ref" x1="${x(1)}" x2="${x(1)}" y1="${T}" y2="${H - B}"/><text class="reflabel" x="${x(1) + 4}" y="${H - B - 6}">deadline</text>`;
  return `<figure class="chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Distribution of per-block DSP load">
${grid}${xt}<line class="axis" x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}"/>${bars}${deadline}${p('median', r.dsp.p50, 0)}${p('p95', r.dsp.p95, 1)}${p('p99', r.dsp.p99, 2)}
</svg></figure>`;
}

/** Event strip: every warning and error on the run's timeline. */
function eventStrip(r: SoakReport): string {
  const ev = r.events.filter((e) => e.level !== 'info');
  if (!ev.length) return '<p class="muted">No warnings or errors.</p>';
  const h = 54;
  const x = (v: number) => L + (r.duration > 0 ? (v / r.duration) * (W - L - R) : 0);
  const dots = ev
    .map((e) => {
      const cx = x(e.t).toFixed(1);
      const err = e.level === 'error';
      const shape = err
        ? `<path class="ev-error" d="M${cx},${10} l7,7 l-7,7 l-7,-7z"/>`
        : `<path class="ev-warning" d="M${cx},${34} l7,12 l-14,0z"/>`;
      return `<g>${shape}<title>${esc(clock(e.t))} ${esc(e.level)}: ${esc(e.text)}</title></g>`;
    })
    .join('');
  return `<figure class="chart"><svg viewBox="0 0 ${W} ${h + 20}" role="img" aria-label="Warnings and errors over elapsed time">
<text class="tick" x="${L - 8}" y="21" text-anchor="end">errors</text><text class="tick" x="${L - 8}" y="45" text-anchor="end">warnings</text>
<line class="grid" x1="${L}" x2="${W - R}" y1="17" y2="17"/><line class="grid" x1="${L}" x2="${W - R}" y1="41" y2="41"/>
${timeTicks(r.duration).map((v) => `<text class="tick" x="${x(v)}" y="${h + 14}" text-anchor="middle">${axisTime(v)}</text>`).join('')}
${dots}</svg></figure>`;
}

export function soakReportHtml(r: SoakReport, version = ''): string {
  const s = r.series ?? [];
  const t = s.map((row) => Number(row[0]));
  const col = (i: number) => s.map((row) => Number(row[i]));
  const peakMax = Math.max(1.1, ...col(2).filter(Number.isFinite));
  const marks = s
    .filter((row) => Number(row[5]) > 0 || Number(row[6]) > 0 || Number(row[7]) > 0 || Number(row[8]) > 0)
    .map((row) => ({ t: Number(row[0]), label: `${clock(Number(row[0]))}: ${row[5]} late, ${row[6]} xruns${row[7] ? ', no audio' : ''}${Number(row[8]) ? `, stuck ${row[8]} ms` : ''}` }));
  const mem = col(3).map((v) => (v > 0 ? v : NaN));
  const memMax = Math.max(1, ...mem.filter(Number.isFinite));
  const memMin = Math.min(memMax, ...mem.filter(Number.isFinite));
  // a scale around the data (not from 0), at least 100 MB tall, so a slow leak is visible
  const memLo = Math.max(0, Math.floor((memMin - Math.max(50, (memMax - memMin) * 0.5)) / 50) * 50);
  const started = r.started ? new Date(r.started) : null;
  const verdict = r.pass ? 'PASS' : 'FAIL';
  const icon = (p: boolean | null | undefined) => (p === true ? '✓' : p === false ? '✕' : '–');
  const word = (p: boolean | null | undefined) => (p === true ? 'Pass' : p === false ? 'Fail' : 'Not enough data');
  const cls = (p: boolean | null | undefined) => (p === true ? 'ok' : p === false ? 'bad' : 'na');
  const failed = r.checks.filter((c) => c.pass === false).map((c) => c.name);
  const stat = (label: string, value: string, sub = '') => `<div class="stat"><div class="stat-v">${esc(value)}</div><div class="stat-l">${esc(label)}</div>${sub ? `<div class="stat-s">${esc(sub)}</div>` : ''}</div>`;
  const evRows = r.events
    .map((e) => `<tr class="lv-${esc(e.level)}"><td class="num">${esc(clock(e.t))}</td><td>${esc(new Date(e.time).toLocaleString())}</td><td><span class="lv">${e.level === 'error' ? '✕' : e.level === 'warning' ? '!' : 'i'} ${esc(e.level)}</span></td><td>${esc(e.kind)}</td><td>${esc(e.text)}</td></tr>`)
    .join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Merge soak report</title>
<style>
.viz-root{color-scheme:light;--surface-1:#fff;--page:#f9f9f9;--text-primary:#191919;--text-secondary:#666;--grid:#e7e7e7;--series-1:#257de0;--series-2:#f47230;--good:#0aac23;--good-text:#006c10;--warning:#fbb315;--critical:#dc3c3d;--border:#e2e2e2}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])) .viz-root{color-scheme:dark;--surface-1:#191919;--page:#0b0b0b;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#303030;--series-1:#338ced;--series-2:#e76624;--good:#0aac23;--good-text:#0aac23;--critical:#eb6263;--border:#2c2c2c}}
:root[data-theme="dark"] .viz-root{color-scheme:dark;--surface-1:#191919;--page:#0b0b0b;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#303030;--series-1:#338ced;--series-2:#e76624;--good:#0aac23;--good-text:#0aac23;--critical:#eb6263;--border:#2c2c2c}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--text-primary);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif}
.viz-root{background:var(--page);color:var(--text-primary);min-height:100vh;padding:24px 16px}
main{max-width:960px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:28px 0 8px}
.muted,.sub{color:var(--text-secondary)}
.card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:16px;margin-top:12px}
.verdict{display:flex;gap:14px;align-items:center}
.badge{font-weight:800;font-size:20px;padding:6px 14px;border-radius:8px;color:#fff;letter-spacing:.04em}
.badge.ok{background:var(--good)}.badge.bad{background:var(--critical)}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--text-secondary);font-weight:600;font-size:12px}
td.num{font-variant-numeric:tabular-nums;white-space:nowrap}
.res{font-weight:700;white-space:nowrap}.res.ok{color:var(--good-text)}.res.bad{color:var(--critical)}.res.na{color:var(--text-secondary)}
.stats{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:10px}
.stat{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:10px 12px}
.stat-v{font-size:20px;font-weight:700;font-variant-numeric:tabular-nums}.stat-l{color:var(--text-secondary);font-size:12px}.stat-s{color:var(--text-secondary);font-size:12px}
.chart{margin:0;position:relative}.chart svg{width:100%;height:auto;display:block}
.grid{stroke:var(--grid);stroke-width:1}.axis{stroke:var(--text-secondary);stroke-width:1}
.tick,.direct,.reflabel,.plabel{fill:var(--text-secondary);font-size:11px}.direct{fill:var(--text-primary)}
.ref{stroke:var(--critical);stroke-width:1.5;stroke-dasharray:5 4}.reflabel{fill:var(--critical)}
.mark{stroke:var(--critical);stroke-width:2}
.hair{stroke:var(--text-secondary);stroke-width:1}
.bar{fill:var(--series-1)}.bar.over{fill:var(--critical)}
.pline{stroke:var(--text-primary);stroke-width:1;stroke-dasharray:2 3}.plabel{fill:var(--text-primary)}
.ev-error{fill:var(--critical);stroke:var(--surface-1);stroke-width:2}.ev-warning{fill:var(--warning);stroke:var(--surface-1);stroke-width:2}
.legend{display:flex;gap:16px;color:var(--text-secondary);font-size:12px;margin:0 0 6px}.legend i{display:inline-block;width:14px;height:3px;border-radius:2px;vertical-align:middle;margin-right:6px}
.tip{position:absolute;pointer-events:none;background:var(--surface-1);border:1px solid var(--border);border-radius:6px;padding:6px 8px;font-size:12px;box-shadow:0 2px 8px rgba(0,0,0,.15);white-space:nowrap}
.tip b{font-variant-numeric:tabular-nums}
.lv-error .lv{color:var(--critical);font-weight:700}.lv-warning .lv{color:var(--text-primary);font-weight:700}
pre{white-space:pre-wrap;font-size:12px;color:var(--text-secondary);margin:0}
.events{max-height:480px;overflow:auto}
@media (max-width:600px){.verdict{flex-direction:column;align-items:flex-start}}
</style></head>
<body><div class="viz-root"><main>
<h1>${esc(r.name || 'Soak test')}</h1>
<div class="sub">${started ? esc(started.toLocaleString()) + ' · ' : ''}${esc(fmtDuration(r.duration))}${version ? ' · Merge ' + esc(version) : ''}</div>

<div class="card verdict">
  <span class="badge ${r.pass ? 'ok' : 'bad'}">${r.pass ? '✓' : '✕'} ${verdict}</span>
  <div>${r.pass ? 'Every check passed.' : `Failed: ${esc(failed.join(', '))}.`} ${r.errors} error${r.errors === 1 ? '' : 's'} and ${r.warnings} warning${r.warnings === 1 ? '' : 's'} logged.</div>
</div>

<h2>Checks</h2>
<div class="card"><table><thead><tr><th>Check</th><th>Result</th><th>Measured</th><th>Pass when</th></tr></thead><tbody>
${r.checks.map((c) => `<tr><td>${esc(c.name)}</td><td class="res ${cls(c.pass)}">${icon(c.pass)} ${word(c.pass)}</td><td class="num">${esc(c.value)}</td><td class="muted">${esc(c.rule)}</td></tr>`).join('')}
</tbody></table></div>

<h2>Summary</h2>
<div class="stats">
${stat('Runtime', fmtDuration(r.duration), r.playingSeconds || r.recordingSeconds ? `transport rolling ${fmtDuration(r.playingSeconds)}${r.recordingSeconds ? `, ${fmtDuration(r.recordingSeconds)} recording` : ''}` : 'live inputs (transport stopped)')}
${stat('DSP load, average', pct(r.dsp.avg), `peak ${pct(r.dsp.peak)}`)}
${stat('DSP load, 99th pct', pct(r.dsp.p99), `median ${pct(r.dsp.p50)} · p95 ${pct(r.dsp.p95)} · p99.9 ${pct(r.dsp.p999)}`)}
${stat('Deadline misses', String(r.late), `of ${Math.round(r.dsp.blocks).toLocaleString()} blocks`)}
${stat('Dropouts', String(r.xruns), `${r.noAudioSeconds} s without audio, ${r.stuckEpisodes} stuck`)}
${stat('Memory', r.memory.end > 0 ? `${Math.round(r.memory.end)} MB` : '—', r.memory.start > 0 ? `from ${Math.round(r.memory.start)} MB, ${r.memory.growthPerHour >= 0 ? '+' : ''}${r.memory.growthPerHour.toFixed(1)} MB/h` : '')}
${stat('Critical path', pct(r.criticalPath.max), `average ${pct(r.criticalPath.avg)} of one core`)}
${stat('Disk misses', String(r.disk), 'playback reads')}
</div>

<h2>DSP load over time</h2>
<div class="card">
<div class="legend"><span><i style="background:var(--series-1)"></i>average per second</span><span><i style="background:var(--series-2)"></i>peak block</span><span><i style="background:var(--critical)"></i>late block / dropout</span></div>
${timeChart({ id: 'pct', t, duration: r.duration, lines: [{ key: 'avg', label: 'average', color: '--series-1', values: col(1) }, { key: 'peak', label: 'peak', color: '--series-2', values: col(2) }], yMax: peakMax, yFmt: (v) => `${Math.round(v * 100)}%`, ref: { value: 1, label: 'deadline' }, marks })}
</div>

<h2>DSP load distribution</h2>
<div class="card"><p class="muted" style="margin:0 0 6px">Share of all ${Math.round(r.dsp.blocks).toLocaleString()} audio blocks at each load. Red bars are over the deadline.</p>${histChart(r)}</div>

<h2>Memory</h2>
<div class="card">${timeChart({ id: 'mb', t, duration: r.duration, lines: [{ key: 'mem', label: 'memory', color: '--series-1', values: mem }], yMin: memLo, yMax: Math.max(memMax + 25, memLo + 100), yFmt: (v) => `${Math.round(v)} MB` })}<p class="muted" style="margin:6px 0 0">Scale starts at ${memLo} MB.</p></div>

<h2>Critical path</h2>
<div class="card"><p class="muted" style="margin:0 0 6px">The heaviest chain of plugins that has to run in order (channel → buses → Main LR), as a share of one core. More cores can't bring the load below it.</p>
${timeChart({ id: 'pct', t, duration: r.duration, lines: [{ key: 'path', label: 'critical path', color: '--series-1', values: col(4) }], yMax: Math.max(1.1, r.criticalPath.max), yFmt: (v) => `${Math.round(v * 100)}%`, ref: { value: 1, label: 'one core' } })}</div>

<h2>Warnings and errors</h2>
<div class="card">${eventStrip(r)}</div>

<h2>Event log</h2>
<div class="card events"><table><thead><tr><th>Elapsed</th><th>Time</th><th>Level</th><th>Kind</th><th>What happened</th></tr></thead><tbody>${evRows || '<tr><td colspan="5" class="muted">No events.</td></tr>'}</tbody></table>
${r.events.length >= 3000 ? '<p class="muted">The first 3,000 events are shown; events.csv has them all.</p>' : ''}</div>

<h2>System</h2>
<div class="card"><pre>${esc(r.system)}</pre><p class="muted">Raw data (one row per second): ${esc(r.folder)}</p></div>
</main></div>
<script>
// crosshair + readout on the time charts
document.querySelectorAll('figure[data-chart]').forEach(function (fig) {
  var d = JSON.parse(fig.getAttribute('data-chart'));
  var fmt = fig.getAttribute('data-fmt');
  var svg = fig.querySelector('svg'), hair = svg.querySelector('.hair'), hit = svg.querySelector('.hit'), tip = fig.querySelector('.tip');
  function show(e) {
    var box = svg.getBoundingClientRect(), sx = (e.clientX - box.left) * (d.W / box.width);
    var tt = (sx - d.L) / (d.W - d.L - d.R) * d.duration, best = 0;
    for (var i = 1; i < d.t.length; i++) if (Math.abs(d.t[i] - tt) < Math.abs(d.t[best] - tt)) best = i;
    if (!d.t.length) return;
    var px = d.L + (d.duration ? d.t[best] / d.duration : 0) * (d.W - d.L - d.R);
    hair.setAttribute('x1', px); hair.setAttribute('x2', px); hair.setAttribute('visibility', 'visible');
    while (tip.firstChild) tip.removeChild(tip.firstChild);
    var s = Math.round(d.t[best]), h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60);
    tip.appendChild(document.createTextNode((h ? h + ':' + String(m).padStart(2, '0') + ':' : m + ':') + String(s % 60).padStart(2, '0') + ' elapsed'));
    d.lines.forEach(function (l) {
      var v = l.values[best], row = document.createElement('div'), b = document.createElement('b');
      b.textContent = v == null || isNaN(v) ? '—' : fmt === 'mb' ? Math.round(v) + ' MB' : Math.round(v * 100) + '%';
      row.appendChild(b); row.appendChild(document.createTextNode(' ' + l.label)); tip.appendChild(row);
    });
    tip.hidden = false;
    var fx = (px / d.W) * box.width;
    tip.style.left = Math.min(box.width - tip.offsetWidth - 4, Math.max(0, fx + 10)) + 'px';
    tip.style.top = '8px';
  }
  function hide() { hair.setAttribute('visibility', 'hidden'); tip.hidden = true; }
  hit.addEventListener('pointermove', show); hit.addEventListener('pointerleave', hide);
});
</script>
</body></html>`;
}

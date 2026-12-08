import { GitHubClient, GitHubError } from './github.js';
import { parseRepoInput, computeMetrics, detectSources, fmtHours, fmtDate, SOURCE_DEFS, DAY } from './engine.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const state = {
  client: null,
  bundle: null,
  leadBySource: {},   // sourceKey -> lead data (cached compare results)
  leadHorizonBySource: {},
  result: null,
  owner: null, repo: null,
  compare: null,
};

function token() { return localStorage.getItem('dora-lens-token') || null; }

function setStatus(msg) {
  const el = $('status');
  if (!msg) { el.classList.add('hidden'); return; }
  el.textContent = msg;
  el.classList.remove('hidden');
}
function setError(msg) {
  const el = $('error');
  if (!msg) { el.classList.add('hidden'); return; }
  el.innerHTML = `<strong>Couldn’t analyse that repo.</strong> ${esc(msg)}`;
  el.classList.remove('hidden');
}

async function analyse(input, { compare = false } = {}) {
  const parsed = parseRepoInput(input);
  if (!parsed) { setError('Enter a repository as owner/repo or a github.com URL.'); return; }
  setError(null);
  $('analyse-btn').disabled = true;
  const client = new GitHubClient({ token: token() });
  const windowDays = Number($('window-select').value);
  try {
    setStatus(`Fetching ${parsed.owner}/${parsed.repo} from the GitHub API — repo, deployments, workflows, releases, tags, PRs…`);
    const bundle = await client.fetchBundle(parsed.owner, parsed.repo);
    const ranked = detectSources(bundle.sources, Date.now() - windowDays * DAY, Date.now());
    let chosen = ranked[0]?.key || 'merge';
    // Tag dates are fetched only if tags actually win detection.
    if (chosen === 'tag') { setStatus('Tags look like the deployment signal — fetching tag dates…'); await client.fetchTagDates(parsed.owner, parsed.repo, bundle.sources.tag); }
    // Release SHAs missing from the tags page are resolved only if
    // releases win detection (one call per tag, budgeted).
    if (chosen === 'release') { setStatus('Releases look like the deployment signal — resolving release tags to commits…'); await client.resolveReleaseShas(parsed.owner, parsed.repo, bundle, { horizon: Date.now() - 2 * windowDays * DAY }); }
    const leadBySource = {};
    if (chosen !== 'merge') {
      setStatus(`Detected source: ${ranked[0].short}. Mapping commits to deployments via the compare API…`);
      leadBySource[chosen] = await client.fetchLeadData(parsed.owner, parsed.repo, bundle.sources[chosen].events, { horizon: Date.now() - 2 * windowDays * DAY });
    }
    const result = computeMetrics(bundle, leadBySource[chosen] || null, {
      windowDays, sourceKey: chosen,
      excludeBots: $('bots-toggle').checked,
      definiteOnly: $('definite-toggle').checked,
    });
    if (compare) {
      state.compare = { bundle, result, lead: leadBySource[chosen] || null, apiCalls: client.calls };
      renderCompare();
    } else {
      Object.assign(state, { client, bundle, leadBySource, leadHorizonBySource: { [chosen]: Date.now() - 2 * windowDays * DAY }, result, owner: parsed.owner, repo: parsed.repo, compare: null });
      $('compare-results').classList.add('hidden');
      render();
    }
    setStatus(null);
  } catch (e) {
    setStatus(null);
    setError(e instanceof GitHubError ? e.message : `Unexpected error: ${e.message}`);
  } finally {
    $('analyse-btn').disabled = false;
  }
}

async function recalculate() {
  if (!state.bundle) return;
  const windowDays = Number($('window-select').value);
  const sourceKey = $('source-select').value;
  try {
    if (sourceKey === 'tag' && !state.bundle.sources.tag.datesFetched) {
      setStatus('Fetching tag dates…');
      await state.client.fetchTagDates(state.owner, state.repo, state.bundle.sources.tag);
    }
    const neededHorizon = Date.now() - 2 * windowDays * DAY;
    if (sourceKey !== 'merge' && (!state.leadBySource[sourceKey] || (state.leadHorizonBySource[sourceKey] ?? Infinity) > neededHorizon)) {
      if (sourceKey === 'release') {
        setStatus('Resolving release tags to commits…');
        await state.client.resolveReleaseShas(state.owner, state.repo, state.bundle, { horizon: neededHorizon });
      }
      setStatus(`Mapping commits for the ${SOURCE_DEFS[sourceKey].short} source via the compare API…`);
      state.leadBySource[sourceKey] = await state.client.fetchLeadData(
        state.owner, state.repo, state.bundle.sources[sourceKey].events,
        { horizon: neededHorizon },
      );
      state.leadHorizonBySource[sourceKey] = neededHorizon;
    }
    state.result = computeMetrics(state.bundle, state.leadBySource[sourceKey] || null, {
      windowDays, sourceKey,
      excludeBots: $('bots-toggle').checked,
      definiteOnly: $('definite-toggle').checked,
    });
    setStatus(null);
    render();
    if (state.compare) {
      state.compare.result = computeMetrics(state.compare.bundle, state.compare.lead, {
        windowDays, sourceKey: state.compare.result.sourceKey,
        excludeBots: $('bots-toggle').checked,
        definiteOnly: $('definite-toggle').checked,
      });
      renderCompare();
    }
  } catch (e) {
    setStatus(null);
    setError(e instanceof GitHubError ? e.message : e.message);
  }
}

function deltaHtml(pct, { invert = false, suffix = '% vs prev window' } = {}) {
  if (pct == null) return '';
  const good = invert ? pct < 0 : pct > 0;
  const cls = Math.abs(pct) < 1 ? 'delta-flat' : good ? 'delta-up' : 'delta-down';
  const arrow = pct > 0 ? '▲' : pct < 0 ? '▼' : '■';
  return `<span class="${cls}">${arrow} ${Math.abs(pct).toFixed(0)}${suffix}</span>`;
}

function kpiCard(key, title, valueHtml, subHtml, metric, deltaHtmlStr) {
  const band = metric.insufficient
    ? '<span class="pill">Insufficient data (n&lt;5)</span>'
    : `<span class="pill band-${metric.band}">${metric.band}</span>`;
  const confPct = Math.round(metric.confidence * 100);
  return `<button class="kpi band-${metric.insufficient ? 'none' : metric.band}" data-drill="${key}" title="Show your work">
    <h3>${title}</h3>
    <div class="value">${metric.insufficient ? '—' : valueHtml}</div>
    <div class="sub">${subHtml}${deltaHtmlStr ? `<br>${deltaHtmlStr}` : ''}</div>
    <div class="meta">${band}<span class="pill">n=${metric.n}</span>
    <span class="pill conf-${metric.badge}" title="Confidence = source confidence × coverage × min(1, n/20)"><i class="conf-ring" style="--p:${confPct}" aria-hidden="true"></i>${metric.badge} confidence ${confPct}%</span></div>
  </button>`;
}

// Count-up the numeric part of each KPI value (e.g. "47h", "0.8/wk", "12.5%").
// Skipped entirely when the visitor prefers reduced motion.
function animateValues() {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  document.querySelectorAll('#kpis .value').forEach((el) => {
    const match = el.textContent.trim().match(/^([\d,]+(?:\.\d+)?)(.*)$/);
    if (!match) return;
    const target = Number(match[1].replace(/,/g, ''));
    const suffix = match[2];
    const decimals = (match[1].split('.')[1] || '').length;
    const start = performance.now();
    const duration = 750;
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - (1 - t) ** 3;
      el.textContent = (target * eased).toFixed(decimals) + suffix;
      if (t < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

let chartSeq = 0;
function chartGrid(w, h, pad) {
  return [0.25, 0.5, 0.75].map((f) => {
    const y = 14 + f * (h - 38);
    return `<line x1="${pad}" x2="${w - 6}" y1="${y}" y2="${y}" stroke="rgba(148,184,255,.12)" stroke-dasharray="3 5"/>`;
  }).join('') + `<line x1="${pad}" x2="${w - 6}" y1="${h - 22}" y2="${h - 22}" stroke="rgba(148,184,255,.3)"/>`;
}

function barChart(data, { color = '#22d3ee', color2 = '#818cf8', fmt = (v) => v } = {}) {
  const max = Math.max(1, ...data.map((d) => d.value ?? 0));
  const w = 340, h = 130, pad = 22, bw = (w - pad) / data.length;
  const gid = `bar-grad-${++chartSeq}`;
  const bars = data.map((d, i) => {
    const bh = d.value == null ? 0 : Math.max(2, (d.value / max) * (h - 40));
    return `<rect x="${pad + i * bw + 2}" y="${h - 22 - bh}" width="${Math.max(3, bw - 4)}" height="${bh}" rx="3.5" fill="${d.failed ? '#fb7185' : `url(#${gid})`}"><title>${esc(d.label)}: ${esc(fmt(d.value))}</title></rect>`;
  }).join('');
  const labels = data.filter((_, i) => i % Math.ceil(data.length / 6) === 0)
    .map((d) => `<text x="${pad + data.indexOf(d) * bw}" y="${h - 6}" fill="#6d81a8" font-size="9">${esc(d.label)}</text>`).join('');
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img"><defs><linearGradient id="${gid}" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="${color2}" stop-opacity=".55"/><stop offset="1" stop-color="${color}"/></linearGradient></defs>${chartGrid(w, h, pad)}${bars}${labels}</svg>`;
}

function lineChart(data, { color = '#34d399', fmt = (v) => v } = {}) {
  const pts = data.map((d, i) => ({ ...d, i })).filter((d) => d.value != null);
  if (pts.length < 2) return '<p class="muted small">Not enough weekly samples yet (needs ≥3 commits or ≥1 deployment per week).</p>';
  const max = Math.max(...pts.map((d) => d.value)) * 1.15 || 1;
  const w = 340, h = 130, pad = 26;
  const gid = `line-grad-${++chartSeq}`;
  const x = (i) => pad + (i / Math.max(1, data.length - 1)) * (w - pad - 8);
  const y = (v) => h - 24 - (v / max) * (h - 44);
  const path = pts.map((d, i) => `${i ? 'L' : 'M'}${x(d.i).toFixed(1)},${y(d.value).toFixed(1)}`).join(' ');
  const area = `${path} L${x(pts[pts.length - 1].i).toFixed(1)},${h - 22} L${x(pts[0].i).toFixed(1)},${h - 22} Z`;
  const dots = pts.map((d) => `<circle cx="${x(d.i)}" cy="${y(d.value)}" r="3.5" fill="${d.failed ? '#fb7185' : color}" stroke="#050914" stroke-width="1.4"><title>${esc(d.label)}: ${esc(fmt(d.value))}</title></circle>`).join('');
  return `<svg class="chart" viewBox="0 0 ${w} ${h}" role="img"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${color}" stop-opacity=".34"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></linearGradient></defs>${chartGrid(w, h, pad)}<path d="${area}" fill="url(#${gid})"/><path d="${path}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>${dots}
    <text x="${pad}" y="${h - 6}" fill="#6d81a8" font-size="9">${esc(data[0].label)}</text>
    <text x="${w - 44}" y="${h - 6}" fill="#6d81a8" font-size="9">${esc(data[data.length - 1].label)}</text></svg>`;
}

function render() {
  const { bundle, result, client } = state;
  const m = result.metrics;
  $('empty-state').classList.add('hidden');
  $('results').classList.remove('hidden');
  $('drilldown').classList.add('hidden');

  $('repo-title').innerHTML = `<a href="${esc(bundle.repo.url)}" target="_blank" rel="noopener">${esc(bundle.repo.fullName)}</a>`;
  const rl = client.rateLimit;
  $('repo-meta').textContent =
    `★ ${bundle.repo.stars.toLocaleString()} · default branch ${bundle.repo.defaultBranch}` +
    `${bundle.repo.language ? ` · ${bundle.repo.language}` : ''} · window ${result.windowDays} days` +
    ` · analysed ${new Date(bundle.fetchedAt).toLocaleTimeString()} · ${client.calls} GitHub API calls` +
    (rl.remaining != null ? ` · rate limit ${rl.remaining}/${rl.limit} remaining` : '');

  const sel = $('source-select');
  sel.innerHTML = result.ranked.map((r) =>
    `<option value="${r.key}" ${r.key === result.sourceKey ? 'selected' : ''}>${esc(r.short)} — ${r.count} in window · confidence ${Math.round(r.confidence * 100)}%</option>`).join('');
  $('source-note').textContent = `${result.sourceLabel}. Detection score ranks all five signals; override any time — recalculation reuses fetched data (compare mapping is cached per source).`;

  $('kpis').innerHTML = [
    kpiCard('frequency', 'Deployment frequency',
      m.frequency.perWeek >= 10 ? `${m.frequency.perWeek.toFixed(0)}/wk` : `${m.frequency.perWeek.toFixed(1)}/wk`,
      `${m.frequency.count} deployments in ${result.windowDays}d${m.frequency.medianGapDays != null ? ` · median gap ${m.frequency.medianGapDays.toFixed(1)}d` : ''}`,
      m.frequency, deltaHtml(m.frequency.deltaPct)),
    kpiCard('lead', 'Lead time for changes (P50)',
      fmtHours(m.lead.p50),
      `P75 ${fmtHours(m.lead.p75)} · P90 ${fmtHours(m.lead.p90)} · ${m.lead.n} commits`,
      m.lead, deltaHtml(m.lead.deltaPct, { invert: true })),
    kpiCard('cfr', 'Change failure rate',
      m.cfr.value == null ? '—' : `${m.cfr.value.toFixed(1)}%`,
      `${m.cfr.failed} failed of ${m.cfr.total} (${m.cfr.definite} definite, ${m.cfr.likely} likely)`,
      m.cfr, m.cfr.deltaPts == null ? '' : deltaHtml(m.cfr.deltaPts, { invert: true, suffix: ' pts vs prev window' })),
    kpiCard('recovery', 'Failed deployment recovery (median)',
      fmtHours(m.recovery.medianHours),
      `${m.recovery.recovered} recovered · ${m.recovery.open} open`,
      m.recovery, ''),
  ].join('');
  document.querySelectorAll('[data-drill]').forEach((el) => el.addEventListener('click', () => showDrilldown(el.dataset.drill)));
  animateValues();

  $('chart-freq').innerHTML = barChart(result.weekly.map((w) => ({ label: w.label, value: w.deployments, failed: w.failed > 0 })), { fmt: (v) => `${v} deployments` });
  $('chart-lead').innerHTML = lineChart(result.weekly.map((w) => ({ label: w.label, value: w.leadP50 })), { fmt: (v) => fmtHours(v) });
  $('chart-cfr').innerHTML = lineChart(result.weekly.map((w) => ({ label: w.label, value: w.cfr, failed: w.failed > 0 })), { color: '#fbbf24', fmt: (v) => `${v?.toFixed(1)}%` });

  const st = result.stages;
  if (st.prOpenToMergeP50 != null || st.mergeToDeployP50 != null) {
    const pr = st.prOpenToMergeP50 ?? 0, dep = st.mergeToDeployP50 ?? 0, total = pr + dep || 1;
    const prPct = (pr / total) * 100, depPct = (dep / total) * 100;
    // In-bar labels need ~30% of the bar to fit; narrower segments rely on the legend.
    const prLabel = prPct >= 30 ? `PR open → merged ${fmtHours(pr)}` : '';
    const depLabel = depPct >= 30 ? `Merge → deploy ${fmtHours(dep)}` : '';
    $('stages').innerHTML = `
      <div class="stage-bar">
        <div class="stage-pr" style="width:${prPct}%" title="PR open → merged ${fmtHours(pr)}">${prLabel}</div>
        <div class="stage-deploy" style="width:${depPct}%" title="Merge → deploy ${fmtHours(dep)}">${depLabel}</div>
      </div>
      <div class="stage-legend">
        <span><span class="stage-dot pr"></span>PR open → merged <b>${fmtHours(pr)}</b> (${prPct.toFixed(0)}%)</span>
        <span><span class="stage-dot deploy"></span>Merge → deploy <b>${fmtHours(dep)}</b> (${depPct.toFixed(0)}%)</span>
      </div>
      <p class="muted small">Median stages across ${st.n} merged PRs. ${esc(st.note)}</p>`;
  } else {
    $('stages').innerHTML = '<p class="muted">Not enough merged PRs mapped to deployments in this window to split the stages honestly.</p>';
  }

  $('insights').innerHTML = result.insights.length
    ? result.insights.map((i) => `<li>${esc(i.text)}</li>`).join('')
    : '<li class="muted">No strong patterns flagged in this window.</li>';

  renderTimeline(result);
  renderMethodology(result);
}

function renderTimeline(result) {
  const el = $('timeline');
  const deps = result.deployments;
  $('timeline-detail').innerHTML = '';
  if (!deps.length) {
    el.innerHTML = '<p class="muted">No deployments from this source in the window. Try switching the deployment source above.</p>';
    return;
  }
  const failedById = new Map(result.allFailuresInWindow.map((f) => [f.deployment.id, f]));
  const start = result.windowStart, end = Date.now();
  el.innerHTML = deps.map((d, i) => {
    const left = ((d.time - start) / (end - start)) * 100;
    const top = 12 + (i % 3) * 24;
    const f = failedById.get(d.id);
    const cls = f ? (f.certainty === 'definite' ? 'failed' : 'likely') : '';
    return `<button class="tl-dot ${cls}" style="left:${left}%;top:${top}px" data-dep="${esc(d.id)}" title="${esc(d.label)} · ${fmtDate(d.time)}${f ? ` · FAILED (${f.certainty})` : ''}"></button>`;
  }).join('') + `<div class="tl-axis" style="position:absolute;left:0;right:0;bottom:-22px"><span>${fmtDate(start)}</span><span>${fmtDate(end)}</span></div>`;
  el.querySelectorAll('[data-dep]').forEach((dot) => dot.addEventListener('click', () => {
    const d = deps.find((x) => x.id === dot.dataset.dep);
    const f = failedById.get(d.id);
    const commits = state.result.leadSamples.filter((s) => s.deploymentId === d.id);
    $('timeline-detail').innerHTML = `<div style="margin-top:30px">
      <strong>${esc(d.label)}</strong> · ${new Date(d.time).toLocaleString()} · SHA <code>${esc((d.sha || '').slice(0, 8))}</code>
      ${d.url ? `· <a href="${esc(d.url)}" target="_blank" rel="noopener">evidence ↗</a>` : ''}
      ${f ? `<br><span style="color:var(--low)">Failed (${f.certainty})</span> — detected ${new Date(f.detectedAt).toLocaleString()}` +
        (f.open ? ', still open (no healthy deployment after detection)' : `, recovered in ${fmtHours(f.recoveryHours)}`) +
        '<ul>' + f.signals.map((s) => `<li>${esc(s.label)} (${s.certainty})${s.evidenceUrl ? ` — <a href="${esc(s.evidenceUrl)}" target="_blank" rel="noopener">evidence ↗</a>` : ''}</li>`).join('') + '</ul>' : ''}
      ${commits.length ? `<p class="muted small">${commits.length} shipped commits mapped to this deployment; slowest lead time ${fmtHours(Math.max(...commits.map((c) => c.hours)))}.</p>` : ''}
    </div>`;
  }));
}

function showDrilldown(key) {
  const r = state.result;
  const el = $('drilldown');
  let html = '';
  if (key === 'frequency') {
    html = `<h3>Show your work — deployments (${r.deployments.length})</h3><div class="scroll-x"><table>
      <tr><th>Date</th><th>Deployment</th><th>SHA</th><th>Evidence</th></tr>
      ${r.deployments.map((d) => `<tr><td>${fmtDate(d.time)}</td><td>${esc(d.label)}</td><td><code>${esc((d.sha || '—').slice(0, 8))}</code></td><td>${d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">open ↗</a>` : '—'}</td></tr>`).join('')}
      </table></div>`;
  } else if (key === 'lead') {
    const rows = r.leadSamples.slice(0, 50);
    html = `<h3>Show your work — slowest shipped commits (top ${rows.length} of ${r.leadSamples.length})</h3>
      ${r.metrics.lead.note ? `<p class="muted small">${esc(r.metrics.lead.note)}</p>` : ''}
      <div class="scroll-x"><table><tr><th>Lead time</th><th>Commit</th><th>Author</th><th>Authored</th><th>Deployed</th></tr>
      ${rows.map((s) => `<tr><td>${fmtHours(s.hours)}</td><td><a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(s.message.slice(0, 70))}</a></td><td>${esc(s.login || '—')}${s.isBot ? ' (bot)' : ''}</td><td>${fmtDate(s.authoredAt)}</td><td>${fmtDate(s.deployedAt)}</td></tr>`).join('')}
      </table></div>
      <p class="muted small">Data quality: ${r.dataQuality.pairsUsed} compare pairs used, ${r.dataQuality.skippedPairs} skipped (missing/force-pushed SHAs), ${r.dataQuality.cappedCommits} commits beyond the compare cap, ${r.dataQuality.truncatedPairs} older pairs beyond the API budget cap${r.dataQuality.unresolvedReleaseShas ? `, ${r.dataQuality.unresolvedReleaseShas} release tag(s) could not be resolved to a commit and were excluded from lead pairs` : ''}.</p>`;
  } else if (key === 'cfr' || key === 'recovery') {
    html = `<h3>Show your work — failed deployments (${r.allFailuresInWindow.length})</h3>
      ${r.allFailuresInWindow.length ? `<div class="scroll-x"><table><tr><th>Deployment</th><th>Certainty</th><th>Signals (evidence)</th><th>Detected</th><th>Recovery</th></tr>
      ${r.allFailuresInWindow.map((f) => `<tr><td>${esc(f.deployment.label)}<br><span class="muted small">${fmtDate(f.deployment.time)}</span></td>
        <td>${f.certainty}</td>
        <td>${f.signals.map((s) => `${esc(s.label)}${s.evidenceUrl ? ` <a href="${esc(s.evidenceUrl)}" target="_blank" rel="noopener">↗</a>` : ''}`).join('<br>')}</td>
        <td>${fmtDate(f.detectedAt)}</td>
        <td>${f.open ? '<span style="color:var(--low)">open</span>' : fmtHours(f.recoveryHours)}</td></tr>`).join('')}
      </table></div>` : '<p class="muted">No failures detected by any of the five signals in this window.</p>'}`;
  }
  el.innerHTML = html;
  el.classList.remove('hidden');
  el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
}

function renderMethodology(result) {
  const dq = result.dataQuality;
  $('methodology-body').innerHTML = `<ul>
    <li><strong>Deployment source:</strong> ${esc(result.sourceLabel)} (base confidence ${Math.round(result.sourceConfidence * 100)}%). Detection ranks five signals — Deployments API 90%, workflow runs 70%, releases 60%, tags 40%, merge proxy 20% — scored by log-scaled count × confidence × cadence regularity, so a high-volume proxy can't outvote a real signal.</li>
    <li><strong>Deployment frequency</strong> = successful deployments ÷ ${result.windowDays} days. <strong>Lead time</strong> = first deployment containing a commit (compare API between consecutive deployment SHAs) minus commit author date; P50/P75/P90, never a mean.</li>
    <li><strong>Change failure rate</strong> = flagged deployments ÷ total attempts. Signals: failed status, revert, rollback (definite); hotfix release within 72h, incident-labelled issue (likely). <strong>Recovery</strong> = next healthy deployment minus detection time; unrecovered failures stay open. For hotfix/rollback signals the detection moment is unobservable, so recovery is measured from the failed deployment to the fix shipping.</li>
    <li><strong>Confidence</strong> per metric = source confidence × coverage × min(1, n/20). Bands are reference bands from DORA research. n &lt; 5 is shown as insufficient data.</li>
    <li><strong>Data quality:</strong> ${dq.pairsUsed} compare pairs, ${dq.skippedPairs} skipped pairs, ${dq.cappedCommits} capped commits, ${dq.truncatedPairs} pairs beyond budget. Bots ${$('bots-toggle').checked ? 'excluded' : 'included'}; failures counted: ${$('definite-toggle').checked ? 'definite only' : 'definite + likely'}.</li>
    <li><strong>Limits:</strong> public repos only; deployments that happen outside GitHub (Jenkins, Argo CD) are invisible and fall back to lower-confidence signals — which the UI says out loud.</li>
  </ul>`;
}

function renderCompare() {
  const a = state.result, b = state.compare.result;
  const row = (label, va, vb) => `<tr><td>${label}</td><td>${va}</td><td>${vb}</td></tr>`;
  const fmtM = (r, key, fmt) => r.metrics[key].insufficient ? `insufficient (n=${r.metrics[key].n})` : `${fmt(r.metrics[key])} · ${r.metrics[key].band}`;
  $('compare-results').innerHTML = `<h3>Comparison — ${esc(state.bundle.repo.fullName)} vs ${esc(state.compare.bundle.repo.fullName)}</h3>
    <p class="muted small">Sources: ${esc(a.sourceLabel)} vs ${esc(b.sourceLabel)}. Compare bands and confidence, not just raw numbers — different deployment signals are not perfectly commensurable.</p>
    <div class="scroll-x"><table><tr><th>Metric (${a.windowDays}d)</th><th>${esc(state.bundle.repo.fullName)}</th><th>${esc(state.compare.bundle.repo.fullName)}</th></tr>
    ${row('Deployments / week', fmtM(a, 'frequency', (m) => m.perWeek.toFixed(1)), fmtM(b, 'frequency', (m) => m.perWeek.toFixed(1)))}
    ${row('Lead time P50', fmtM(a, 'lead', (m) => fmtHours(m.p50)), fmtM(b, 'lead', (m) => fmtHours(m.p50)))}
    ${row('Change failure rate', fmtM(a, 'cfr', (m) => `${m.value.toFixed(1)}%`), fmtM(b, 'cfr', (m) => `${m.value.toFixed(1)}%`))}
    ${row('Recovery median', fmtM(a, 'recovery', (m) => fmtHours(m.medianHours)), fmtM(b, 'recovery', (m) => fmtHours(m.medianHours)))}
    </table></div>`;
  $('compare-results').classList.remove('hidden');
}

// ---- wiring ---------------------------------------------------------------
$('analyse-form').addEventListener('submit', (e) => { e.preventDefault(); analyse($('repo-input').value); });
document.querySelectorAll('.chip').forEach((c) => c.addEventListener('click', () => {
  $('repo-input').value = c.dataset.repo;
  analyse(c.dataset.repo);
}));
$('window-select').addEventListener('change', recalculate);
$('bots-toggle').addEventListener('change', recalculate);
$('definite-toggle').addEventListener('change', recalculate);
$('source-select').addEventListener('change', recalculate);
$('compare-toggle').addEventListener('change', (e) => $('compare-form').classList.toggle('hidden', !e.target.checked));
$('compare-form').addEventListener('submit', (e) => { e.preventDefault(); analyse($('compare-input').value, { compare: true }); });
$('token-save').addEventListener('click', () => {
  const v = $('token-input').value.trim();
  if (v) localStorage.setItem('dora-lens-token', v);
  $('token-input').value = '';
  setStatus(v ? 'Token saved in your browser. Re-run the analysis to use the higher rate limit.' : 'No token entered.');
});
$('token-clear').addEventListener('click', () => { localStorage.removeItem('dora-lens-token'); setStatus('Token cleared.'); });

// Deep link: ?repo=owner/repo&window=90 — prefill only. Analysis runs solely
// on submit / chip click, so opening the page never burns the visitor's
// unauthenticated GitHub API quota (~37 of 60 calls for a typical repo).
const params = new URLSearchParams(location.search);
if (params.get('window')) $('window-select').value = params.get('window');
$('repo-input').value = params.get('repo') || 'cli/cli';

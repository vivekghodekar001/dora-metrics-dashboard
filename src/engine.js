// DORA Lens metrics engine — pure functions, no I/O.
// Shared by the web UI, the CLI and the unit tests.

export const DAY = 86400000;
export const HOUR = 3600000;

export const SOURCE_DEFS = {
  deployments: { label: 'GitHub Deployments API (production environment)', short: 'Deployments API', confidence: 0.9 },
  workflow:    { label: 'Deploy / release workflow runs on the default branch', short: 'Workflow runs', confidence: 0.7 },
  release:     { label: 'Published GitHub releases', short: 'Releases', confidence: 0.6 },
  tag:         { label: 'Semver tags', short: 'Tags', confidence: 0.4 },
  merge:       { label: 'Merges to default branch (proxy — assumes every merge deploys)', short: 'Merge proxy', confidence: 0.2 },
};
export const SOURCE_ORDER = ['deployments', 'workflow', 'release', 'tag', 'merge'];

// Reference bands from DORA research (older cluster style). Thresholds live
// here, in one config object, so they can be updated when DORA republishes.
export const BANDS = {
  // deploys per day: elite > 1/day, high >= 1/week, medium >= 1/month
  frequency: [ { band: 'Elite', min: 1 }, { band: 'High', min: 1 / 7 }, { band: 'Medium', min: 1 / 30 }, { band: 'Low', min: 0 } ],
  // lead time hours: elite < 1 day, high < 1 week, medium < 1 month
  lead:      [ { band: 'Elite', max: 24 }, { band: 'High', max: 24 * 7 }, { band: 'Medium', max: 24 * 30 }, { band: 'Low', max: Infinity } ],
  // change failure rate %: elite <= 5, high <= 10, medium <= 15 (approx.), else low
  cfr:       [ { band: 'Elite', max: 5 }, { band: 'High', max: 10 }, { band: 'Medium', max: 20 }, { band: 'Low', max: Infinity } ],
  // recovery hours: elite < 1h, high < 1 day, medium < 1 week
  recovery:  [ { band: 'Elite', max: 1 }, { band: 'High', max: 24 }, { band: 'Medium', max: 24 * 7 }, { band: 'Low', max: Infinity } ],
};

export function bandFor(metric, value) {
  if (value == null || Number.isNaN(value)) return null;
  const table = BANDS[metric];
  for (const row of table) {
    if (row.min !== undefined && value >= row.min) return row.band;
    if (row.max !== undefined && value <= row.max) return row.band;
  }
  return 'Low';
}

export function parseRepoInput(input) {
  if (!input) return null;
  let s = String(input).trim();
  s = s.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const [owner, repo] = parts;
  if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(repo)) return null;
  return { owner, repo };
}

const BOT_RE = /^(dependabot|renovate|github-actions|greenkeeper|snyk-bot|imgbot|allcontributors|mergify|codecov|stale)(\[bot\])?$/i;
export function isBot(login) {
  if (!login) return false;
  return BOT_RE.test(login) || /\[bot\]$/i.test(login);
}

// Percentile with linear interpolation (same method as numpy's default).
export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank), hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}
export const median = (values) => percentile(values, 50);

export function confidenceScore(sourceConfidence, coverage, n) {
  const c = Math.max(0, Math.min(1, coverage ?? 1));
  return sourceConfidence * c * Math.min(1, n / 20);
}
export function confidenceBadge(score) {
  if (score >= 0.7) return 'High';
  if (score >= 0.4) return 'Medium';
  return 'Low';
}

// Regularity of a deployment cadence: 1 = perfectly even intervals.
export function regularity(timesMs) {
  if (timesMs.length < 3) return 0.6;
  const sorted = [...timesMs].sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < sorted.length; i++) gaps.push(sorted[i] - sorted[i - 1]);
  const mean = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  if (mean === 0) return 0.6;
  const sd = Math.sqrt(gaps.reduce((a, g) => a + (g - mean) ** 2, 0) / gaps.length);
  const cv = sd / mean; // coefficient of variation
  return Math.max(0.3, 1 - Math.min(1, cv) * 0.7);
}

// Detection score. Count is log-scaled and confidence is raised to 1.5 on
// purpose: a merge proxy with 500 events must not outvote a releases signal
// with 12 just by volume — the blueprint's raw count × confidence does
// exactly that, which is wrong. Confidence tier dominates; volume and
// cadence regularity break ties within a tier.
export function scoreSource(count, confidence, timesMs) {
  if (count === 0) return 0;
  return Math.log2(1 + count) * confidence ** 1.5 * (0.7 + 0.3 * regularity(timesMs));
}

// Rank every source for the window. `sources` maps key -> {events, failedEvents, confidence?}
export function detectSources(sources, windowStart, now) {
  return SOURCE_ORDER.map((key) => {
    const src = sources[key] || { events: [], failedEvents: [] };
    const inWindow = (src.events || []).filter((e) => e.time >= windowStart && e.time <= now);
    const confidence = src.confidence ?? SOURCE_DEFS[key].confidence;
    return {
      key,
      label: src.label || SOURCE_DEFS[key].label,
      short: SOURCE_DEFS[key].short,
      confidence,
      count: inWindow.length,
      totalKnown: (src.events || []).length,
      score: scoreSource(inWindow.length, confidence, inWindow.map((e) => e.time)),
    };
  }).sort((a, b) => b.score - a.score);
}

const REVERT_RE = /^Revert\s+"|^revert(\([^)]*\))?!?:/i;
export function isRevertMessage(message) {
  return REVERT_RE.test(String(message || '').trim());
}

export function parseSemver(tag) {
  const m = String(tag || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
// A patch-only bump (x.y.Z where Z increased, x/y unchanged).
export function isPatchBump(prevTag, nextTag) {
  const a = parseSemver(prevTag), b = parseSemver(nextTag);
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && b[2] > a[2];
}

function latestDeploymentBefore(deployments, time, withinMs) {
  let best = null;
  for (const d of deployments) {
    if (d.time <= time && time - d.time <= withinMs && (!best || d.time > best.time)) best = d;
  }
  return best;
}

// Multi-signal failure detection. Returns one record per failed deployment,
// with every signal that fired and its evidence link.
export function detectFailures({ deployments, failedEvents = [], commits = [], prs = [], releases = [], incidentIssues = [], hotfixWindowMs = 72 * HOUR }) {
  const byId = new Map();
  const add = (deployment, signal) => {
    if (!deployment) return;
    if (!byId.has(deployment.id)) byId.set(deployment.id, { deployment, signals: [] });
    byId.get(deployment.id).signals.push(signal);
  };
  const sorted = [...deployments].sort((a, b) => a.time - b.time);

  // 1. Failed deployment statuses / failed workflow runs (definite).
  //    The failed attempt itself is the failed deployment.
  for (const f of failedEvents) {
    add(f, { type: 'failed-status', certainty: 'definite', detectedAt: f.time, evidenceUrl: f.url, label: f.label || 'Deployment status: failure' });
  }

  // 2. Rollback: a deployment whose SHA was already deployed earlier
  //    (and is not simply a redeploy of the immediately previous SHA).
  //    It indicts the deployment right before it.
  const seenSha = new Map();
  sorted.forEach((d, i) => {
    if (d.sha && seenSha.has(d.sha) && i > 0 && sorted[i - 1].sha !== d.sha) {
      add(sorted[i - 1], { type: 'rollback', certainty: 'definite', detectedAt: d.time, restoredAt: d.time, evidenceUrl: d.url, label: `Rolled back by ${d.label || 'later deployment'} to an older SHA` });
    }
    if (d.sha && !seenSha.has(d.sha)) seenSha.set(d.sha, d);
  });

  // 3. Revert commits / PRs (definite): attribute to the latest deployment
  //    shipped within the hotfix window before the revert appeared.
  for (const c of commits) {
    if (isRevertMessage(c.message)) {
      const target = latestDeploymentBefore(sorted, c.time, hotfixWindowMs);
      add(target, { type: 'revert', certainty: 'definite', detectedAt: c.time, evidenceUrl: c.url, label: `Revert commit: ${String(c.message).slice(0, 80)}` });
    }
  }
  for (const pr of prs) {
    if (isRevertMessage(pr.title)) {
      const t = pr.createdAt;
      const target = latestDeploymentBefore(sorted, t, hotfixWindowMs);
      add(target, { type: 'revert', certainty: 'definite', detectedAt: t, evidenceUrl: pr.url, label: `Revert PR #${pr.number}: ${String(pr.title).slice(0, 80)}` });
    }
  }

  // 4. Hotfix release: patch bump or "hotfix" in the name, within 72h of
  //    the previous deployment (likely). The hotfix itself is not failed;
  //    the deployment before it is.
  const relSorted = [...releases].sort((a, b) => a.time - b.time);
  relSorted.forEach((rel, i) => {
    const prev = relSorted[i - 1];
    const hotfixNamed = /hotfix/i.test(`${rel.tag} ${rel.name || ''}`);
    const patch = prev && isPatchBump(prev.tag, rel.tag);
    if ((hotfixNamed || patch) && prev && rel.time - prev.time <= hotfixWindowMs) {
      const target = latestDeploymentBefore(sorted, rel.time - 1, hotfixWindowMs + DAY);
      // Prefer flagging the previous release's own deployment record.
      const prevDeploy = sorted.filter((d) => Math.abs(d.time - prev.time) < 1000).pop() || target;
      if (prevDeploy && prevDeploy.time < rel.time) {
        add(prevDeploy, { type: 'hotfix', certainty: 'likely', detectedAt: rel.time, restoredAt: rel.time, evidenceUrl: rel.url, label: `${hotfixNamed ? 'Hotfix' : 'Patch'} release ${rel.tag} within 72h` });
      }
    }
  });

  // 5. Incident-labelled issues created within 72h after a deployment (likely).
  for (const issue of incidentIssues) {
    const target = latestDeploymentBefore(sorted, issue.createdAt, hotfixWindowMs);
    add(target, { type: 'incident-issue', certainty: 'likely', detectedAt: issue.createdAt, evidenceUrl: issue.url, label: `Incident issue #${issue.number}: ${String(issue.title).slice(0, 80)}` });
  }

  // Recovery: next healthy deployment after detection. A deployment counts
  // as healthy if it is not itself flagged failed.
  const failures = [...byId.values()].map(({ deployment, signals }) => {
    const certainty = signals.some((s) => s.certainty === 'definite') ? 'definite' : 'likely';
    const detectedAt = Math.min(...signals.map((s) => s.detectedAt));
    // For hotfix/rollback signals the detection moment is unobservable (the
    // fix shipping is the first visible event), so recovery is measured
    // from the failed deployment itself; other signals measure from
    // detection. This is stated in the methodology panel.
    const recoveryStart = Math.min(...signals.map((s) => (s.type === 'hotfix' || s.type === 'rollback' ? deployment.time : s.detectedAt)));
    return { deployment, signals, certainty, detectedAt, recoveryStart, restoredAt: null, recoveryHours: null, open: true };
  });
  const failedIds = new Set(failures.map((f) => f.deployment.id));
  for (const f of failures) {
    // A signal may carry its own restoration moment (the hotfix release or
    // the rollback deployment). Otherwise restoration is the next healthy
    // deployment after detection.
    const signalRestored = f.signals.filter((s) => s.restoredAt).map((s) => s.restoredAt);
    const next = sorted.find((d) => d.time > f.detectedAt && !failedIds.has(d.id) && d.id !== f.deployment.id);
    const candidates = [...signalRestored, ...(next ? [next.time] : [])];
    if (candidates.length) {
      f.restoredAt = Math.min(...candidates);
      f.recoveryHours = (f.restoredAt - f.recoveryStart) / HOUR;
      f.open = false;
      f.restoredBy = next && next.time === f.restoredAt ? next : null;
    }
  }
  return failures.sort((a, b) => a.deployment.time - b.deployment.time);
}

function weeklyBuckets(windowDays, now) {
  const weeks = Math.max(1, Math.ceil(windowDays / 7));
  const start = now - weeks * 7 * DAY;
  return Array.from({ length: weeks }, (_, i) => ({
    start: start + i * 7 * DAY,
    end: start + (i + 1) * 7 * DAY,
    label: new Date(start + i * 7 * DAY).toISOString().slice(5, 10),
  }));
}
const inBucket = (t, b) => t >= b.start && t < b.end;

// Main computation. `bundle` is the fetched data; `lead` is the
// commit-to-deployment mapping for the chosen source (may be null for the
// merge proxy, where lead time is approximated from PR lifetimes).
export function computeMetrics(bundle, lead, options = {}) {
  const now = options.now ?? Date.now();
  const windowDays = options.windowDays ?? 90;
  const excludeBots = options.excludeBots ?? true;
  const definiteOnly = options.definiteOnly ?? false;
  const windowStart = now - windowDays * DAY;
  const prevStart = now - 2 * windowDays * DAY;

  const ranked = detectSources(bundle.sources, windowStart, now);
  const sourceKey = options.sourceKey || ranked[0]?.key || 'merge';
  const src = bundle.sources[sourceKey] || { events: [], failedEvents: [] };
  const sourceConfidence = src.confidence ?? SOURCE_DEFS[sourceKey].confidence;
  const allDeployments = [...(src.events || [])].sort((a, b) => a.time - b.time);
  const deployments = allDeployments.filter((d) => d.time >= windowStart && d.time <= now);
  const prevDeployments = allDeployments.filter((d) => d.time >= prevStart && d.time < windowStart);
  const failedEvents = (src.failedEvents || []).filter((d) => d.time >= prevStart && d.time <= now);

  // ---- Lead time samples -------------------------------------------------
  let samples = [];
  let leadCoverage = 1;
  let leadNote = null;
  if (sourceKey === 'merge') {
    // Proxy: PR lifetime stands in for commit-to-production.
    samples = (bundle.prs || [])
      .filter((p) => p.mergedAt && p.mergedAt >= prevStart && p.mergedAt <= now)
      .map((p) => ({
        sha: p.mergeSha, login: p.author, isBot: p.isBot, message: p.title, url: p.url,
        authoredAt: p.createdAt, deployedAt: p.mergedAt, deploymentId: `pr-${p.number}`,
        hours: (p.mergedAt - p.createdAt) / HOUR,
      }));
    leadNote = 'Approximated from PR open → merge (merge proxy source).';
  } else if (lead?.samples) {
    samples = lead.samples.map((s) => ({ ...s, hours: (s.deployedAt - s.authoredAt) / HOUR }));
    const mapped = lead.samples.length;
    leadCoverage = mapped + (lead.skippedCommits || 0) > 0 ? mapped / (mapped + (lead.skippedCommits || 0)) : 1;
    if (lead.truncatedPairs) leadNote = `Compare budget reached: lead time uses the most recent ${lead.pairsUsed} deployment pairs.`;
  }
  const botSamples = samples.filter((s) => s.isBot);
  const usable = samples.filter((s) => s.hours >= 0 && (!excludeBots || !s.isBot));
  const windowSamples = usable.filter((s) => s.deployedAt >= windowStart && s.deployedAt <= now);
  const prevSamples = usable.filter((s) => s.deployedAt >= prevStart && s.deployedAt < windowStart);
  const leadHours = windowSamples.map((s) => s.hours);

  // ---- Failures ----------------------------------------------------------
  const shippedCommits = (lead?.samples || []).map((s) => ({
    message: s.message, time: s.committedAt ?? s.deployedAt, url: s.url, sha: s.sha,
  }));
  const failuresAll = detectFailures({
    deployments: allDeployments.filter((d) => d.time >= prevStart && d.time <= now),
    failedEvents,
    commits: shippedCommits,
    prs: bundle.prs || [],
    releases: bundle.releasesAll || [],
    incidentIssues: bundle.incidentIssues || [],
  });
  const failures = failuresAll.filter((f) => f.deployment.time >= windowStart);
  const prevFailures = failuresAll.filter((f) => f.deployment.time >= prevStart && f.deployment.time < windowStart);
  const counted = (list) => list.filter((f) => !definiteOnly || f.certainty === 'definite');
  const failedInWindow = counted(failures);
  const totalAttempts = deployments.length + failedEvents.filter((f) => f.time >= windowStart).length;
  const prevAttempts = prevDeployments.length + failedEvents.filter((f) => f.time >= prevStart && f.time < windowStart).length;

  // ---- The four metrics --------------------------------------------------
  const freqPerDay = deployments.length / windowDays;
  const prevFreqPerDay = prevDeployments.length / windowDays;
  const gaps = [];
  for (let i = 1; i < deployments.length; i++) gaps.push((deployments[i].time - deployments[i - 1].time) / DAY);

  const cfr = totalAttempts ? (failedInWindow.length / totalAttempts) * 100 : null;
  const prevCfr = prevAttempts ? (counted(prevFailures).length / prevAttempts) * 100 : null;

  const recoveries = failedInWindow.filter((f) => !f.open).map((f) => f.recoveryHours);
  const openFailures = failedInWindow.filter((f) => f.open);

  const mk = (value, n, coverage, bandMetric) => ({
    value,
    n,
    insufficient: n < 5,
    confidence: confidenceScore(sourceConfidence, coverage, n),
    badge: confidenceBadge(confidenceScore(sourceConfidence, coverage, n)),
    band: n < 5 ? null : bandFor(bandMetric, value),
  });

  const metrics = {
    frequency: {
      ...mk(freqPerDay, deployments.length, 1, 'frequency'),
      perWeek: freqPerDay * 7,
      count: deployments.length,
      medianGapDays: gaps.length ? median(gaps) : null,
      deltaPct: prevFreqPerDay > 0 ? ((freqPerDay - prevFreqPerDay) / prevFreqPerDay) * 100 : null,
    },
    lead: {
      ...mk(percentile(leadHours, 50), windowSamples.length, leadCoverage, 'lead'),
      p50: percentile(leadHours, 50),
      p75: percentile(leadHours, 75),
      p90: percentile(leadHours, 90),
      deltaPct: prevSamples.length >= 5 && percentile(leadHours, 50)
        ? ((percentile(leadHours, 50) - percentile(prevSamples.map((s) => s.hours), 50)) / percentile(prevSamples.map((s) => s.hours), 50)) * 100
        : null,
      note: leadNote,
      botShare: samples.length ? botSamples.length / samples.length : 0,
    },
    cfr: {
      ...mk(cfr, totalAttempts, 1, 'cfr'),
      failed: failedInWindow.length,
      definite: failures.filter((f) => f.certainty === 'definite').length,
      likely: failures.filter((f) => f.certainty === 'likely').length,
      total: totalAttempts,
      deltaPts: cfr != null && prevCfr != null && prevAttempts >= 5 ? cfr - prevCfr : null,
    },
    recovery: {
      ...mk(median(recoveries), failedInWindow.length, 1, 'recovery'),
      medianHours: median(recoveries),
      recovered: recoveries.length,
      open: openFailures.length,
    },
  };

  // ---- Weekly trends -----------------------------------------------------
  const buckets = weeklyBuckets(windowDays, now);
  const weekly = buckets.map((b) => {
    const deps = deployments.filter((d) => inBucket(d.time, b));
    const fails = failedInWindow.filter((f) => inBucket(f.deployment.time, b));
    const attempts = deps.length + failedEvents.filter((f) => inBucket(f.time, b)).length;
    const leadInWeek = windowSamples.filter((s) => inBucket(s.deployedAt, b)).map((s) => s.hours);
    return {
      label: b.label,
      deployments: deps.length,
      failed: fails.length,
      cfr: attempts ? (fails.length / attempts) * 100 : null,
      leadP50: leadInWeek.length >= 3 ? percentile(leadInWeek, 50) : null,
    };
  });

  // ---- Lead-time stage breakdown (approximated, honestly labelled) -------
  const deployTimeBySha = new Map();
  for (const s of samples) if (s.sha) deployTimeBySha.set(s.sha, s.deployedAt);
  const stageRows = (bundle.prs || [])
    .filter((p) => p.mergedAt && p.mergedAt >= windowStart && (!excludeBots || !p.isBot))
    .map((p) => {
      const deployedAt = p.mergeSha ? deployTimeBySha.get(p.mergeSha) : null;
      return {
        number: p.number,
        prOpenToMergeH: (p.mergedAt - p.createdAt) / HOUR,
        mergeToDeployH: deployedAt && deployedAt >= p.mergedAt ? (deployedAt - p.mergedAt) / HOUR : null,
      };
    });
  const prStage = stageRows.map((r) => r.prOpenToMergeH);
  const deployStage = stageRows.filter((r) => r.mergeToDeployH != null).map((r) => r.mergeToDeployH);
  const stages = {
    n: stageRows.length,
    prOpenToMergeP50: prStage.length >= 5 ? median(prStage) : null,
    mergeToDeployP50: deployStage.length >= 5 ? median(deployStage) : null,
    note: 'Pickup + review are combined (PR open → merged) and coding time is not separable from public data without per-PR review calls; treat as an approximation.',
  };

  // ---- Insights ----------------------------------------------------------
  const insights = buildInsights({ metrics, deployments, failures: failedInWindow, sourceKey, sourceConfidence, stages, windowDays });

  return {
    sourceKey,
    sourceLabel: src.label || SOURCE_DEFS[sourceKey].label,
    sourceConfidence,
    ranked,
    windowDays,
    windowStart,
    deployments,
    failures: failedInWindow,
    allFailuresInWindow: failures,
    leadSamples: [...windowSamples].sort((a, b) => b.hours - a.hours),
    metrics,
    weekly,
    stages,
    insights,
    dataQuality: {
      skippedCommits: lead?.skippedCommits || 0,
      skippedPairs: lead?.skippedPairs || 0,
      cappedCommits: lead?.cappedCommits || 0,
      truncatedPairs: lead?.truncatedPairs || 0,
      pairsUsed: lead?.pairsUsed || 0,
      // Release deployments whose tag could not be resolved to a commit
      // (missing tag or resolution budget) — excluded from lead pairs.
      unresolvedReleaseShas: sourceKey === 'release'
        ? allDeployments.filter((d) => d.time >= prevStart && d.time <= now && !d.sha).length
        : 0,
    },
  };
}

export function buildInsights({ metrics, deployments, failures, sourceKey, sourceConfidence, stages, windowDays }) {
  const out = [];
  const { frequency, lead, cfr, recovery } = metrics;
  if (deployments.length === 0) {
    out.push({ tone: 'warn', text: `No deployments were found from this source in the last ${windowDays} days. Try a longer window or switch the deployment source — the repo may deploy outside GitHub, or not at all.` });
  }
  if (sourceKey === 'merge') {
    out.push({ tone: 'warn', text: 'No real deployment signal was found, so merges are used as a proxy. These numbers assume every merge reaches production — treat them as an upper bound on frequency and a lower bound on lead time.' });
  } else if (sourceConfidence < 0.6) {
    out.push({ tone: 'warn', text: `Deployment source confidence is ${Math.round(sourceConfidence * 100)}%. If this repo deploys outside GitHub, switch the source above and compare.` });
  }
  if (lead.p50 && lead.p90 && lead.p90 / lead.p50 >= 4) {
    out.push({ tone: 'info', text: `Lead time P90 is ${(lead.p90 / lead.p50).toFixed(1)}× the median — a minority of long-lived changes drive the delay, not the typical change.` });
  }
  if (lead.botShare >= 0.25) {
    out.push({ tone: 'info', text: `${Math.round(lead.botShare * 100)}% of shipped commits are bot commits. Toggle bot filtering to see how much they flatter lead time.` });
  }
  if (stages.prOpenToMergeP50 != null && stages.mergeToDeployP50 != null) {
    const total = stages.prOpenToMergeP50 + stages.mergeToDeployP50;
    if (total > 0) {
      const prShare = Math.round((stages.prOpenToMergeP50 / total) * 100);
      out.push({ tone: 'info', text: prShare >= 50
        ? `PR open → merge is ${prShare}% of the measured pipeline — review/pickup, not deployment, is the bottleneck.`
        : `Merge → deploy wait is ${100 - prShare}% of the measured pipeline — changes sit merged before they ship.` });
    }
  }
  if (cfr.likely > 0 && cfr.definite === 0) {
    out.push({ tone: 'warn', text: `All ${cfr.likely} flagged failures are "likely" signals (hotfix/incident heuristics), none definite. Switch to definite-only to see the conservative rate.` });
  }
  if (recovery.open > 0) {
    out.push({ tone: 'bad', text: `${recovery.open} failed deployment${recovery.open > 1 ? 's have' : ' has'} no healthy deployment after detection in this window — shown as open, not dropped.` });
  }
  if (frequency.deltaPct != null && Math.abs(frequency.deltaPct) >= 30) {
    out.push({ tone: 'info', text: `Deployment frequency is ${frequency.deltaPct > 0 ? 'up' : 'down'} ${Math.abs(Math.round(frequency.deltaPct))}% versus the previous ${windowDays} days.` });
  }
  if (deployments.length > 0 && deployments.length < 5) {
    out.push({ tone: 'warn', text: `Only ${deployments.length} deployment${deployments.length > 1 ? 's' : ''} in ${windowDays} days — metrics are marked insufficient rather than dressed up as precise.` });
  }
  return out.slice(0, 5);
}

export function fmtHours(h) {
  if (h == null || Number.isNaN(h)) return '—';
  if (h < 1) return `${Math.round(h * 60)}m`;
  if (h < 48) return `${h.toFixed(h < 10 ? 1 : 0)}h`;
  return `${(h / 24).toFixed(1)}d`;
}
export function fmtDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

#!/usr/bin/env node
// DORA Lens CLI — same engine as the web app.
// Usage: node cli.mjs owner/repo [--window 30|90|180] [--source release] [--json]
// Token: GITHUB_TOKEN env var (optional, raises the rate limit).

import { GitHubClient, analyseRepo } from './src/github.js';
import { parseRepoInput, fmtHours } from './src/engine.js';

const args = process.argv.slice(2);
const repoArg = args.find((a) => !a.startsWith('--'));
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const parsed = parseRepoInput(repoArg || '');
if (!parsed) {
  console.error('Usage: node cli.mjs owner/repo [--window 90] [--source deployments|workflow|release|tag|merge] [--json]');
  process.exit(2);
}
const windowDays = Number(opt('window', '90'));
const client = new GitHubClient({ token: process.env.GITHUB_TOKEN || null });

try {
  const { bundle, result, apiCalls, rateLimit } = await analyseRepo(client, parsed.owner, parsed.repo, {
    windowDays,
    sourceKey: opt('source', null),
  });
  const m = result.metrics;
  if (args.includes('--json')) {
    console.log(JSON.stringify({
      repo: bundle.repo.fullName, windowDays, source: result.sourceKey,
      sourceLabel: result.sourceLabel, sourceConfidence: result.sourceConfidence,
      metrics: {
        deploymentsPerWeek: m.frequency.perWeek, deploymentCount: m.frequency.count,
        leadP50Hours: m.lead.p50, leadP75Hours: m.lead.p75, leadP90Hours: m.lead.p90, leadN: m.lead.n,
        changeFailureRatePct: m.cfr.value, failed: m.cfr.failed, total: m.cfr.total,
        recoveryMedianHours: m.recovery.medianHours, openFailures: m.recovery.open,
      },
      bands: { frequency: m.frequency.band, lead: m.lead.band, cfr: m.cfr.band, recovery: m.recovery.band },
      insights: result.insights.map((i) => i.text),
      apiCalls, rateLimitRemaining: rateLimit.remaining,
    }, null, 2));
  } else {
    const line = (label, value, metric) =>
      `${label.padEnd(28)} ${metric.insufficient ? `insufficient data (n=${metric.n})` : `${value}  [${metric.band}, n=${metric.n}, confidence ${Math.round(metric.confidence * 100)}%]`}`;
    console.log(`\n${bundle.repo.fullName} — DORA metrics, last ${windowDays} days`);
    console.log(`Deployment source: ${result.sourceLabel} (confidence ${Math.round(result.sourceConfidence * 100)}%)\n`);
    console.log(line('Deployment frequency', `${m.frequency.perWeek.toFixed(1)}/week (${m.frequency.count} total)`, m.frequency));
    console.log(line('Lead time P50', `${fmtHours(m.lead.p50)} (P75 ${fmtHours(m.lead.p75)}, P90 ${fmtHours(m.lead.p90)})`, m.lead));
    console.log(line('Change failure rate', m.cfr.value == null ? '—' : `${m.cfr.value.toFixed(1)}% (${m.cfr.failed}/${m.cfr.total})`, m.cfr));
    console.log(line('Recovery time median', `${fmtHours(m.recovery.medianHours)} (${m.recovery.open} open)`, m.recovery));
    if (result.insights.length) {
      console.log('\nInsights:');
      for (const i of result.insights) console.log(`  • ${i.text}`);
    }
    console.log(`\n${apiCalls} GitHub API calls · rate limit remaining ${rateLimit.remaining ?? '?'}/${rateLimit.limit ?? '?'}`);
  }
} catch (e) {
  console.error(`Error: ${e.message}`);
  process.exit(1);
}

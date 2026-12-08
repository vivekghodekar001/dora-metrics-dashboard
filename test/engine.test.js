import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRepoInput, isBot, percentile, median, bandFor, confidenceScore, confidenceBadge,
  regularity, scoreSource, detectSources, isRevertMessage, isPatchBump, detectFailures,
  computeMetrics, DAY, HOUR,
} from '../src/engine.js';
import { GitHubClient } from '../src/github.js';

const NOW = Date.parse('2026-12-08T00:00:00Z');
const dep = (id, daysAgo, sha = `sha${id}`) => ({
  id: `d${id}`, source: 'release', sha, time: NOW - daysAgo * DAY, label: `v1.${id}.0`, url: `https://example.com/${id}`,
});

test('parseRepoInput handles URLs and owner/repo', () => {
  assert.deepEqual(parseRepoInput('cli/cli'), { owner: 'cli', repo: 'cli' });
  assert.deepEqual(parseRepoInput('https://github.com/facebook/react'), { owner: 'facebook', repo: 'react' });
  assert.deepEqual(parseRepoInput('https://www.github.com/a/b.git'), { owner: 'a', repo: 'b' });
  assert.equal(parseRepoInput('justone'), null);
  assert.equal(parseRepoInput(''), null);
  assert.equal(parseRepoInput('bad owner/repo'), null);
});

test('isBot recognises the usual automation accounts', () => {
  for (const b of ['dependabot[bot]', 'renovate[bot]', 'github-actions[bot]', 'dependabot', 'some-app[bot]']) {
    assert.equal(isBot(b), true, b);
  }
  for (const h of ['vivekghodekar001', 'octocat', null, '']) assert.equal(isBot(h), false, String(h));
});

test('percentile uses linear interpolation; median is P50', () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([5], 90), 5);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(percentile([0, 10], 90), 9);
  assert.equal(percentile([10, 0, 5], 50), 5);
});

test('bands follow the DORA reference thresholds', () => {
  assert.equal(bandFor('frequency', 2), 'Elite');
  assert.equal(bandFor('frequency', 1 / 7), 'High');
  assert.equal(bandFor('frequency', 1 / 20), 'Medium');
  assert.equal(bandFor('frequency', 1 / 60), 'Low');
  assert.equal(bandFor('lead', 12), 'Elite');
  assert.equal(bandFor('lead', 24 * 3), 'High');
  assert.equal(bandFor('lead', 24 * 20), 'Medium');
  assert.equal(bandFor('lead', 24 * 60), 'Low');
  assert.equal(bandFor('cfr', 5), 'Elite');
  assert.equal(bandFor('cfr', 10), 'High');
  assert.equal(bandFor('cfr', 45), 'Low');
  assert.equal(bandFor('recovery', 0.5), 'Elite');
  assert.equal(bandFor('recovery', 12), 'High');
  assert.equal(bandFor('recovery', 24 * 30), 'Low');
});

test('confidence = source × coverage × min(1, n/20)', () => {
  assert.equal(confidenceScore(0.9, 1, 20), 0.9);
  assert.equal(confidenceScore(0.9, 1, 10), 0.45);
  assert.equal(confidenceScore(0.2, 0.5, 100), 0.1);
  assert.equal(confidenceBadge(0.9), 'High');
  assert.equal(confidenceBadge(0.5), 'Medium');
  assert.equal(confidenceBadge(0.2), 'Low');
});

test('regularity rewards even cadence', () => {
  const even = [0, 7, 14, 21, 28].map((d) => d * DAY);
  const bursty = [0, 1, 2, 3, 90].map((d) => d * DAY);
  assert.ok(regularity(even) > regularity(bursty));
  assert.equal(regularity([0, DAY]), 0.6);
});

test('detection: log-scaled count stops merge proxy outvoting releases', () => {
  // The blueprint's raw count × confidence would pick 500 merges (100)
  // over 12 releases (7.2). Log scaling must not.
  assert.ok(scoreSource(12, 0.6, []) > scoreSource(500, 0.2, []));
  assert.ok(scoreSource(50, 0.9, []) > scoreSource(50, 0.6, []));
  assert.equal(scoreSource(0, 0.9, []), 0);
});

test('detectSources ranks by score and reports window counts', () => {
  const sources = {
    deployments: { events: [], failedEvents: [] },
    workflow: { events: [], failedEvents: [] },
    release: { events: [dep(1, 10), dep(2, 20), dep(3, 40), dep(4, 200)], failedEvents: [] },
    tag: { events: [], failedEvents: [] },
    merge: { events: Array.from({ length: 60 }, (_, i) => dep(100 + i, i % 80)), failedEvents: [] },
  };
  const ranked = detectSources(sources, NOW - 90 * DAY, NOW);
  assert.equal(ranked[0].key, 'release');
  assert.equal(ranked[0].count, 3);
});

test('revert message detection', () => {
  assert.equal(isRevertMessage('Revert "feat: add cache"'), true);
  assert.equal(isRevertMessage('revert: feat: add cache'), true);
  assert.equal(isRevertMessage('revert(api): undo change'), true);
  assert.equal(isRevertMessage('feat: revert button styling'), false);
  assert.equal(isRevertMessage(''), false);
});

test('patch bump detection', () => {
  assert.equal(isPatchBump('v1.2.3', 'v1.2.4'), true);
  assert.equal(isPatchBump('v1.2.3', 'v1.3.0'), false);
  assert.equal(isPatchBump('v1.2.3', 'v2.0.0'), false);
  assert.equal(isPatchBump('nightly', 'v1.2.4'), false);
});

test('failure detection: failed status is definite and recovers at next healthy deploy', () => {
  const deployments = [dep(1, 30), dep(2, 20), dep(3, 10)];
  const failedEvents = [{ id: 'f1', source: 'deployments', sha: 'x', time: NOW - 25 * DAY, label: 'production deployment failed', url: 'u' }];
  const failures = detectFailures({ deployments, failedEvents });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].certainty, 'definite');
  assert.equal(failures[0].open, false);
  assert.equal(failures[0].recoveryHours, 5 * 24);
});

test('failure detection: rollback indicts the previous deployment', () => {
  const deployments = [dep(1, 30, 'aaa'), dep(2, 20, 'bbb'), dep(3, 19, 'aaa')];
  const failures = detectFailures({ deployments });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].deployment.id, 'd2');
  assert.equal(failures[0].signals[0].type, 'rollback');
  assert.equal(failures[0].certainty, 'definite');
});

test('failure detection: redeploying the same SHA is not a rollback', () => {
  const deployments = [dep(1, 30, 'aaa'), dep(2, 20, 'aaa')];
  assert.equal(detectFailures({ deployments }).length, 0);
});

test('failure detection: revert within 72h flags the shipped deployment', () => {
  const deployments = [dep(1, 10), dep(2, 5)];
  const commits = [{ message: 'Revert "feat: x"', time: NOW - 9 * DAY, url: 'u', sha: 's' }];
  const failures = detectFailures({ deployments, commits });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].deployment.id, 'd1');
  assert.equal(failures[0].certainty, 'definite');
});

test('failure detection: revert after 72h does not flag', () => {
  const deployments = [dep(1, 20)];
  const commits = [{ message: 'Revert "feat: x"', time: NOW - 10 * DAY, url: 'u', sha: 's' }];
  assert.equal(detectFailures({ deployments, commits }).length, 0);
});

test('failure detection: hotfix patch release is likely, flags previous release', () => {
  const deployments = [
    { ...dep(1, 10), label: 'v1.2.3' },
    { ...dep(2, 9), label: 'v1.2.4' },
  ];
  const releases = [
    { tag: 'v1.2.3', time: NOW - 10 * DAY, url: 'u1' },
    { tag: 'v1.2.4', time: NOW - 9 * DAY, url: 'u2' },
  ];
  const failures = detectFailures({ deployments, releases });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].deployment.label, 'v1.2.3');
  assert.equal(failures[0].certainty, 'likely');
  assert.equal(failures[0].signals[0].type, 'hotfix');
  // Recovery for a hotfix signal is measured deployment -> hotfix shipped,
  // because the detection moment itself is unobservable from public data.
  assert.equal(failures[0].open, false);
  assert.equal(failures[0].recoveryHours, 24);
});

test('failure detection: incident issue is likely; unrecovered stays open', () => {
  const deployments = [dep(1, 10)];
  const incidentIssues = [{ number: 7, title: 'Prod down', createdAt: NOW - 9 * DAY, url: 'u' }];
  const failures = detectFailures({ deployments, incidentIssues });
  assert.equal(failures.length, 1);
  assert.equal(failures[0].certainty, 'likely');
  assert.equal(failures[0].open, true);
  assert.equal(failures[0].recoveryHours, null);
});

function fixtureBundle() {
  // 10 weekly releases over the last 70 days, plus a merge proxy with volume.
  const releases = Array.from({ length: 10 }, (_, i) => dep(i + 1, 70 - i * 7));
  return {
    repo: { fullName: 'acme/app', stars: 1, defaultBranch: 'main' },
    sources: {
      deployments: { events: [], failedEvents: [] },
      workflow: { events: [], failedEvents: [] },
      release: { events: releases, failedEvents: [] },
      tag: { events: [], failedEvents: [] },
      merge: { events: Array.from({ length: 80 }, (_, i) => dep(200 + i, i % 85)), failedEvents: [] },
    },
    prs: [],
    releasesAll: releases.map((r) => ({ tag: r.label, time: r.time, url: r.url })),
    incidentIssues: [],
  };
}

function fixtureLead(bundle) {
  // 3 commits per release, authored 2 days before it shipped; 1 bot commit.
  const samples = [];
  for (const d of bundle.sources.release.events) {
    for (let k = 0; k < 3; k++) {
      samples.push({
        sha: `${d.sha}-${k}`, login: 'dev', isBot: false, message: 'feat: x', url: 'u',
        authoredAt: d.time - 2 * DAY, committedAt: d.time - 2 * DAY, deployedAt: d.time, deploymentId: d.id,
      });
    }
  }
  samples.push({
    sha: 'bot1', login: 'dependabot[bot]', isBot: true, message: 'chore(deps): bump', url: 'u',
    authoredAt: NOW - 8 * DAY, committedAt: NOW - 8 * DAY, deployedAt: NOW - 7 * DAY, deploymentId: 'd10',
  });
  return { samples, pairsUsed: 9, truncatedPairs: 0, skippedPairs: 0, cappedCommits: 0, skippedCommits: 0 };
}

test('computeMetrics: frequency, lead percentiles, bands, confidence', () => {
  const bundle = fixtureBundle();
  const r = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 90 });
  assert.equal(r.sourceKey, 'release');
  assert.equal(r.metrics.frequency.count, 10);
  assert.ok(Math.abs(r.metrics.frequency.perWeek - (10 / 90) * 7) < 1e-9);
  assert.equal(r.metrics.frequency.band, 'Medium'); // 10 deploys / 90d = 0.78/week
  assert.equal(r.metrics.lead.p50, 48); // exactly 2 days, bots excluded
  assert.equal(r.metrics.lead.n, 30);
  assert.equal(r.metrics.lead.band, 'High');
  assert.equal(r.metrics.cfr.value, 0);
  assert.equal(r.metrics.cfr.band, 'Elite');
  assert.ok(r.metrics.lead.confidence > 0.5);
  assert.equal(r.weekly.length, 13);
});

test('computeMetrics: bot toggle changes lead samples', () => {
  const bundle = fixtureBundle();
  const withBots = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 90, excludeBots: false });
  assert.equal(withBots.metrics.lead.n, 31);
  assert.ok(withBots.metrics.lead.botShare > 0);
});

test('computeMetrics: window selector actually changes the answer', () => {
  const bundle = fixtureBundle();
  const r30 = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 30 });
  const r90 = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 90 });
  assert.ok(r30.metrics.frequency.count < r90.metrics.frequency.count);
  assert.ok(r30.metrics.lead.n < r90.metrics.lead.n);
});

test('computeMetrics: n<5 is insufficient, not a dressed-up number', () => {
  const bundle = fixtureBundle();
  bundle.sources.release.events = bundle.sources.release.events.slice(0, 2);
  const r = computeMetrics(bundle, { samples: [], pairsUsed: 0 }, { now: NOW, windowDays: 90, sourceKey: 'release' });
  assert.equal(r.metrics.frequency.insufficient, true);
  assert.equal(r.metrics.frequency.band, null);
  assert.equal(r.metrics.lead.insufficient, true);
});

test('computeMetrics: empty repo does not crash', () => {
  const bundle = {
    repo: { fullName: 'a/b' },
    sources: { deployments: { events: [], failedEvents: [] }, workflow: { events: [], failedEvents: [] }, release: { events: [], failedEvents: [] }, tag: { events: [], failedEvents: [] }, merge: { events: [], failedEvents: [] } },
    prs: [], releasesAll: [], incidentIssues: [],
  };
  const r = computeMetrics(bundle, null, { now: NOW, windowDays: 90 });
  assert.equal(r.metrics.frequency.count, 0);
  assert.equal(r.metrics.cfr.value, null);
  assert.equal(r.metrics.lead.p50, null);
  assert.ok(r.insights.length >= 1);
});

test('computeMetrics: definite-only toggle lowers CFR when only likely signals fire', () => {
  const bundle = fixtureBundle();
  bundle.incidentIssues = [{ number: 1, title: 'incident', createdAt: NOW - 6 * DAY, url: 'u' }];
  const all = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 90 });
  const definite = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 90, definiteOnly: true });
  assert.ok(all.metrics.cfr.value > 0);
  assert.equal(definite.metrics.cfr.value, 0);
});

test('computeMetrics: merge proxy lead time comes from PR lifetimes and is labelled', () => {
  const bundle = fixtureBundle();
  bundle.prs = Array.from({ length: 8 }, (_, i) => ({
    number: i + 1, title: 'feat', author: 'dev', isBot: false,
    createdAt: NOW - (20 - i) * DAY, mergedAt: NOW - (19 - i) * DAY, mergeSha: `m${i}`, url: 'u',
  }));
  const r = computeMetrics(bundle, null, { now: NOW, windowDays: 90, sourceKey: 'merge' });
  assert.equal(r.metrics.lead.p50, 24);
  assert.match(r.metrics.lead.note, /Approximated/);
  assert.ok(r.insights.some((i) => /proxy/i.test(i.text)));
});

test('computeMetrics: recovery median and open failures', () => {
  const bundle = fixtureBundle();
  bundle.incidentIssues = [
    { number: 1, title: 'incident', createdAt: NOW - 62 * DAY, url: 'u' }, // after d2 (63d ago), recovers at d3 (56d)
    { number: 2, title: 'incident', createdAt: NOW - 6 * DAY, url: 'u' },  // after last release, never recovers
  ];
  const r = computeMetrics(bundle, fixtureLead(bundle), { now: NOW, windowDays: 90 });
  assert.equal(r.metrics.recovery.open, 1);
  assert.equal(r.metrics.recovery.recovered, 1);
  assert.ok(r.metrics.recovery.medianHours > 0);
});

// --- Release tag -> SHA resolution (github.js) ---------------------------
// Regression: repos with >100 tags (facebook/react) had release events
// with sha=null because the tags list is a single page, so lead time
// silently showed 0 commits. Resolution must peel annotated tags, skip
// missing tags, respect its call budget, and never re-spend calls.
function fakeFetch(routes) {
  const seen = [];
  const impl = async (url) => {
    seen.push(url);
    const hit = Object.entries(routes).find(([frag]) => url.includes(frag));
    const { status = 200, body = {} } = hit ? hit[1] : { status: 404, body: {} };
    return {
      status, ok: status >= 200 && status < 300,
      headers: { get: () => null },
      json: async () => body,
    };
  };
  impl.seen = seen;
  return impl;
}
const relEvent = (tag, daysAgo) => ({
  id: `release-${tag}`, source: 'release', sha: null,
  time: NOW - daysAgo * DAY, label: tag, url: `https://example.com/${tag}`,
});
const relBundle = (events, all = []) => ({
  sources: { release: { events, failedEvents: [] } },
  releasesAll: all,
});

test('resolveReleaseShas: lightweight, annotated and missing tags', async () => {
  const fetchImpl = fakeFetch({
    '/git/ref/tags/v2.0.0': { body: { object: { sha: 'tagobj2', type: 'tag' } } },
    '/git/tags/tagobj2': { body: { object: { sha: 'commit2', type: 'commit' } } },
    '/git/ref/tags/v1.0.0': { body: { object: { sha: 'commit1', type: 'commit' } } },
    // v0.9.0 has no route -> 404, stays unresolved
    '/compare/commit1...commit2': {
      body: {
        total_commits: 1,
        commits: [{
          sha: 'c1', author: { login: 'octocat' }, html_url: 'https://example.com/c1',
          commit: { message: 'feat: x', author: { date: '2026-12-01T00:00:00Z' }, committer: { date: '2026-12-01T00:00:00Z' } },
        }],
      },
    },
  });
  const client = new GitHubClient({ fetchImpl });
  const events = [relEvent('v2.0.0', 2), relEvent('v1.0.0', 9), relEvent('v0.9.0', 16)];
  const all = events.map((e) => ({ tag: e.label, time: e.time, sha: null }));
  const bundle = relBundle(events, all);
  const stats = await client.resolveReleaseShas('o', 'r', bundle, { horizon: NOW - 90 * DAY });
  assert.equal(events[0].sha, 'commit2'); // annotated tag peeled to commit
  assert.equal(events[1].sha, 'commit1'); // lightweight tag
  assert.equal(events[2].sha, null);      // missing tag, reported not hidden
  assert.equal(all[0].sha, 'commit2');    // releasesAll kept in sync
  assert.deepEqual(
    { r: stats.resolvedTags, u: stats.unresolvedTags, c: stats.cappedTags, calls: stats.calls },
    { r: 2, u: 1, c: 0, calls: 4 },
  );
  // Lead mapping now has a real pair instead of 0 commits.
  const lead = await client.fetchLeadData('o', 'r', events, { horizon: NOW - 90 * DAY });
  assert.equal(lead.samples.length, 1);
  // Recalculation must not re-spend calls on attempted tags.
  const before = client.calls;
  await client.resolveReleaseShas('o', 'r', bundle, { horizon: NOW - 90 * DAY });
  assert.equal(client.calls, before);
});

test('resolveReleaseShas: budget caps at 15 calls, newest first', async () => {
  const routes = {};
  for (let i = 0; i < 20; i++) {
    routes[`/git/ref/tags/v${i}.0.0`] = { body: { object: { sha: `commit${i}`, type: 'commit' } } };
  }
  const client = new GitHubClient({ fetchImpl: fakeFetch(routes) });
  const events = Array.from({ length: 20 }, (_, i) => relEvent(`v${i}.0.0`, 20 - i)); // v19 newest
  const bundle = relBundle(events);
  const stats = await client.resolveReleaseShas('o', 'r', bundle, { horizon: NOW - 90 * DAY });
  assert.equal(stats.calls, 15);
  assert.equal(stats.cappedTags, 5);
  assert.equal(events[19].sha, 'commit19');
  assert.equal(events[0].sha, null); // oldest beyond budget, still eligible later
  const stats2 = await client.resolveReleaseShas('o', 'r', bundle, { horizon: NOW - 90 * DAY });
  assert.equal(stats2.resolvedTags, 5);
  assert.equal(events[0].sha, 'commit0');
});

test('resolveReleaseShas: horizon filter and rate-limit reserve', async () => {
  const fetchImpl = fakeFetch({
    '/git/ref/tags/v3.0.0': { body: { object: { sha: 'commit3', type: 'commit' } } },
    '/git/ref/tags/v2.0.0': { body: { object: { sha: 'commit2', type: 'commit' } } },
    '/git/ref/tags/v1.0.0': { body: { object: { sha: 'commit1', type: 'commit' } } },
  });
  const client = new GitHubClient({ fetchImpl });
  client.rateLimit = { limit: 60, remaining: 10, resetAt: null }; // reserve 8 -> budget 2
  const events = [relEvent('v3.0.0', 1), relEvent('v2.0.0', 5), relEvent('v1.0.0', 200)];
  const bundle = relBundle(events);
  const stats = await client.resolveReleaseShas('o', 'r', bundle, { horizon: NOW - 90 * DAY });
  assert.equal(stats.calls, 2);
  assert.equal(events[0].sha, 'commit3');
  assert.equal(events[2].sha, null);
  assert.ok(!fetchImpl.seen.some((u) => u.includes('v1.0.0'))); // outside horizon, never fetched
});

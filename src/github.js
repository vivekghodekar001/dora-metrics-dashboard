// GitHub API client — works in the browser and in Node (global fetch).
// Counts every request and reads rate-limit headers so the UI can show
// exactly what an analysis cost.

import { isBot, DAY } from './engine.js';

export class GitHubError extends Error {
  constructor(message, { status, resetAt, kind } = {}) {
    super(message);
    this.status = status;
    this.resetAt = resetAt;
    this.kind = kind;
  }
}

const PROD_ENV_RE = /(prod|production|live)/i;
const DEPLOY_WORKFLOW_RE = /(deploy|release|publish|production|\bcd\b|\bprod\b)/i;
const WORKFLOW_EXCLUDE_RE = /(codeql|dependabot|stale|label|greetings|scorecard)/i;

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      out[idx] = await fn(items[idx], idx);
    }
  }));
  return out;
}

export class GitHubClient {
  constructor({ token = null, fetchImpl = null } = {}) {
    this.token = token || null;
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.calls = 0;
    this.rateLimit = { limit: null, remaining: null, resetAt: null };
  }

  async get(path, { search = false } = {}) {
    this.calls += 1;
    const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    let res;
    try {
      res = await this.fetch(`https://api.github.com${path}`, { headers });
    } catch (e) {
      throw new GitHubError(`Network error reaching GitHub: ${e.message}`, { kind: 'network' });
    }
    if (!search) {
      const remaining = res.headers.get('x-ratelimit-remaining');
      if (remaining != null) {
        this.rateLimit = {
          limit: Number(res.headers.get('x-ratelimit-limit')),
          remaining: Number(remaining),
          resetAt: Number(res.headers.get('x-ratelimit-reset')) * 1000,
        };
      }
    }
    if (res.status === 404) throw new GitHubError('Repository not found (or it is private — this tool reads public repos only).', { status: 404, kind: 'not-found' });
    if (res.status === 403 || res.status === 429) {
      const resetAt = Number(res.headers.get('x-ratelimit-reset')) * 1000 || null;
      throw new GitHubError(
        `GitHub rate limit reached${resetAt ? ` — resets at ${new Date(resetAt).toLocaleTimeString()}` : ''}. Add a personal access token (stored only in your browser) to raise the limit from 60 to 5,000 requests/hour.`,
        { status: res.status, resetAt, kind: 'rate-limit' },
      );
    }
    if (!res.ok) throw new GitHubError(`GitHub API error ${res.status} on ${path}`, { status: res.status, kind: 'api' });
    return res.json();
  }

  // Fetch everything needed to detect the deployment source and compute
  // metrics for windows up to 180 days (plus the previous window for deltas).
  async fetchBundle(owner, repo, { now = Date.now() } = {}) {
    const horizon = now - 370 * DAY;
    const meta = await this.get(`/repos/${owner}/${repo}`);
    const defaultBranch = meta.default_branch;

    const [deploymentsRaw, workflowsRaw, releasesRaw, tagsRaw, pullsPage1, incidentIssues] = await Promise.all([
      this.get(`/repos/${owner}/${repo}/deployments?per_page=100`).catch(() => []),
      this.get(`/repos/${owner}/${repo}/actions/workflows?per_page=100`).catch(() => ({ workflows: [] })),
      this.get(`/repos/${owner}/${repo}/releases?per_page=100`).catch(() => []),
      this.get(`/repos/${owner}/${repo}/tags?per_page=100`).catch(() => []),
      this.get(`/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100`).catch(() => []),
      this.fetchIncidentIssues(owner, repo, horizon),
    ]);

    // --- Pull requests (up to 3 pages, merged into the default branch) ---
    let pullsRaw = [...pullsPage1];
    for (let page = 2; page <= 3; page++) {
      const oldest = pullsRaw[pullsRaw.length - 1];
      if (pullsRaw.length < (page - 1) * 100 || (oldest && Date.parse(oldest.updated_at) < horizon)) break;
      const more = await this.get(`/repos/${owner}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`).catch(() => []);
      if (!more.length) break;
      pullsRaw = pullsRaw.concat(more);
    }
    const prs = pullsRaw
      .filter((p) => p.merged_at && p.base?.ref === defaultBranch)
      .map((p) => ({
        number: p.number,
        title: p.title,
        author: p.user?.login || null,
        isBot: isBot(p.user?.login),
        createdAt: Date.parse(p.created_at),
        mergedAt: Date.parse(p.merged_at),
        mergeSha: p.merge_commit_sha,
        url: p.html_url,
      }));

    // --- Releases ---------------------------------------------------------
    const releasesAll = releasesRaw
      .filter((r) => !r.draft && r.published_at)
      .map((r) => ({ tag: r.tag_name, name: r.name || r.tag_name, time: Date.parse(r.published_at), url: r.html_url, prerelease: r.prerelease, sha: null }));
    const releaseEvents = releasesRaw
      .filter((r) => !r.draft && !r.prerelease && r.published_at)
      .map((r) => ({
        id: `release-${r.id}`, source: 'release', sha: r.target_commitish && /^[0-9a-f]{40}$/i.test(r.target_commitish) ? r.target_commitish : null,
        time: Date.parse(r.published_at), label: r.tag_name, url: r.html_url,
      }));
    // Release SHAs usually hide behind the tag; resolve via the tags list.
    // That list is one page (100 tags), so repos with long tag histories
    // (e.g. facebook/react) miss their recent release tags entirely and
    // lead time gets no commit pairs. The rest are resolved lazily by
    // resolveReleaseShas() when the release source is actually chosen.
    const shaByTag = new Map(tagsRaw.map((t) => [t.name, t.commit?.sha]));
    for (const e of releaseEvents) if (!e.sha) e.sha = shaByTag.get(e.label) || null;
    for (const r of releasesAll) r.sha = shaByTag.get(r.tag) || null;

    // --- Deployments API --------------------------------------------------
    const deploymentsSource = await this.buildDeploymentsSource(owner, repo, deploymentsRaw, horizon);

    // --- Workflow runs ----------------------------------------------------
    const workflowSource = await this.buildWorkflowSource(owner, repo, workflowsRaw.workflows || [], defaultBranch);

    // --- Tags (dates fetched lazily — see fetchTagDates) ------------------
    const tagSource = {
      events: tagsRaw.map((t) => ({ id: `tag-${t.name}`, source: 'tag', sha: t.commit?.sha || null, time: null, label: t.name, url: `https://github.com/${owner}/${repo}/releases/tag/${t.name}` })),
      failedEvents: [],
      datesFetched: false,
    };

    // --- Merge proxy ------------------------------------------------------
    const mergeEvents = prs.map((p) => ({
      id: `pr-${p.number}`, source: 'merge', sha: p.mergeSha, time: p.mergedAt,
      label: `PR #${p.number} merged`, url: p.url,
    }));

    return {
      repo: {
        owner, name: repo, fullName: meta.full_name, stars: meta.stargazers_count,
        defaultBranch, url: meta.html_url, description: meta.description || '',
        language: meta.language || '', forks: meta.forks_count,
      },
      sources: {
        deployments: deploymentsSource,
        workflow: workflowSource,
        release: { events: releaseEvents, failedEvents: [] },
        tag: tagSource,
        merge: { events: mergeEvents, failedEvents: [] },
      },
      prs,
      releasesAll,
      incidentIssues,
      fetchedAt: now,
      horizon,
    };
  }

  async fetchIncidentIssues(owner, repo, horizon) {
    const since = new Date(horizon).toISOString().slice(0, 10);
    const q = encodeURIComponent(`repo:${owner}/${repo} is:issue (label:incident OR label:regression OR label:P0 OR label:"bug:critical") created:>=${since}`);
    try {
      const data = await this.get(`/search/issues?q=${q}&per_page=50`, { search: true });
      return (data.items || []).map((i) => ({
        number: i.number, title: i.title, createdAt: Date.parse(i.created_at), url: i.html_url,
      }));
    } catch {
      return []; // search is a bonus signal; never fail the analysis for it
    }
  }

  async buildDeploymentsSource(owner, repo, raw, horizon) {
    if (!raw.length) return { events: [], failedEvents: [] };
    const prod = raw.filter((d) => PROD_ENV_RE.test(d.environment || ''));
    const chosen = prod.length ? prod : raw;
    const confidence = prod.length ? 0.9 : 0.7;
    const envLabel = prod.length
      ? `GitHub Deployments API (${[...new Set(prod.map((d) => d.environment))].join(', ')})`
      : `GitHub Deployments API (${[...new Set(raw.map((d) => d.environment))].slice(0, 3).join(', ')} — no production environment found)`;
    const cap = this.token ? 60 : 25;
    const recent = chosen
      .filter((d) => Date.parse(d.created_at) >= horizon)
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))
      .slice(0, cap);
    const withStatus = await mapLimit(recent, 6, async (d) => {
      try {
        const statuses = await this.get(`/repos/${owner}/${repo}/deployments/${d.id}/statuses?per_page=10`);
        const latest = [...statuses].sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
        return { d, latest };
      } catch {
        return { d, latest: null };
      }
    });
    const events = [], failedEvents = [];
    for (const { d, latest } of withStatus) {
      if (!latest) continue;
      const base = {
        id: `deployment-${d.id}`, source: 'deployments', sha: d.sha,
        label: `${d.environment} deployment`, url: latest.target_url || d.url?.replace('api.github.com/repos', 'github.com'),
        environment: d.environment,
      };
      if (latest.state === 'success') events.push({ ...base, time: Date.parse(latest.created_at), status: 'success' });
      else if (latest.state === 'failure' || latest.state === 'error') {
        failedEvents.push({ ...base, time: Date.parse(latest.created_at), status: 'failure', label: `${d.environment} deployment failed` });
      }
    }
    return { events, failedEvents, confidence, label: envLabel, cappedAt: recent.length < chosen.length ? cap : null };
  }

  async buildWorkflowSource(owner, repo, workflows, defaultBranch) {
    const matching = workflows
      .filter((w) => w.state === 'active' && DEPLOY_WORKFLOW_RE.test(`${w.name} ${w.path}`) && !WORKFLOW_EXCLUDE_RE.test(`${w.name} ${w.path}`))
      .slice(0, 3);
    if (!matching.length) return { events: [], failedEvents: [] };
    const events = [], failedEvents = [];
    await mapLimit(matching, 3, async (w) => {
      try {
        const data = await this.get(`/repos/${owner}/${repo}/actions/workflows/${w.id}/runs?branch=${encodeURIComponent(defaultBranch)}&status=completed&per_page=100`);
        for (const run of data.workflow_runs || []) {
          const base = {
            id: `run-${run.id}`, source: 'workflow', sha: run.head_sha,
            time: Date.parse(run.updated_at), label: `${w.name} #${run.run_number}`, url: run.html_url,
          };
          if (run.conclusion === 'success') events.push({ ...base, status: 'success' });
          else if (run.conclusion === 'failure') failedEvents.push({ ...base, status: 'failure', label: `${w.name} #${run.run_number} failed` });
        }
      } catch { /* one broken workflow must not sink the analysis */ }
    });
    return {
      events, failedEvents,
      label: `Workflow runs: ${matching.map((w) => w.name).join(', ')} (default branch)`,
    };
  }

  // Tag commit dates cost one call per tag, so they are fetched only when
  // the tag source is actually selected (detection winner or user override).
  async fetchTagDates(owner, repo, tagSource) {
    if (tagSource.datesFetched) return tagSource;
    const cap = this.token ? 60 : 25;
    const subset = tagSource.events.slice(0, cap);
    await mapLimit(subset, 6, async (e) => {
      if (!e.sha) return;
      try {
        const commit = await this.get(`/repos/${owner}/${repo}/commits/${e.sha}`);
        e.time = Date.parse(commit.commit.committer.date);
      } catch { e.time = null; }
    });
    tagSource.events = tagSource.events.filter((e) => e.time != null);
    tagSource.datesFetched = true;
    return tagSource;
  }

  // Release events whose tag fell outside the fetched tags page have no
  // SHA, which silently zeroes lead time (compare needs SHAs). Resolve
  // those tags directly via the git ref API — one call per tag, plus one
  // more to peel an annotated tag object to its commit. Like tag dates,
  // this runs only when the release source is chosen, newest first, under
  // a hard call budget; anything left unresolved is counted and reported
  // in data quality instead of being hidden. Attempted tags are marked
  // so recalculations never re-spend calls on a missing tag, while tags
  // skipped by the budget stay eligible if the window later grows.
  async resolveReleaseShas(owner, repo, bundle, { horizon = 0 } = {}) {
    const events = bundle.sources?.release?.events || [];
    const all = bundle.releasesAll || [];
    const wanted = new Map(); // tag -> newest event time (priority)
    const consider = (tag, time, sha, attempted) => {
      if (!tag || sha || attempted || time < horizon) return;
      wanted.set(tag, Math.max(wanted.get(tag) ?? 0, time));
    };
    for (const e of events) consider(e.label, e.time, e.sha, e.shaAttempted);
    for (const r of all) consider(r.tag, r.time, r.sha, r.shaAttempted);
    const tags = [...wanted.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag);
    const stats = { resolvedTags: 0, unresolvedTags: 0, cappedTags: 0, calls: 0 };
    if (!tags.length) { bundle.releaseShaStats = stats; return stats; }

    let budget = this.token ? 40 : 15;
    if (!this.token && this.rateLimit.remaining != null) {
      // Keep a reserve for the compare calls that follow resolution.
      budget = Math.min(budget, Math.max(0, this.rateLimit.remaining - 8));
    }
    const callsBefore = this.calls;
    const attempted = tags.slice(0, budget);
    stats.cappedTags = tags.length - attempted.length;

    // Pass 1: tag ref -> object (commit for lightweight tags, tag object
    // for annotated tags). A missing/deleted tag 404s and stays null.
    const refs = await mapLimit(attempted, 6, async (tag) => {
      try {
        const ref = await this.get(`/repos/${owner}/${repo}/git/ref/tags/${encodeURIComponent(tag)}`);
        return { tag, sha: ref.object?.sha || null, type: ref.object?.type || null };
      } catch {
        return { tag, sha: null, type: null };
      }
    });
    // Pass 2: peel annotated tag objects to commits within the remaining
    // budget (nested tag objects are rare; cap the depth at 3).
    let pending = refs.filter((r) => r.sha && r.type === 'tag');
    for (let depth = 0; depth < 3 && pending.length; depth++) {
      const room = budget - (this.calls - callsBefore);
      if (room <= 0) break;
      const batch = pending.slice(0, room);
      const peeled = await mapLimit(batch, 6, async (r) => {
        try {
          const obj = await this.get(`/repos/${owner}/${repo}/git/tags/${r.sha}`);
          return { tag: r.tag, sha: obj.object?.sha || null, type: obj.object?.type || null };
        } catch {
          return { tag: r.tag, sha: null, type: null };
        }
      });
      const byTag = new Map(peeled.map((p) => [p.tag, p]));
      for (const r of refs) if (byTag.has(r.tag)) Object.assign(r, byTag.get(r.tag));
      pending = peeled.filter((p) => p.sha && p.type === 'tag');
    }

    const shaByTag = new Map();
    for (const r of refs) {
      if (r.sha && r.type === 'commit') { shaByTag.set(r.tag, r.sha); stats.resolvedTags += 1; }
      else stats.unresolvedTags += 1;
    }
    const attemptedSet = new Set(attempted);
    for (const e of events) {
      if (!e.sha && shaByTag.has(e.label)) e.sha = shaByTag.get(e.label);
      if (attemptedSet.has(e.label)) e.shaAttempted = true;
    }
    for (const r of all) {
      if (!r.sha && shaByTag.has(r.tag)) r.sha = shaByTag.get(r.tag);
      if (attemptedSet.has(r.tag)) r.shaAttempted = true;
    }
    stats.calls = this.calls - callsBefore;
    bundle.releaseShaStats = stats;
    return stats;
  }

  // Commit-to-deployment mapping via the compare API between consecutive
  // deployment SHAs. Pairs are capped (most recent first) to respect the
  // unauthenticated rate limit; truncation is reported, never hidden.
  async fetchLeadData(owner, repo, deployments, { horizon } = {}) {
    const sorted = [...deployments].filter((d) => d.sha).sort((a, b) => a.time - b.time);
    const pairs = [];
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].time >= (horizon ?? 0) && sorted[i].sha !== sorted[i - 1].sha) {
        pairs.push([sorted[i - 1], sorted[i]]);
      }
    }
    const cap = this.token ? 80 : 30;
    const used = pairs.slice(-cap);
    let skippedPairs = 0, cappedCommits = 0;
    const samples = [];
    await mapLimit(used, 6, async ([prev, curr]) => {
      try {
        let commits = [];
        let total = Infinity;
        for (let page = 1; page <= 4 && commits.length < total; page++) {
          const data = await this.get(`/repos/${owner}/${repo}/compare/${prev.sha}...${curr.sha}?per_page=250&page=${page}`);
          total = data.total_commits ?? (data.commits || []).length;
          commits = commits.concat(data.commits || []);
          if (!(data.commits || []).length) break;
        }
        if (total > commits.length) cappedCommits += total - commits.length;
        for (const c of commits) {
          samples.push({
            sha: c.sha,
            login: c.author?.login || null,
            isBot: isBot(c.author?.login),
            message: (c.commit.message || '').split('\n')[0],
            url: c.html_url,
            authoredAt: Date.parse(c.commit.author.date),
            committedAt: Date.parse(c.commit.committer.date),
            deployedAt: curr.time,
            deploymentId: curr.id,
          });
        }
      } catch {
        skippedPairs += 1; // force-push / missing SHA — counted in data quality
      }
    });
    const skippedCommits = samples.filter((s) => s.deployedAt < s.authoredAt).length;
    return {
      samples,
      pairsUsed: used.length,
      truncatedPairs: pairs.length - used.length,
      skippedPairs,
      cappedCommits,
      skippedCommits,
    };
  }
}

// Convenience: bundle + lead data for the detected (or requested) source.
export async function analyseRepo(client, owner, repo, { windowDays = 90, sourceKey = null, now = Date.now() } = {}) {
  const { detectSources, computeMetrics, DAY: D } = await import('./engine.js');
  const bundle = await client.fetchBundle(owner, repo, { now });
  const ranked = detectSources(bundle.sources, now - windowDays * D, now);
  let chosen = sourceKey || ranked[0]?.key || 'merge';
  if (chosen === 'tag') await client.fetchTagDates(owner, repo, bundle.sources.tag);
  if (chosen === 'release') await client.resolveReleaseShas(owner, repo, bundle, { horizon: now - 2 * windowDays * D });
  let lead = null;
  if (chosen !== 'merge') {
    lead = await client.fetchLeadData(owner, repo, bundle.sources[chosen].events, { horizon: now - 2 * windowDays * D });
  }
  const result = computeMetrics(bundle, lead, { windowDays, sourceKey: chosen, now });
  return { bundle, lead, result, apiCalls: client.calls, rateLimit: client.rateLimit };
}

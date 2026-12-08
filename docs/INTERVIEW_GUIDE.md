# DORA Lens — Interview Guide

How to explain this project to an interviewer: the pitch, the walkthrough, the algorithms, the hard questions, and the honest limits. Everything here describes what the code actually does.

## 60-second pitch

> "DORA Lens computes the four DORA metrics — deployment frequency, lead time, change failure rate, recovery time — for any public GitHub repo, live from the GitHub API. The hard part isn't the charts; it's that a public repo has no 'production' flag. So the core of the project is a detection system: it checks five possible deployment signals — the Deployments API, deploy workflow runs, releases, tags, and merges as a labelled proxy — scores each by confidence, volume and cadence regularity, picks the best, and lets you override it. Lead time is computed per commit by asking the compare API which deployment first shipped it. Failures come from five signals split into definite and likely. Every number shows its sample size, a confidence score, and a drill-down to the exact events behind it. It also measures itself: its own CI runs in a GitHub production environment, so the dashboard can analyse its own repo at the highest confidence tier."

## 3-minute walkthrough (demo script)

1. **Open the live site** (it loads `cli/cli` by default). Point at the header: repo, stars, detected source, window, API calls used, rate limit remaining. "Everything on this page was computed in your browser from live GitHub data — nothing is pre-baked. Change the repo and every number changes."
2. **Deployment source dropdown**: show all five signals with counts and confidence. "Detection picked releases here. If I think this team actually deploys on merge, I override — and it recalculates from cached data."
3. **KPI cards**: value, DORA band, n, confidence badge, delta vs previous window. "n and confidence are on every card. Under 5 samples it refuses to show a number."
4. **Click Lead time → show your work**: slowest shipped commits, author dates, deployment dates, data-quality line (compare pairs used/skipped/capped). "This is the anti-black-box feature."
5. **Timeline**: red dots are failed deployments; click one for signals and evidence links.
6. **Toggles**: exclude bots on/off (lead time moves — bot PRs flatter it), definite-only failures.
7. **Compare mode**: second repo side by side. "Compare bands and confidence, not just raw numbers — different signals aren't perfectly commensurable, and the UI says so."
8. **CLI**: `node cli.mjs owner/repo` — same engine, terminal or JSON.

## Architecture in one breath

Static app, three layers. `src/github.js` is the API client: parallel fetch of all five sources, rate-limit header tracking, call counting, compare-API commit mapping with concurrency limits and budget caps. `src/engine.js` is a pure metrics engine — detection scoring, percentiles, failure detection, bands, confidence, insights — no I/O, so it's unit-tested with fixtures and shared by the web UI and the CLI. `src/app.js` renders KPI cards, hand-rolled SVG charts, timeline and drill-downs. No build step, no dependencies, no server, no secrets; an optional token lives only in the visitor's localStorage.

Why not the full Next.js + queue + Postgres design? That is the right shape for a multi-tenant product, and the pure engine would drop into a worker unchanged. For a public demo, client-side computation moves the rate-limit budget to each visitor and removes three failure modes. Choosing the smaller architecture *and being able to say when you'd outgrow it* is the point.

## Algorithm deep-dives

### Deployment detection scoring
`score = log2(1 + count) × confidence^1.5 × (0.7 + 0.3 × regularity)`, where regularity is derived from the coefficient of variation of inter-deployment gaps. The blueprint's naive `count × confidence` fails: 500 merges × 0.2 = 100 beats 12 releases × 0.6 = 7.2, so the least trustworthy signal wins exactly when a repo is active. Log-scaling count and exponentiating confidence makes the confidence tier dominate; volume and cadence break ties. There's a unit test that pins this behaviour.

### Lead time via compare API
Deployments sorted by time; for each consecutive pair, `GET /compare/{prev}...{curr}` returns the commits that deployment shipped (paginated, 250/page). Lead time per commit = deployment time − author date. Edge cases handled and counted in a data-quality panel: compare cap (total_commits > returned), missing/force-pushed SHAs (pair skipped), negative lead times from rebased author dates (excluded), first deployment in window (previous deployment used as the compare base), bot filtering. Pairs are capped most-recent-first to respect the 60/hr unauthenticated limit, and truncation is reported and folded into confidence — never silently dropped. For the merge proxy, lead time is approximated from PR lifetimes and labelled as such, because compare-mapping hundreds of merges would burn the whole rate budget for the lowest-confidence source.

### Change failure detection
Five signals, two certainty tiers. Definite: failed deployment status/workflow run; revert commit/PR within 72h attributed to the latest prior deployment; rollback (a deployment whose SHA was already deployed earlier, indicting the deployment before it — redeploying the *same* SHA is explicitly not a rollback). Likely: patch-version bump or "hotfix" release within 72h; incident/regression/P0-labelled issue within 72h. Recovery = next healthy deployment after detection; if none exists in the window the failure stays **open** in the UI instead of being dropped, which would flatter the median.

### Confidence
`source_confidence × coverage × min(1, n/20)`. A merge-proxy repo can never show High confidence no matter how much data it has — that's correct behaviour, and it teaches the user how much to trust the number.

## Likely interview Q&A

**"How do you know a deployment happened in a public repo?"**
Often you can't for certain — that's the project's central problem. Ranked signals with confidence scores, detection scoring, user override, and labelling the proxy as a proxy. The worst answer would be pretending merges are deployments.

**"Why medians and percentiles, not averages?"**
Lead time is long-tailed. One PR open for two months destroys a mean and tells you nothing about the typical change. P50 is the typical change; P90/P50 ratio is itself an insight (the app flags it when a minority of long-lived changes drive the delay).

**"How did you handle rate limits?"**
Count every call and show it. Parallel fetch with concurrency caps. Budget caps per source (25 deployment statuses, 30 compare pairs unauthenticated; higher with a token). Read `x-ratelimit-*` headers and show remaining/reset. Lazy fetching: tag dates cost one call per tag, so they're only fetched if tags win detection or the user overrides to tags. Optional user token in localStorage raises 60/hr to 5,000/hr. Errors explain themselves with the reset time.

**"Can teams game these metrics?"**
Yes — split deploys to inflate frequency, avoid the word "revert", close incident issues without labels. Mitigations: stage breakdowns and evidence drill-downs make gaming visible, definite/likely split resists heuristic inflation, and DORA itself warns against using these metrics to compare individuals. The tool measures a system, not people.

**"What was hardest?"**
Two things. First, detection scoring: the obvious formula picks the worst signal on active repos; fixing it meant thinking about what the score is *for* (trust tier first, volume second) and pinning it with a test. Second, lead-time mapping under a 60-request/hour budget: compare pairs, deployment statuses and PR pages all compete for the same budget, so caps, caching per source, lazy tag dates and honest truncation reporting all had to be designed together.

**"Why no backend/database?"**
Deliberate scope choice for a public demo (see architecture). The moment you need private repos, history/trends across months, or shared caching, you add the GitHub App + worker + Postgres — and the pure engine moves server-side unchanged. I can describe that migration concretely, which matters more than having built it prematurely.

**"How do you know your numbers are right?"**
Unit tests over the engine with fixtures (percentiles, detection scoring, each failure signal, bot filtering, empty windows, n<5), plus hand-validation: counting releases/deployments on GitHub for reference repos and checking the tool's counts, source choice and lead-time spot checks match. Validation table and measured API-call counts are in the README — measured, not estimated.

**"What would you add for a real company?"**
GitHub App installation for private repos with per-installation tokens; webhook ingestion (deployment, workflow_run, release events) instead of polling; PagerDuty/Opsgenie incidents for true recovery time instead of heuristics; Jira/Linear linkage for change tracking; path filters for monorepos; SLO-style alerting when CFR or recovery degrades; historical snapshots so trends survive beyond GitHub's API retention.

## Honest limitations (say these before they ask)

- Public repos only; deployments outside GitHub are invisible and fall back to lower-confidence signals.
- Hotfix/incident heuristics can misattribute failures — hence definite vs likely.
- Author dates can be distorted by rebases/squashes.
- Very active repos hit caps; truncation is reported and lowers confidence.
- Stage breakdown combines pickup+review (per-PR review calls would burn the rate budget); coding time isn't separable from public data.
- Bands are DORA reference bands, not a judgement of any specific team.

## Numbers to have ready

From the README validation/performance tables: test count, API calls per analysis for each reference repo, and the hand-checked counts. Only quote numbers that are in the README — they were measured on the date stated.

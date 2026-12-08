# DORA Lens — DORA metrics for any public GitHub repo

**Live demo:** https://dora-metrics-dashboard.vercel.app · **Try it:** [cli/cli](https://dora-metrics-dashboard.vercel.app/?repo=cli/cli) · [facebook/react](https://dora-metrics-dashboard.vercel.app/?repo=facebook/react) · [shadcn-ui/ui](https://dora-metrics-dashboard.vercel.app/?repo=shadcn-ui/ui) · [this repo, self-measured](https://dora-metrics-dashboard.vercel.app/?repo=vivekghodekar001/dora-metrics-dashboard)

Paste a public GitHub repo and get the four DORA metrics — **deployment frequency, lead time for changes, change failure rate, failed deployment recovery time** — computed live from the GitHub API. Every number carries its sample size, a confidence badge, a DORA reference band, and a "show your work" drill-down with the exact deployments, commits and evidence links behind it.

Also included: a CLI (`node cli.mjs owner/repo`) that reuses the same metrics engine, and a two-repo comparison mode.

## The problem

DORA metrics are easy inside a company that owns its deployment pipeline. From a *public* repo they are a messy inference problem: there is no "production" flag. A repo might deploy through GitHub environments, a `deploy.yml` workflow, published releases, bare semver tags — or entirely outside GitHub (Jenkins, Argo CD), leaving no signal at all. Tools that just count commits draw confident charts from a signal they never verified.

DORA Lens treats this honestly: it **detects how the repo actually deploys**, scores that detection, lets you override it, and labels every approximation instead of hiding it.

## Methodology

### Deployment-source detection (ranked by confidence)

| Rank | Signal | GitHub source | Base confidence |
|---|---|---|---|
| 1 | Production-environment deployments with a success status | Deployments API + statuses | 0.90 |
| 2 | Successful deploy/release workflow runs on the default branch | Actions workflows + runs | 0.70 |
| 3 | Published releases (non-draft, non-prerelease) | Releases API | 0.60 |
| 4 | Semver tags | Tags API + commit dates (fetched lazily) | 0.40 |
| 5 | Merges to the default branch (**proxy** — assumes every merge deploys) | Merged PRs | 0.20 |

Each source is scored `log2(1 + count) × confidence^1.5 × (0.7 + 0.3 × cadence regularity)`. The log scale and the confidence exponent are deliberate: raw `count × confidence` lets 500 merges (score 100) outvote 12 releases (7.2), which picks the *least* trustworthy signal precisely when a repo is active. Here, confidence tier dominates; volume and regularity break ties. The UI shows all five sources with counts and lets you override — recalculation reuses fetched data, with compare-API mapping cached per source.

### The four metrics

- **Deployment frequency** = successful deployments ÷ window days (also per week, median gap, delta vs the previous equal window).
- **Lead time for changes** = for each shipped commit, `deployed_at` of the first deployment containing it − commit author date. "Containing" is resolved properly: the compare API between consecutive deployment SHAs (`GET /compare/{prev}...{curr}`, paginated at 250/page), not the naive PR-open-to-merge shortcut. Reported as P50/P75/P90 — **never a mean**, because one stale PR wrecks an average. Bot commits (dependabot/renovate/github-actions) can be filtered. Stage breakdown (PR open → merged vs merge → deploy) is shown as an explicitly-labelled approximation. Release deployments need a commit SHA for compare: tags are resolved via the git ref API when the release source is chosen (annotated tags peeled to their commit, budgeted at 15 calls unauthenticated) — resolving only from the tags list breaks on repos with more than 100 tags, which is exactly how facebook/react initially showed 0 lead-time commits; unresolved tags are counted in the data-quality line, never hidden.
- **Change failure rate** = flagged deployments ÷ total attempts, from five signals: failed deployment status, revert commits/PRs, rollback to an older SHA (**definite**); hotfix/patch release within 72h, incident-labelled issue within 72h (**likely**). Definite and likely are shown separately with a definite-only toggle.
- **Failed deployment recovery time** = next healthy deployment − failure detection time, median across failures. Failures with no healthy deployment after detection are shown as **open**, never dropped.

Windows: 30 / 90 / 180 days. **n < 5 is reported as "insufficient data"** instead of a precise-looking number. Bands are reference bands from DORA research, kept in one config object (`BANDS` in `src/engine.js`) so they can be updated when DORA republishes.

### Confidence score

Per metric: `confidence = source_confidence × coverage × min(1, n/20)`, where coverage is the share of commits/deployments successfully mapped. Displayed as High (≥0.7) / Medium (≥0.4) / Low, with the formula in the tooltip.

## Architecture

```
Browser / CLI
  └─ src/github.js   GitHub REST client: parallel source fetch, rate-limit
  │                  header tracking, call counting, compare-API lead mapping
  └─ src/engine.js   Pure metrics engine: detection scoring, percentiles,
                     failure signals, bands, confidence, insights (no I/O)
  └─ src/app.js      Dashboard UI: KPI cards, SVG trend charts, timeline,
                     drill-downs, comparison, methodology panel
cli.mjs              Same engine + client, terminal output or --json
test/                node:test unit tests with fixtures (no live API in CI)
.github/workflows/   CI tests + a production-environment job, so this repo
                     records real deployments and can measure itself
```

No build step, no dependencies, no secrets: the app is static and talks to `api.github.com` from the visitor's browser. An optional personal access token (stored only in `localStorage`, sent only to GitHub) raises the rate limit from 60 to 5,000 requests/hour.

## Engineering decisions & trade-offs

- **Static client-side app instead of Next.js + queue + Postgres.** The blueprint's full architecture (async jobs, Redis, ETag cache) is the right shape for a multi-tenant product, but for a public demo it adds three failure modes and a server bill. Client-side computation moves the rate-limit budget to each visitor, needs no secrets, and deploys as static files. The engine is pure and shared, so a server worker could reuse it unchanged.
- **REST over GraphQL.** GraphQL would batch PR/review data better but requires auth, which breaks the zero-signup demo. REST + caps + an optional token is the honest trade; stage breakdown therefore combines pickup+review and says so, instead of spending one call per PR on reviews.
- **API budget caps, reported not hidden.** Unauthenticated: ≤25 deployment-status checks, ≤30 compare pairs (most recent first). Truncation, skipped pairs (force-push/missing SHA) and compare-capped commits all appear in the data-quality panel and lower the confidence score.
- **Definite vs likely failures.** Reverts and rollbacks are facts; a patch release 2 hours later is a heuristic. Splitting them (with a toggle) is more useful than one blended number nobody can defend in a review.
- **Medians/percentiles everywhere.** Lead time is long-tailed; the mean mostly measures your oldest PR.

## Validation

Hand-checked against the GitHub UI/API on 2026-12-08 (90-day window). "Hand check" = independently counting the same events on GitHub (releases page / deployments) and confirming the tool's count and source choice match; lead-time spot checks compare a commit's author date against the first release containing it.

| Repo | Window | Hand check (GitHub, 2026-12-08) | Tool result | Match |
|---|---|---|---|---|
| cli/cli | 90d | 11 stable releases 2026-09-15 → 2026-12-04 (v2.101.0 … v2.106.1); 3 patch releases within 72h of the previous release (v2.103.1, v2.103.2, v2.103.3) | Release source: 11 deployments, 0.86/week (Medium), CFR 27.3% (3 likely, 0 definite), recovery median 48.8h | ✅ counts and hotfix flags match hand count |
| facebook/react | 90d | 5 stable releases (v19.3.0 on 2026-09-09; v19.0.9/v19.1.10/v19.2.9/v19.3.1 on 2026-10-14 — parallel release lines, not hotfixes of each other) | Release source: 5 deployments, 0.39/week (Medium), CFR 0% — multi-line same-day patch releases correctly not flagged as hotfixes | ✅ |
| cli/cli (live REST, detected source) | 30d | Repo records production deployments for releases | Detected **Deployments API (production), 90% confidence**; lead time P50 25h, P75 2.4d, P90 7.0d across 34 shipped commits; frequency/CFR honestly reported as insufficient data (n=3 deployments) | ✅ detection + insufficient-data behaviour |

A full live REST analysis of facebook/react (90d) also succeeded: detected Deployments API (npm environment, 70% confidence — no production environment, labelled as such), 7 deployments (0.5/week, Medium), lead-time P50 4.1d / P75 5.7d / P90 7.4d over 46 commits, CFR 12.5% (1 of 8 attempts), recovery insufficient data (n=1) — different repo, different source, different numbers.

The first two rows were validated by feeding the engine the repos' real release data fetched via the GitHub API and comparing against a manual count of the same releases; the third is a full live REST analysis through the CLI. Window/source changes change the numbers (cli/cli: 4 releases/30d, 11/90d, 17/180d), confirming results compute from the entered repo rather than being pre-baked.

## Performance (measured)

API calls per analysis are counted by the client and shown in the UI header and CLI output.

| Analysis | GitHub API calls (measured) | Notes |
|---|---|---|
| cli/cli, 30d, detected Deployments API source | 33 | Includes deployment-status checks and compare-API lead mapping for 34 commits |
| facebook/react, 90d, detected Deployments API (npm environment) | 43 | 7 deployments, lead-time P50 4.1d over 46 commits, CFR 12.5% (1/8) |
| Engine validation on real release data (cli/cli, facebook/react) | 1 releases call per repo via the GitHub connector | Frequency/CFR/recovery only; no compare mapping |

Call count is dominated by deployment-status checks (one REST call per deployment — GitHub has no bulk status endpoint) and compare pairs (one per consecutive deployment pair). Both are capped unauthenticated (25 / 30) and the caps are reported in the data-quality panel.

Unauthenticated GitHub allows 60 requests/hour per IP; a typical release-based repo analysis costs roughly a dozen calls, so a visitor can analyse several repos before needing the optional token. Deployment-heavy repos (Vercel/Netlify environments) cost more because each deployment's status is a separate REST call — that is exactly what the token field is for.

## Limitations (stated openly)

- **Public repos only.** Private repos need a GitHub App/OAuth flow (roadmap).
- **Deployments outside GitHub are invisible.** Jenkins/Argo CD repos fall back to releases/tags/merges at lower confidence — labelled, with override.
- **Failure heuristics can be wrong.** A patch release is not always a hotfix; an incident issue is not always caused by the last deploy. Hence definite/likely.
- **Lead time uses author date**, which rebases/squashes can distort; PR first-commit dates would need extra calls per commit.
- **Caps truncate very active repos** (compare pairs, PR pages, deployment statuses). Truncation is reported in data quality and reflected in confidence.
- Monorepos mix services together; a path filter is roadmap.

## Roadmap

GitHub App for private repos · webhook ingestion instead of polling · incident data from PagerDuty/Opsgenie for true recovery time · path filters for monorepos · shareable SVG badge · scheduled weekly summary Action.

## Run locally

```bash
git clone https://github.com/vivekghodekar001/dora-metrics-dashboard
cd dora-metrics-dashboard
npm start          # http://localhost:4173 — no dependencies to install
npm test           # unit tests (node:test, fixtures only)
node cli.mjs cli/cli --window 90
GITHUB_TOKEN=ghp_… node cli.mjs facebook/react --json
```

## Resume bullets

- Built DORA Lens, a zero-dependency web app + CLI that computes the four DORA metrics for any public GitHub repo from live GitHub API data, with automatic deployment-source detection across 5 signal types (Deployments API, workflow runs, releases, tags, merge proxy), per-metric confidence scoring, and show-your-work evidence drill-downs.
- Designed a commit-to-deployment lead-time algorithm using the compare API between consecutive deployment SHAs (P50/P75/P90, bot filtering, data-quality accounting for skipped/capped pairs) and a 5-signal change-failure detector split into definite vs likely, with open failures tracked instead of dropped.
- Validated against hand-counted release data for cli/cli and facebook/react and a live REST analysis (33 API calls, lead-time P50 25h over 34 commits); 28 unit tests cover detection scoring, percentiles, revert/rollback/hotfix signals, release-tag SHA resolution and empty/insufficient-data windows, run in GitHub Actions CI.

Built by [Vivek Ghodekar](https://github.com/vivekghodekar001). Interview walkthrough: [docs/INTERVIEW_GUIDE.md](docs/INTERVIEW_GUIDE.md).

# Changelog

## 1.30.4 — Prototype-key hardening

- **Dynamic key maps.** Feedback message items, dev event-type counts and acceptance telemetry counts now use null-prototype maps, so ids or event types named `__proto__` / `constructor` remain own keys instead of hitting the prototype chain. Tests: **656 passing**.

## 1.30.3 — Explain presets in the settings UI

- **Preset clarity.** The settings form now shows a visible description of the active preset (or that the current values are custom), tooltips on each preset chip, and that choosing a preset requires clicking Save to apply. Tests: **653 passing**.

## 1.30.2 — Mutually exclusive settings presets

- **Settings presets.** Default / Fast iteration / Privacy first now apply the complete shared preset field set, so selecting one clears the other preset's overrides and only one chip is active; Privacy first no longer disables the skill-eval prompt hint. Tests: **653 passing**.

## 1.30.1 — Backtest round, seam refactor & review fixes

- **Accuracy.** Catalog reports now honor the calling agent's skill scope (tool,
  command, board/snapshot fallback), keep active-skill classification
  independent of `sinceDays`, check reference integrity for unused skills, skip
  rejected review proposals as version boundaries, fix A→B→A window-hash
  attribution, and no longer drop loads at the edit timestamp from impact.
- **Durability & consistency.** Feedback on open/retired windows persists with
  per-message items across restarts, resets apply consistently to folds/runs by
  append order, in-place store rewrites invalidate the read cache, model latency
  zero is preserved, and invalid saved weights/threshold orders are dropped
  instead of applied. Profile context fixes the host data directory.
- **Snapshots & UI.** Per-turn markdown is filtered to that turn's skills,
  concurrent settle requests cannot invent a board for another turn, long
  session ids round-trip, origin reads enforce the Host allowlist, refreshes
  coalesce, focus traps include `summary`, model filters recover, Markdown table
  cells escape, Accept-Language honors q-values, and score colors follow
  configured thresholds.
- **Scoring & security.** Correction detection handles negated praise and late
  pushback; feedback categories resist prototype keys; integrity/reference and
  modality checks stop false positives; bootstrap honors low resample counts;
  MCP slow-server advice needs a sample; validity counts only missing CIs; the
  exploration loop keeps its chosen dimension consistent.
- **CLI & packaging.** Acceptance/verification use base/version overrides,
  classify malformed/unreachable responses correctly, never leak `?token=` or
  trust stale bridge ports, authenticate under base-path prefixes, flush trigger
  output, escape markdown/CSV cells, validate CLI arguments/data dirs, gate all
  five bins, and scope e2e telemetry to the current run.
- **Second pass.** Catalog description caps now follow the live
  dsh-tool-skill loader config; legacy static snapshots, rejected-edit impact
  boundaries, missing-count normalization and model breakdowns are consistent;
  readAll has a safe own-append fast path; legacy feedback migration is exact
  for single-message windows; partial threshold updates validate against the
  current config; security scanning handles container fences, extra bypasses,
  negated defensive prose, hidden-comment aggregation and large inputs;
  noise-floor wording and unreviewed-edit accounting are honest; UI surfaces
  partial catalog states, resets every setting, times out hung fetches, keeps
  turn strips all-time and guards concurrent settings saves; CLI generation/
  cookie/snapshot checks and argument parsing are stricter; reverse-proxy host
  allowlists are configurable without weakening the default fence.
- **DSH contracts & review fixes.** Moved `engines.dsh` to top level and
  dropped `dsh.client.immediately`; fixed `agent/pre-step` waterfall
  delegation, `agent/request-finish` support, `workingDirectory`/
  `execHostPolicy` skill lookup, explicit Inspect/snapshot agent scopes, all
  six effect disposers, prefix-route `trustedRead`, live recorder `cfg`
  updates, `/skill-name` `inv:` window joining, feedback session preservation,
  store cache coherency, settings/polling deadlocks, focus-trap `tabindex`,
  security scanner bypasses, and acceptance/CLI edge cases.
- **Explicit legacy profile migration.** Added non-destructive
  `dsh-skill-eval-migrate` CLI, `/skill-eval migrate [--dry-run]` command,
  startup warning, and empty-board hint when an empty non-default profile sees
  legacy telemetry in sibling `default/`.
- **Seam refactor & review fixes.** Unified the settings field/default/transaction layer and transport helpers, extracted the event-projection and Cordis catalog adapters, consolidated bootstrap/scoring helpers, and shared the client report loader, tabs, focus trap, copy feedback, styles and CSV formula guard; fixed stale-window retirement, overlay refresh, loop batch duplicate headers and security markdown escaping. Review follow-up fixed invocation dedupe after field validation, restored record-stream ordering in `runsOf`, kept legacy Reset defaults working without `field.default`, and scoped settings commit/write queues per data directory.
- Tests: **652 passing**.

## 1.30.0 — Full catalog audit, content-hash versioning, model matrix & dark-mode fixes

- **Full catalog audit & token tax.** Added `estimateCatalogTokens()`,
  `buildCatalogAudit()`, and `renderCatalogMarkdown()` with single-snapshot
  auditing, `skill_eval_report` `view: 'catalog'`, and `/skill-eval catalog` /
  `unused` commands. `CatalogAuditBar` surfaces unused skills, per-turn token
  tax, both critical and warning security findings, explicit
  `passed`/`findings`/`unavailable`/`failed` scan states, and omitted-count
  disclosure when capped.
- **Content-hash auto versioning & regression tracking.** `staticProfile()` now
  emits a `contentHash` (including `whenToUse`-only skills), the recorder binds
  `windowId` and load timestamp even for async `resolveSkill()` and migrates
  legacy fingerprints without false `edit` boundaries, and `skillVersionsOf()`
  tracks distinct versions with per-version static scoring and
  reliable-baseline regression detection surfaced as version evidence chips and
  a version-evolution card.
- **Model × Skill matrix & multi-surface UI unification.** Added
  `ModelMatrixCard` (preserving the active model filter across slices and
  disclosing truncation). Unified button, chip, KPI, and segment-group styles
  across Board, TurnCard, Settings, and ReportOverlay, aligned icons, and
  replaced `offsetParent`-based focus-trap filtering with visibility checks so
  `Shift+Tab` wraps reliably in dialogs.
- **DeepSeek Harness `0.4.x` dark-mode & web-auth fixes.** Switched
  `.sev-btn--primary` foreground to `--dsw-alias-label-primary-foreground`,
  `.sev-panel`/`.sev-dialog` surfaces to `--dsw-alias-bg-base` (removing the
  dialog outer focus ring), resting borders to `--dsw-alias-border-l2`, and
  blue accents to `--dsw-alias-state-business-primary`, with dark-mode banners
  in `renderConfigHtml`. Added one-time `?token=` cookie handshake and
  `displayBaseUrl()` redaction in `scripts/lib.mjs`, `scripts/accept.mjs`, and
  `scripts/verify-live.mjs`.
- Tests: **463 passing**.

## 1.29.1 — PDD Kit audit root-cause fixes (concurrency, stats & a11y)

- **Atomic store reads & cross-process lock ownership.** `EventStore.readAll()`
  now opens a single file descriptor, stats on that handle, reads incrementally
  in a short-read loop, and advances `cache.size` by exact bytes read so
  concurrent appends never duplicate records. `withFileLock()` now uses a
  random owner token, PID liveness checks, an `.unref()` heartbeat, and a
  short-lived `.steal` mutex so stale takeover and release never clobber a
  live peer's lock. `writePrivateAtomic()` uses unique temp files, and
  `settings.ts` wraps its read-modify-write inside `withFileLock()`.
- **Single source of truth for weights, thresholds & statistics.** Exported
  canonical `DEFAULT_WEIGHTS_PERCENT`, `normalizeWeights()` (without premature
  3-decimal rounding), and `resolveThresholds()` from `score.ts` (re-exported by
  `report.ts`) and unified `src/index.ts`, `scoreSkill()`, and `gradeOf()` on
  them. Fixed `prune-candidate` to require `ci.high < pruneMaxScore` (removing
  the `+5` grace), `gatedCalls()` to count only exposed (`toolCalls > 0`)
  windows, `bootstrapCI()` to honour `options.level` quantiles,
  `bootstrapRate()` to keep valid `false` elements, `bootstrapCallRate()` to
  clamp rates to `[0, 1]`, `median()` overflow, negative/`Infinity` token
  filtering, integer validation in `normalizeSettings()`, null preservation in
  `buildSteps()`, and disabled-CI wording in `buildValidity()`.
- **CommonMark fences & UI accessibility.** Replaced the naive code-fence
  toggle in `security.ts` with a CommonMark fence-character/length tracker.
  Added keyboard activation (`role="button"`, `tabIndex`, Enter/Space) to
  clickable Runs rows, captured the settings dialog opener before `autoFocus`,
  added a single-column `@media (max-width: 520px)` fallback for
  `.sev-settings-row`, and included tool call counts in the session chart
  `aria-label`.
- Tests: **438 passing**.

## 1.29.0 — Swiss-grid UI/UX redesign & readability overhaul

- **Content-first Swiss-grid layout.** Re-architected the board panel around a
  strict 4px spacing scale and clear radius hierarchy (`10px` surfaces / `6px`
  controls / `4px` micro-badges) so skills appear above the fold on desktop.
  Replaced floating pill tabs with full-width underline tabs, merged KPI boxes
  into one hairline-divided 4-cell metric ribbon, arranged `NextStepsCard` into
  a 3-column horizontal triage strip (`1fr` on `<=960px`), moved charts into a
  compact 4-up strip with dashed gridlines and hover `<title>` tooltips, and
  flattened the filter toolbar inline.
- **Zero-nesting `SkillCard` & subviews.** Switched dimension bars to a
  4-column inline strip (label + value over `4px` track bar), added structured
  telemetry stats with warning/error emphasis, semantic tone badges on evidence
  chips, and hairline-divided advice rows with crisp severity badges (`严重` /
  `警告` / `提示` / `Critical` / `Warn` / `Info`) replacing raw emoji prefixes.
  Aligned `StepsView`, `RunsView`, `McpView`, `DevView`, `TurnSkillCard`, and
  the standalone HTML board/config pages (`renderHtml`, `renderConfigHtml`) to
  the same light/dark visual system.
- **Icons, skeleton state & settings polish.** Added inline `1.75px`-stroke SVG
  icons across header actions, search input, card actions, and dialog close
  buttons. Replaced the plain loading text with an accessible `aria-busy="true"`
  skeleton loader respecting `prefers-reduced-motion`. Deduplicated the inner
  heading inside the settings modal, aligned numeric inputs with `border-box`
  sizing, and eliminated sticky-footer scroll bleed.
- **CSS isolation & E2E fix.** Deduplicated `.sev-card`, `.sev-card-head`,
  `.sev-grade`, and `.sev-turn` rules, scoped `.sev-evidence .sev-chip` apart
  from interactive `.sev-filterbar .sev-chip` controls, and included the live
  E2E probe YAML frontmatter fix (`1de66bc`).
- Tests: **422 passing**.

## 1.28.0 — board UX, accuracy fixes and workflow automation

- **Accuracy & scoring consistency.** Trigger audit precision now counts wrong
  positive skill predictions as false positives. `dead-load` noise gating shares
  `hasProducedOutcome()` with `abandonRate`. Explicit message feedback now
  suppresses `user-corrections` heuristic advice. `/skill-eval impact` honours
  configured `minSamples` and surfaces overall score `editImpact`.
- **Sidebar board & turn strip UX.** Board panel now shows top `loopPlans` next
  steps, collapsible 2×2 charts, validity/edit-ledger details, expandable skill
  details (failed static checks, extra advice, `editHistory`, `modelBreakdown`),
  sorting, hide-provisional, model filter, `?sinceDays=` time range (all/7d/30d),
  and clickable session rows in Runs. Primary **Copy for agent** now outputs
  compact localized Markdown alongside secondary **Copy JSON** and **Export
  CSV**. Turn-strip details include inline fixes and per-skill issue copy.
  Settings form adds presets (Default / Fast iteration / Privacy first), Reset
  defaults, unsaved indicator, live weight preview, and auto-refreshes the board
  on save. Evidence chips and tooltips are fully localized in Chinese, and
  unchanged step deltas hide stray `0` values.
- **Workflow automation & performance.** Auto-detects unreviewed static skill
  edits into the ledger (`verdict: "unreviewed"`), adds `stats.tokensPerCall`
  and per-model breakdown, adds `/skill-eval help`, `/skill-eval reset <skill>`
  (append-only reset marker), and `/skill-eval trigger-draft`. Per-turn JSON
  snapshots are now compact (`compactTurnSnapshot`), and `EventStore.readAll()`
  uses an inode+size incremental tail cache.
- Tests: **415 passing** (including all v1.27.1 modality/security tests).

## 1.27.1 — web board security chip

- **Consistent security visibility.** The standalone HTML dashboard now
  renders the same critical/warning security chip as the DSH board card,
  so a scanned finding is visible before the advice list.
- Tests: **399 passing**.

## 1.27.0 — evaluation integrity, security scan, token transparency

- **Evaluation integrity.** Skill modality now gates the static structure
  checks, dead-load and the zero-call efficiency penalty, so a short
  advisory skill is not pushed to add references/examples it does not need.
  Reports expose modelMix/mixedModels, and validity now refuses net-benefit
  and model-conditional claims without the matching evidence.
- **Security scan.** A pure lexical scanner covers prompt injection,
  secrets, exfiltration, destructive commands, permission bypass, supply
  chain and path escape. Critical findings become security advice and block
  skill_eval_review; skill_eval_report({view:"security"}) lists them.
  Secret evidence is redacted before persistence.
- **CI.** GitHub Actions runs format check, lint, typecheck, tests and a
  production-dependency audit on pnpm.
- **Token transparency.** Corrected the "zero fixed cost" claims: the
  prompt hint is ~120-140 tokens/turn, the two tool schemas ~500-670 more
  (~620-810 by default), and tokensPerLoad is gross (includes the plugin's own overhead and report
  output). Added the zero fixed-cost mode and the result-strip/board = 0
  distinction.
- Tests: **398 passing**.

## 1.26.0 — trigger audit

- **`dsh-skill-eval-trigger`**: a deterministic trigger judge. Give it a cases
  file of real prompts with `expect: "skill-name"` or `expect: null`; it ranks
  every skill's rendered catalog description, reports per-case scores and
  accuracy/precision/recall, and exits non-zero on a failing case for CI.
  Chinese prompts are tokenized as character bigrams; anti-trigger sentences
  are penalized; confidence uses a margin over the runner-up.
- Tests: **349 passing**, including the judge's ranking, stopwords, Chinese
  tokenization and CLI success/failure paths.

## 1.25.1 — slash commands keep the skill window open

- A slash command (`/compact`, `/skill-eval`, `/model`, …) is not a user
  follow-up on the skill's work, so it no longer closes the open skill window.
  This lets compaction triggered by `/compact` be attributed to the loaded
  skill instead of ending the window first.
- Tests: **344 passing**; adds the command-vs-follow-up regression test.

## 1.25.0 — durable feedback, edit trends and export

- **Feedback survives a host restart.** A rating for a message whose window is
  no longer in memory is recovered from the persisted window store, recomputed
  and appended as the latest window generation. This covers the normal case
  where the host is restarted between reading a message and rating it.
- **Edit trend.** Every skill now carries one point per reviewed edit, comparing
  the score in the segment after that edit with the segment immediately before
  it. Markdown reports render the trend when there is more than one edit.
- **Export CLI.** `dsh-skill-eval-export` writes the full report as JSON or a
  stable, spreadsheet-friendly CSV (`--format csv|json`, `--out`, `--data-dir`).
- Tests: **343 passing**; the export rows are covered by unit tests.

## 1.24.1 — late message feedback

- **Fix: feedback submitted after the window closed was dropped.** Like/Dislike
  is recorded from the UI after a turn ends, often after the next user message
  has already closed the skill window. The recorder kept only active windows, so
  that rating never reached the persisted window. Closed windows are now kept in
  a bounded index and a late rating re-persists the window with its original
  close reason; deleting a rating does the same.
- Regression test covers the full open → turn-end → next-user-message → rating
  sequence. **339 tests passing.**

## Unreleased

- **`npm run e2e` real-turn acceptance harness.** Creates a disposable headless
  profile, installs the current build, writes a probe skill under
  `.agents/skills`, runs one real turn, then verifies the durable telemetry
  (skill load, settled window, message/model attribution, rendered catalog
  description), the analyzer report, the snapshot and the board HTML. Explicit
  feedback and outcome evidence are reported as SKIP when the turn produced
  none. Without `DEEPSEEK_API_KEY` the run reports SKIP (exit 0) unless
  `--require-credential` is passed. Pure checks live in `src/lib/e2e.ts` and are
  covered by the normal test suite.

## 1.24.0 — DSH evidence pipeline

- **The durable session event stream is now routed, not just token usage.** The
  recorder consumes `feedback/message-put` / `feedback/message-delete` /
  `feedback/record` (explicit ratings), `deliverables/presented`,
  `workspace/changes`, `job/settled`, `team/task`, `tool-workflow/run-end`
  (outcome evidence), `approval/asked|decided` (friction), `compaction/start`
  (context pressure), `model/selection`, `agent-preset/selected`,
  `permission/preset` and `sandbox/mode` (attribution). The rendered skill
  catalog message is captured too, including its discovery-completeness flag.
- **Explicit feedback replaces text heuristics where it exists.** A negative
  rating drives effectiveness directly; the next-user-message correction
  heuristic remains only as a fallback. Ratings are joined by assistant message
  id and an edited rating replaces the earlier one instead of double-counting.
- **Outcome evidence counts.** A window that produced a deliverable, a workspace
  change, a settled job, a completed team task or a workflow run is no longer
  counted as abandoned just because it used no tool calls.
- **Model / preset / agent attribution is recorded per window** (`model`,
  `preset`, `agentKind`, `agentName`); markdown reports list the observed
  models, presets, approvals and compactions.
- **Authoring checks judge the rendered catalog description.** Description
  length/trigger checks use the whitespace-normalized, catalog-capped text the
  model actually sees; the invisible `whenToUse` field is no longer scored, a
  new `catalog-truncated` check catches cues cut at the cap, and an incomplete
  discovery (`snapshot().complete === false`) is surfaced as advice.
- **Edit impact baseline.** The latest screened edit splits this skill's
  windows into before/after; the report publishes both scores, the delta and
  whether their 95% intervals separate, and the board shows it. Advice confirms
  a real improvement, flags a significant regression, or asks for re-measurement
  when either side has too few loads.
- **Board display.** The HTML board and the sidebar skill cards now show compact
  evidence chips: explicit feedback, produced outcomes, rejected approvals,
  compactions, the observed model and the latest edit impact. Markdown reports
  gained the same evidence lines plus an edit-impact section.
- **New advice rules** for negative feedback, rejected approvals, context
  compaction, catalog truncation and incomplete discovery (with Chinese copy).
- Tests: **334 passing** (`npm test`).

## 1.23.1 — docs that speak plainly

- **Both READMEs now lead with the story** instead of the rubric: what the plugin
  records after a skill loads, why that needs a plugin rather than a CLI, and how
  to read a score (overlapping intervals = no ranking claim, fewer than
  `minSamples` loads = provisional, missing dimensions are rescaled rather than
  scored zero). The bootstrap formulas stay in [docs/DETAIL.md](docs/DETAIL.md).
- **Feedback intake exists.** Bug and feedback issue forms, a `feedback` label, a
  Feedback section in both READMEs, and the npm page as the repository homepage.
- **docs/RELEASE.md gained the GitHub Release step** whose absence left 1.22.0 and
  1.23.0 tagged but unpublished; the checklist now ends by verifying
  `/releases/latest`.
- Fixed the Chinese README's stale "telemetry is never pruned" claim (it is capped
  at 8 MB) and added the 1.23.0 **Copy issues** entry point.
- No runtime change: the packaged code is identical to 1.23.0 apart from the docs.
  Tests: **327 passing** (`npm test`).

## 1.23.0 — per-skill issue handoff

- **Copy a whole skill's issues from its card.** Every skills-board card now
  shows a `复制问题 / Copy issues` button in the header, next to 查看轨迹. It
  copies that card's current budget-limited advice, score/grade/95% CI,
  dimension scores and sample evidence as one self-contained Markdown repair
  task; each advice row keeps its own `复制此问题` button. The existing
  clipboard API + `execCommand` fallback is reused, so it works in the desktop
  shell and on plain HTTP.
- Client regression tests cover the skill-level payload, the header placement
  and the no-issue case.
- Tests: **327 passing** (`npm test`).

## 1.22.0 — structural review fixes

- **Entry split into leaf modules.** `src/index.ts` keeps only `Config` + `apply`
  wiring; HTTP plumbing moved to `src/lib/http.ts`, the report/review tools to
  `src/lib/tools.ts`, the `/skill-eval` dispatcher to `src/lib/command.ts`, the
  version manifest to `src/lib/version.ts`. Run/MCP aggregation moved from the
  `createAnalyzer` closure to `src/lib/runs.ts` (types re-exported), the
  bootstrap interval to `src/lib/stats.ts`, `EDIT_DIMENSIONS` to
  `src/lib/dimensions.ts` (loop/report/render import the leaf instead of each
  other). Behavior is unchanged; `test/refactor.test.ts` (10 tests) pins the
  new seams.
- **Every tunable is now UI-editable.** `windowToolCalls`, `mcpToolErrorRatePercent`,
  `mcpToolP95Ms`, `turnReports`, `turnReportsKeep` joined the settings form (now
  31 fields); `windowToolCalls` is read live like `windowTtlMs`. New
  `redactCorrections` switch stores `[redacted N chars]` instead of raw user
  text. The snapshot trio can be managed as `snapshots: {latest, turns, keep}`
  (profile config or `settings.json` aliases), overriding the three flat keys.
- **Correctness fixes.** Parallel windows split token amounts 1/N (steps keep the
  full total); rotation runs outside the append lock with overflow coalescing;
  `percentWeights` normalizes before largest-remainder (always sums to 100,
  even for unnormalized input); manifest lookup probes `./`, `../`, `../../`
  so `src/lib/*` layouts resolve the version; data/settings exact routes are
  mirrored under a custom `dashboardPath`.
- **Review follow-ups.** A failed rotation no longer clears `store.failed` after
  a successful append. `turnReportsKeep` is read live like the other snapshot
  switches. A profile `snapshots` object is applied _before_ `settings.json`,
  so the form still wins, and `snapshots` is declared on the Config schema so
  the host does not drop it. Nested `snapshots: {latest, turns, keep}` in
  settings.json is accepted; `windowToolCalls` sits next to `windowTtlMs` in
  the lifecycle group.
- **Native review follow-ups.** The in-panel Chinese settings form now
  translates `calls` / `boards` (次调用 / 块看板) from the same `UNIT_ZH` map
  as the web page; the settings payload also carries `unitZh`. Clicking
  查看轨迹 filters the trajectory using the steps on `stepTurns` and, when
  that skill has no step in the current window, shows a specific empty state
  with filter chips instead of “还没有逐步遥测”. The report `steps` array
  includes every step shown in the 12-turn window (no tighter 400-step
  slice). The native save confirmation sits in a sticky footer above the
  button with `aria-live`, so a tight host modal no longer clips it. README
  npm/release badges are pinned to this package version so an unpublished
  artifact does not display the previous published tag.
- **Compatibility fixes.** A settings save canonicalises `snapshots` aliases
  into the flat trio, so a reload can no longer undo the form; the markdown MCP
  view uses the configured `mcpToolP95Ms` (older payloads fall back to 5000);
  the native settings form retries the canonical route when a versioned POST
  answers 200 HTML instead of JSON; README/release counts match this release.
- **Advice hardening.** Rate gates with fewer than 8 windows cap at `info`;
  `token-cost` needs at least 3 token-bearing windows; prune advice needs a
  95% interval and never fewer than 6 loads; MCP server error advice needs at
  least 5 calls. Scores are unchanged on the same data.
- Tests: **325 passing** (`npm test`).

## 1.21.0 — TypeScript sources + per-issue copy

- **The whole codebase is TypeScript (strict).** Sources moved to `src/`
  (`src/index.ts` host entry, `src/lib/*`, `src/scripts/*.mts` CLIs,
  `src/client/*.ts` browser snippets, `test/*.ts`). `npm run compile` emits the
  same runtime paths the package always shipped (`index.js`, `lib/*.js`,
  `scripts/*.mjs`, `client.js`) — the tarball contents are unchanged.
  `npm run typecheck` runs strict `tsc` over the host, client and test
  projects; eslint now covers `.ts`/`.mts` via typescript-eslint.
- **A git clone is not an installable plugin.** Runtime files are build output
  and are not in the checkout. Install from source with `npm install`, `npm pack`,
  then `dsh plugin add` of that tarball. Tests import `src/`, so the suite runs
  the TypeScript you edit. `npm run build:client` compiles before it writes
  `client.js`. The published tarball omits `scripts/build-client.mjs`, which
  imports the `typescript` devDependency.
- **Every issue can be copied on its own.** Each skill advice row and each MCP
  server/tool finding has its own "复制修复指令 / Copy fix" button that writes a
  self-contained Markdown repair task (title, evidence, concrete fix) — no more
  copying the whole report to hand a single problem to an agent. Clipboard API
  first, `execCommand` fallback preserved.
- **`npm test` works on Node 22.18 and 24 again.** The suite command uses an
  explicit `test/**/*.test.ts` glob because Node 22/24 treat a bare directory
  argument as an entry module; `release:check` and `scripts/build.mts` share it.
- **A fresh profile no longer fails acceptance.** `accept` skips telemetry,
  snapshot markdown and snapshot JSON until the first skill load, and only
  prints the stale-generation hint for generation-shape failures; `verify`
  skips per-turn boards and the latest snapshot until data exists. The
  clean-profile release smoke can now pass without data.
- Tests: **286 passing** (`npm test`).

## 1.20.5 — atomic stale-lock takeover

- **A stale `events.jsonl.lock` is taken over atomically.** A waiter renames the
  dead lock away before recreating it, so two processes that both saw the same
  crash leftover can no longer delete the winner's fresh lock and write
  concurrently. The 10 s stale threshold and the 15 s acquisition timeout are
  unchanged.
- Tests: **280 passing** (`npm test`).

## 1.20.4 — review fixes and hardening

- **Existing data directories are never re-chmodded.** `ensurePrivateDir` only
  creates new directories `0700`; a user-pointed `dataDir` keeps its mode, and
  the files inside are written `0600` instead.
- **Rotation keeps the `edit` audit ledger.** Dropped-prefix `edit` records are
  carried ahead of the newest suffix, so the edit budget, board ledger and
  impact view survive a trim.
- **The 8 MB cap can no longer be exceeded by one record.** `rotateFile` no
  longer re-checks the size the caller already decided on, so the file stays
  at or under `maxBytes` after every append.
- **Rotation cannot thrash.** Edits now count toward the same half-cap budget
  as the newest suffix (up to a quarter of the cap), so a trimmed file always
  leaves room for the next appends instead of rotating on every write.
- **Appends serialize across processes.** `events.jsonl.lock` guards the
  repair-rotate-append critical section (a lock older than 10 s is treated as
  a crash leftover), so two hosts sharing one data dir stop losing records to
  a replaced inode.
- **Leftover `.tmp` files cannot leak a stale mode.** `writePrivateAtomic`
  recreates the temp file with `0600` before renaming it, for the event log,
  settings and snapshots alike.
- **MCP tool advice names the tool in Chinese copy.** `mcp-tool-errors` and
  `mcp-tool-slow` now carry `tool`, so `withZhCopy` renders `gh/search` instead
  of `gh/`.
- **Edit impact counts failed loads as failures.** `buildImpact` only judges
  closed or failed samples and scores `!ok` as an error, so an edit after which
  every load fails reads `degraded`, not `improved`.
- **The final step of a turn is flushed even without a skill window.**
  `turn-stopping` now flushes the open step before the windows check, so the
  last step is not carried into the next turn's duration or lost entirely.
- **The dead-load noise gate resamples the same base as `abandonRate`.** Root
  windows with `evicted` censored, matching `aggregate`, so a swarm of
  zero-call subagent runs can no longer push the rule to `warning`.
- **`loadErrors` is capped at five messages.** The aggregate keeps the last 5;
  the failed count still comes from `loads - loadOk`.
- **A cleared numeric setting is an error, not a silent zero.** Blank strings,
  `null` and booleans now hit `not a number` instead of `Number(raw)` giving 0.
- **Saved settings.json values are normalized before applying.** A hand-edited
  `"windowTtlMs": "30m"` is rejected instead of being applied raw as NaN.
- **`events.jsonl` is bounded.** An append that would push the file past 8 MB
  first drops the oldest half on a record boundary, so a long-lived profile
  stops growing without limit; the newest records always survive (a single
  record larger than the cap is still kept).
- **500 responses no longer echo the internal error.** `/data`, the board and
  the config page log the detail to diagnostics and return a fixed message, so a
  corrupted store cannot leak paths or internal messages to the page.
- **The data directory is private.** Telemetry carries user message excerpts;
  the store/settings/report directories are created `0700` and an existing
  world-readable data directory is tightened on the first write.
- **Rejected saved settings are visible in diagnostics.** `view:"dev"` reports
  `settingsErrors` plus a `settings-invalid` finding instead of counting an
  invalid key as applied, and the load path warns once with the rejected keys.
- **Docs test counts stay honest.** README, README.zh, CONTRIBUTING and the
  release checklist now say 279 tests.
- Tests: **279 passing** (`npm test`).

## 1.20.3 — review hardening

A full independent review (host, client, tests/packaging, plus a second-model
pass) reproduced the issues below. Every fix has a regression test.

- **The per-turn strip counts real errors.** It read `data.isError`, but DSH's
  tool-call payload is `ToolChatData { root }`; errors now come from
  `root.isError`, and the strip retries the report when the 10 s cache predates
  the turn (rapid consecutive turns used to render nothing).
- **Settings writes cannot lose a field.** Both HTTP paths now merge inside the
  serialized write queue (`updateSettings`); two overlapping partial saves keep
  both keys. `windowTtlMs`, `reportOnTurnEnd`, `turnReports` and `promptHint`
  are read live, so "saved values apply immediately" is true.
- **A failed `skill` load opens no evidence window** and no longer supersedes the
  previous skill's window; the test now asserts after turn-stop/dispose.
- **Corrupt window records cannot crash reporting.** Nested `mcp` buckets and
  tool entries are normalised on read (plus defence-in-depth guards in the
  score/report merge), and finite-but-invalid timestamps render as `—`.
- **The release checks can fail.** `canonical-route` fails on restart skew,
  `turn-boards` fails with zero boards, manual rows are INFO and excluded from
  the PASS count, and `weightsPercent` uses largest-remainder so it always sums
  to 100 (2/2/2/1 used to show 101 and fail verify-live).
- **The accept CLI is honest.** It reads `dataDir` from the served report
  (previous `JSON.parse` of an object was silently swallowed), and flag values
  no longer become the base URL.
- **The packaging doctor passes in an installed tarball** (no `client/` sources
  to compare), requires locale/scripts/README/CHANGELOG/LICENSE in `files`, and
  `--release` opens the tarball instead of only checking that it exists.
- **Client degradation works.** Versioned data/settings routes that answer
  200 HTML (DSH's prefix route) now fall back to the canonical JSON routes
  instead of showing a parse error; the stale banner is reachable again.
- **Per-turn boards carry the settled turn** (session+turn passed from
  `agent/turn-stopping`), coalesced writes emit one board per turn, snapshots
  are written atomically, and history/impact use the shared timestamp guard.
- **Security/hygiene:** the settings fence also rejects rebinding Hosts (not
  only a mismatched Origin), 403/413 paths and DNS rebinding have tests,
  analyzer/listener disposers are released on teardown, the scheduler guards
  against writes after dispose, duplicate `/skill-name` invocations collapse on
  the durable read path, the dev tab renders the settings file/warning count,
  the settings form keeps in-flight edits and labels its controls, and the
  score colours follow the configured grade floors.
- Tests: **258 passing** (`npm test`, jsdom installed).

## 1.20.2 — MCP board and settings readability

- **MCP tab rebuilt.** The old tab was one SVG chart with two thin bars plus a
  bare grid: the value label collided with the threshold line, the last table
  column was clipped ("2606/260…"), and the table had no container. It is now a
  latency card with CSS meters (p50 solid, p95 tinted, dashed threshold marker
  on the track), a carded server table with a grade chip, and carded advice /
  failing-tool sections. Latencies render as `2.6s` / `180ms` so nothing is
  truncated. With no recorded calls the tab is a single empty card instead of a
  chart card plus an empty table that read as two broken panels.
- **Settings readability.** Weight fields show a `%` unit, grade-floor help no
  longer repeats the label ("A 级下限 / A 级下限。"), units are localized in the
  Chinese form and web page (`loads → 次加载`, `edits → 次修改`), the config
  dialog is titled 「配置」 with the field summary as its subtitle, and the web
  page keeps readable headings in dark mode.
- **CSS collision fixed.** The advice container reused `.sev-sub`, which also
  styles the panel subtitle, so the later rule silently restyled the header.
  Advice blocks now use `.sev-advice-list` / `.sev-card`.

## 1.20.1 — board honesty pass

- **The 「配置」 button no longer relies on `window.open`.** The desktop shell
  denies every popup (`setWindowOpenHandler` returns `deny`; only `https:` URLs
  are handed to the browser), so on an `http://127.0.0.1` board the button did
  nothing at all. It now opens the same settings form in an in-panel dialog,
  with Escape/backdrop close and the web-config link hidden where the shell
  would deny it. The web page and the native bundle seat still exist.
- **The dev tab reports real diagnostics.** The data route now carries a `dev`
  block (loaded module vs package on disk with the restart-skew flag, claimed
  route/tool counts, settings file, warning count) and the tab renders it next
  to the effective scoring standard; the data endpoint shown is the versioned
  URL the client actually calls, not the bare prefix.
- **The MCP latency chart follows the configured threshold.** `mcpP95Ms` now
  ships with the report, so the alert line can no longer disagree with the MCP
  advice that uses the same number (3000 ms remains the older-payload fallback).

## 1.20.0 — per-step trajectory

- **Per-step loop telemetry:** the recorder persists one row per agent step
  (turn, step, tool calls/errors, MCP calls, loop errors, tokens, duration,
  loaded skills). `lib/steps.js` scores each step 0–100 and groups turns.
- **New board tab 「轨迹 / Steps」:** step KPIs, recent-turn comparison with
  deltas, per-turn step list with score chips, and a skill filter. Each skill
  card gets a「查看轨迹」button that opens the tab filtered to that skill.
- Step records are additive event-log rows; old telemetry stays readable.
- **Multi-skill turn strip:** each skill loaded in a turn keeps its own chip
  and now its own "next fix" (up to three); previously only the first global
  suggestion was shown. Covered by a two-skill regression test.
- **npm bin targets normalized** (`scripts/*.mjs` without `./`): npm 11 was
  stripping all three bins at publish time with an "invalid and removed"
  warning, so a published install would have lost the CLI helpers.
- **One-command build:** `npm run build` (format/lint/client/doctor/tests),
  `npm run build:pack` (adds tarball + release doctor), `npm run build:install`
  (also installs into the desktop profile), `npm run build:fast` (client +
  doctor only). Implemented in `scripts/build.mjs`.
- Tests: **239 passing** (new step scoring/recorder/report/client-filter suites).

## 1.19.1 — test hygiene

- Client tests share one `createHost(window, style)` helper and top-level
  `createRoot`/`act` imports instead of 18 copies of the same setup.
- No runtime change; 232 tests still passing.

## 1.19.0 — board charts + client parts + tooling

- **Client split with a zero-dependency builder.** `client.js` is now generated
  from `client/*.js` by `scripts/build-client.mjs`; `prepack`/`pretest` rebuild
  it, doctor fails when the shipped file is stale, and `client/README.md`
  documents the workflow. The package still ships one self-contained loader
  factory, so installation needs no build.
- **Terminal scripts share plumbing.** `scripts/lib.mjs` now owns bridge/base
  discovery, dashboard base, expected version and timeout HTTP GET; accept and
  verify use it (tests cover precedence and error messages).
- **Formatting/linting.** Prettier (config + `format`/`format:check`) and ESLint
  10 flat config (`lint`) added as dev dependencies; all source files formatted.
- **Board charts (pure SVG, no dependency):** score distribution histogram with
  average marker, per-skill trend sparkline, evidence-coverage donut, MCP
  p50/p95 latency chart with the 3000 ms threshold, and session-activity bars.
  Charts also appear on the Runs and MCP tabs; every chart carries an
  `aria-label` with its data.
- **Tests:** 232 passing; lint/format/doctor/package gates re-run in 1.19.0.

## 1.18.5 — hygiene follow-up

- **Locale metadata restored.** DSH reads `locale/<lang>.json` for the plugin's
  localized market title/description; 1.18.4 wrongly deleted it. The files are
  back, trimmed to `meta.title` + `meta.description` only (the old 16 unused UI
  keys were the actual drift), and the doctor now checks both locale metas.
- **Settings group metadata now comes from the host.** Every field ships
  `group`/`groupZh`; the client groups by it and keeps its local classifier only
  as an older-payload fallback, removing a second copy of the grouping rules.
- Tests: **228 passing**.

## 1.18.4 — code hygiene

Full review: [docs/CODE-REVIEW.md](docs/CODE-REVIEW.md).

- Removed dead `locale/*.json` (unused at runtime, already drifted from the
  client dictionary), with exports/files/doctor/docs updated.
- Consolidated duplicated helpers: `lib/random.js` (FNV hash + mulberry32) and
  `lib/html.js` (HTML escape) used by score/report/index/render/settings.
- Deleted dead TEXTS keys and CSS left by the removed More-menu/detail surfaces;
  documented the real client seats in the file header; added the missing
  `.sev-btn--ghost` rule.
- Restored serialized atomic settings writes (a regression from an earlier
  refactor) and added a regression test; added a settings-group drift test.
- Added `.editorconfig` and `.gitignore`.
- Tests: **227 passing**.

## 1.18.3 — settings aligned with the general settings layout

- Per-setting help lines (zh/en), units (loads / ms / tokens / edits), and
  switch-style booleans for the 25 settings; section rows now use the same
  label + description + control pattern as DSH's 通用设置.
- The web config page renders the same help text and units.
- 225 tests.

## 1.18.2 — panel and settings polish

Reference: the context-insight panel (`dsh-context`) and the generic settings
layout.

- **Board panel**: KPI row (skills / loads / actionable / average score), a
  search box, an "needs a fix" filter chip, a “Configure” shortcut next to
  Refresh/Copy, and a last-updated stamp.
- **Native settings form**: a bilingual heading + subtitle, and the missing
  `windowTtlMs` field (25 settings); labels/group titles follow the app locale.
- English TEXTS parity restored for every new string; 225 tests.

## 1.18.1 — four-layer audit fixes

Full report: [docs/AUDIT.md](docs/AUDIT.md). Findings reproduced and fixed
across host data, scoring, HTTP, client and packaging.

- **Data integrity:** `__proto__` telemetry keys can no longer pollute
  `Object.prototype` or crash reports; a torn final JSONL line is repaired
  before the next append; cumulative window snapshots no longer double-count
  run counters.
- **Correctness:** the bootstrap CI uses the same scoring options as the point
  estimate; recorded static profiles are normalised; evicted windows are
  censored from abandoned-run scoring; grade floors are sorted, not clamped.
- **Privacy/size:** skill bodies are no longer persisted or shipped in reports.
- **Performance:** report cache keyed by store identity + 2 s TTL; stable locale
  subscriptions; memoized cards.
- **HTTP:** same-origin write gate + `x-skill-eval-config` header, atomic
  serialized settings writes, merged-weight validation, byte-accurate 413,
  versioned board/config pages render their own base.
- **Client:** request generation guard, focus trap/restore, clipboard cleanup,
  settings-page styles, duplicate i18n key fixed, aria roles/live status,
  English TEXTS parity.
- Settings: `windowTtlMs` (25 fields), bounds aligned with the Config schema.
- Tests: **225 passing**.

## 1.17.5 — last mixed-language strings

- Ranking note and validity statements are bilingual (`noteZh`, `canSayZh`,
  `cannotSayZh`); HTML board and client panel pick the Chinese copy.
- 212 tests at the time.

## 1.17.4 — advice localization and README tightening

- Every advice rule carries `titleZh`/`fixZh` (MCP names filled in); localize
  the whole report once for the HTML board; client cards/MCP list/turn strip
  select the Chinese copy. README opens with a Chinese TL;DR; config key list
  moved to `docs/DETAIL.md`; full config documented.

## 1.17.3 — release candidate

- Copy button falls back to `execCommand('copy')` with failure feedback.
- Packaging: LICENSE, explicit `files`, three bins, release scripts and doctor
  release gate; clean-profile smoke documented in `docs/RELEASE.md`.

## 1.17.0

Board and settings moved to the same seats the context plugin (`dsh-context`)
uses, per the request to follow that pattern.

- **Board = sidebar panel + main panel.** Registers `sidebar.panellist`
  (id `skill-eval`, order 40, gauge icon, localized label) and `main` keyed
  `skill-eval`. Clicking the sidebar icon opens a full central board panel:
  header with skill/actionable counts, tabs (skills / runs / MCP / dev),
  refresh and copy, reusing the existing SkillCard/RunsView/McpView/DevView.
- **Settings = bundle config page.** Registers `plugins.bundle.config` keyed
  `dsh-skill-eval` (the bundle's own page under Plugins), replacing the row
  config seat; the native settings form is unchanged.
- Removed: the session-header More-menu board row and the row-config seat.
  Kept: the in-conversation result strip, the versioned web board, the
  debug-only popup (opt-in).
- Client tests rewritten for the new seat set (208 passing).

## 1.16.1

- **Versioned page aliases.** `/skill-eval/board/<version>` and
  `/skill-eval/board/<version>/config` are registered as exact routes each
  release. Hot-reloaded generations cannot reclaim the canonical page route an
  older generation still owns, which is why the bilingual board initially kept
  serving the old page; the versioned alias is always the current one. The
  client's board/config links and the verify/accept scripts use it (with a
  canonical fallback for a clean start).
- Verified live: `?lang=zh` / `Accept-Language: zh-CN` return Chinese chrome on
  `/skill-eval/board/1.16.1`, the settings page renders Chinese labels, and the
  English default is unchanged.

## 1.16.0

The board and the settings page are bilingual (中 / EN).

- Language resolution: explicit `?lang=zh|en` → `Accept-Language` header →
  English fallback (pure `resolveLang`, unit-tested).
- The board translates its chrome: title, scoring line, totals, dimension names,
  next steps, evidence (can / cannot say), screened edits, MCP and runs tables,
  plus a `中文 / English` switch link.
- The settings page translates group titles, all 24 field labels, banners and
  buttons; the switch keeps you on the page.
- Advice titles/evidence/fixes come from the host rules and stay in English for
  now; the surrounding chrome is translated. Documented in `docs/ENTRYPOINTS.md`.
- 208 tests (new i18n suite + route-level language checks: header wins over
  default, explicit query wins over header).

## 1.15.5

Entry points consolidated to three human surfaces.

- Kept: the in-conversation result strip (`conversation.chat.turnTail`), one
  **Skill eval board** row in the session header's **More** menu
  (`conversation.session.header.views.actions`), and the plugin's own row config
  page (`plugins.row.config`) for scoring settings.
- Removed as duplicates: the plugin detail-page section
  (`plugins.detail.section`) and the always-on sidebar button; the sidebar
  button and the popup now come back together only with
  `window.__SEV_ENABLE_POPUP__ = true` (debug surface).
- `docs/ENTRYPOINTS.md` (bilingual) is the single reference for where things are;
  the READMEs point at it instead of repeating the tables.

## 1.15.4

Hot reload now actually works on this machine — documented and verified.

- The desktop profile patch gained an `hmr` entry with
  `root: ["/Users/adams/Documents/dsh-plugins/dsh-skill-eval"]`, so Cordis HMR
  watches the plugin source directory. A source edit (or `touch`) replaces the
  running plugin generation **without a restart**; the versioned route changes
  from `text/html` to `application/json` immediately.
- Verified end to end on the live host: 1.15.2 → 1.15.3 → 1.15.4 all rolled
  over through HMR, `dsh-skill-eval-verify` reached 10/10 PASS (including the
  first per-turn board), native client seats became active
  (`plugins.row.config` key `dsh-skill-eval#skill-eval`,
  `conversation.session.header.views.actions` id `skill-eval-board`,
  `sidebar.footer.action`, `plugins.detail.section`, `conversation.chat.turnTail`),
  and a live settings save (35/25/25/15) moved the report's `weightsPercent`
  immediately.
- Two caveats recorded in docs: the **canonical** `/skill-eval/data` and
  `/skill-eval/settings` routes can still be served by an older leaked instance
  after a reload — use the versioned routes (what the client and verify do); and
  a page refresh is only needed if the client HMR receiver did not swap the
  bundle.
- `docs/DEV-RELOAD.md` rewritten around this recipe.

## 1.15.3

Hot reload works when the plugin is installed as a **tarball** into the profile,
not as a `link:` dependency.

- Root cause of "I edited the code and the live host kept running the old
  module": with a linked package the loaded files live outside the profile
  directory, and Cordis HMR only replaces plugins whose loaded files below the
  profile changed. Installing `npm pack` output (`file:…/dist/<name>-<v>.tgz`)
  puts a real copy under `profile/node_modules`, so a Plugin Manager
  recomposition swaps it in place — verified by bumping the version and watching
  `/skill-eval/data/<new version>` turn from `text/html` into JSON with no
  restart.
- `dist/` holds the installable tarball; `docs/DEV-RELOAD.md` documents the
  pack → `dsh plugin add` → recompose loop, and the link-install caveat.

## 1.15.2

Packaging doctor: `dsh-skill-eval-doctor` (or `npm run doctor`).

- Twelve pre-flight checks for the failures that only show up as "the plugin
  silently does not appear after a restart": manifest name/version/exports,
  `dsh.engines`, bundle patch presence, client platform, the patch row id, the
  native settings key the row implies (`<package>#<row>` must literally appear in
  the client), every relative import resolving across host/client/lib, locale
  dictionary parity, and the client's `DATA_VERSION` matching package.json.
- Runs in milliseconds and exits non-zero on any drift, so it can guard a release
  or precede a restart.

## 1.15.1

One-command post-restart verification: `dsh-skill-eval-verify` (or
`npm run verify`).

- Checks, in order: the versioned data route returns JSON with all report keys;
  the settings API returns 24 fields and effective values; the board HTML carries
  the next-steps / evidence / ledger sections; the settings page renders its
  fields; the latest snapshot has skills and runs; per-turn boards appear once a
  turn has settled; canonical and versioned routes agree and weights sum to 100;
  plus two manual rows for the native seats the CLI cannot inspect.
- The "no restart yet" case is reported the way it actually looks: versioned
  route answers `text/html`, so `versioned-json` fails and the summary says to
  restart — no false green.
- Verified against a disposable profile running the same package: 10/10 PASS,
  including `report-contract` (canonical=versioned) and the settings API.

## 1.15.0

One board per execution.

- **Per-turn boards.** Every settled turn that loaded a skill now writes its own
  pair under `reports/turns/<session>-t<turn>.{md,json}` (in addition to
  `latest.*`), with retention `turnReportsKeep` (default 50) and a switch
  `turnReports` (default on). This is the literal "每次执行后结果在单独的看板":
  each run keeps its own snapshot instead of overwriting the previous one.
- **`skill_eval_report {view:"turns"}` / `/skill-eval turns`** lists those
  boards newest first (time, session, turn, skills, size, file) in markdown or
  JSON, so an agent can open the exact board for one run.
- Both surfaces cost zero model tokens; the writer is still debounced and
  failure-tolerant (a broken turn board never blocks the latest snapshot).

## 1.14.0

MCP debugging got per-tool latency, not just per-server.

- **Per-tool samples.** Every `mcp__<server>__<tool>` call now records duration into
  the window (bounded at 20 samples per tool, merged across windows), so a tool
  that is fine on average but terrible at the tail shows up.
- **Report rows** carry `avgMs / p50Ms / p95Ms` per tool next to calls/errors.
- **`mcp-tool-slow` warning** (`mcpToolP95Ms`, default 5000, needs ≥2 calls):
  `MCP tool "context7/query-docs" has a slow tail — p50 4000ms · p95 9000ms`.
- **`/skill-eval mcp` markdown** gained a _Slowest tools (p95)_ section and shows
  p95 next to error counts for failing tools.
- Aggregation was carrying tools only as calls/errors; it now carries samples and
  ms through `aggregate`, so the numbers survive every merge step.

## 1.13.0

Developer diagnostics — the "is this thing actually working" view.

- **`skill_eval_report {view:"dev"}` / `/skill-eval dev`** reports the module
  generation loaded versus the version on disk (the ESM-cache restart trap:
  `module 1.10.1 vs disk 1.13.0 — restart DeepSeek Harness`), the data directory
  and settings override file, store health (records, type counts, last-event
  age, failed writes, queue), the routes this generation actually registered,
  registered tools, inspect-provider state, recent host warnings, and findings
  with severities.
- Route/tool/inspect registration and warnings are now recorded in a diagnostics
  registry at apply time, so the view reflects what really mounted instead of
  what the code intended.
- This is the "developer mode" half of the objective: one command answers why an
  edit is not visible and which generation is live.

## 1.12.2

- **Graceful degradation on an older host.** The native settings page detects a
  non-JSON answer from `/settings` (the stale prefix route of a previous
  generation) and explains that a restart is needed, with a link to the web
  settings page instead of showing an empty form.
- **Real-payload compatibility fixture.** `test/fixtures/live-1.10.1.json` is an
  actual payload captured from the running 1.10.x host (turnLoads present,
  `edits`/`validity` absent); the new client is tested against it so a newer UI
  never breaks on an old host.
- **docs/DEV-RELOAD.md** — why edits do not appear until a restart (ESM module
  cache + boot client scan), how to probe the live generation, the debug
  switches, and the disposable-profile verification recipe that produced the
  17-check PASS evidence.

## 1.12.1

- Settings weight fields use the same 0-100 scale the profile config uses
  (step 5) instead of 0-1, so the native page can save 30/35/... directly.
  Both scales still normalise at scoring time.
- Acceptance CLI now passes the settings-API and config-page probes to the
  runner and resolves them under the dashboard base path (configurable with
  `DSH_SKILL_EVAL_BASE`), so `dsh-skill-eval-accept` covers 17 checks.
- Verified end-to-end on a disposable profile: 1.12.0 host routes
  (`/data`, `/settings`, `/config`) all answer, settings POST saves +
  normalises (35/25/25/15 → 0.35/0.25/0.25/0.15), invalid values return 400,
  and acceptance is fully green there.

## 1.12.0

Settings moved into DSH's own settings, and the board into the More menu.

- **Native plugin settings page.** The bundle patch already declares row
  `skill-eval`, so the plugin now registers `plugins.row.config` keyed
  `dsh-skill-eval#skill-eval`: Settings → Plugins → this plugin's row gains the
  standard configure control, and the page renders the same tunables natively
  (grouped weights/thresholds, cost, advice lifecycle, MCP, output) with a
  Save that applies immediately and persists to `settings.json`.
- **Settings JSON API** (`<base>/settings` plus a versioned alias): GET returns
  field definitions + effective values; POST accepts JSON or form bodies, then
  validates, saves and applies. Backs the native page; the HTML page keeps
  working.
- **Board in the More menu.** Registers
  `conversation.session.header.views.actions`, so the session header View row's
  **More** menu gains a `技能评测看板` row that opens the board and dismisses the
  menu.
- Acceptance gained a `settings-api` check (16 in-process checks).

## 1.11.0

Native DSH entry points instead of only a URL.

- **Sidebar entry (always on).** A small gauge button beside Settings now opens
  the reporting board in a new tab (with `window.__SEV_ENABLE_POPUP__ = true` it
  still opens the modal instead). Previously this required the popup opt-in.
- **Plugin detail page section.** Under Settings → Plugins → `dsh-skill-eval`
  the detail page now carries a section: how many skills have telemetry, how
  many have an actionable fix, and buttons for _Open board_ / _Scoring
  settings_. It renders null for every other plugin's subject.
- Registered seats now: `conversation.chat.turnTail` (turn strip),
  `sidebar.footer.action`, `plugins.detail.section`, and `shell.overlay` when the
  popup is enabled.

## 1.10.1

- Hot-reload fix: the dashboard page and the settings page are registered as
  **exact** routes (exact wins over any prefix), so a previous generation still
  owning the `/skill-eval` prefix can no longer shadow them. The prefix route
  stays as a best-effort fallback for other subpaths.

## 1.10.0

The reporting board became a real board, and it got a settings page.

- **Dashboard** (`<dashboardPath>`, e.g. `/skill-eval`) now leads with the
  reporting material instead of only skill cards: **Next steps** ranked by
  expected gain / effort (same ranking as `loop all`), **What the evidence
  supports** (validity: coverage, ranking significance, can/cannot-say lists),
  **Screened edits** (the ledger), then skill cards, MCP, MCP fixes and runs.
- **Configuration page** (`<dashboardPath>/config`): every tunable in one form
  (weights, grade thresholds, samples, advice, token budget, cache weight,
  prune, edit budget, exploration window, MCP thresholds, output toggles).
  Saving validates bounds, writes `settings.json` into the data directory,
  applies immediately in memory and wins over the profile config on reload.
  Invalid submissions return the page with per-field errors and change nothing.
- `/skill-eval config` prints the effective values and the override file path.
- Acceptance gained a `config-page` check (now 15 in-process checks).
- Dashboard header links to the settings page; settings page links back.

## 1.9.0

Two time-aware answers, plus a written scenario matrix.

- **`view:"history"` / `/skill-eval history <skill>`** — chronological load
  table (ok, calls, errors, corrections, latency, turn) and a half-over-half
  trend (`improving` / `degrading` / `flat` / `not-enough-data`) with the
  problem-rate change spelled out.
- **`view:"impact"` / `/skill-eval impact <skill>`** — pairs every screened edit
  with the loads recorded before and after it and judges the error-rate delta:
  only ≥2 closed loads per side and >15pp counts as improved/degraded, anything
  else is `inconclusive` with the reason. This is the "did my edit help?" loop
  closing, and it starts working automatically as samples accumulate.
- **docs/SCENARIOS.md** — 25+ scenarios (single skill, cross-skill, edit
  governance, MCP, runs, config) each mapped to its entry point, expected answer,
  status, plus the six things the tool deliberately does not do.

## 1.8.0

- **Validity dashboard.** `skill_eval_report {view:"validity"}` (and
  `/skill-eval validity`) reports only what the stored evidence supports:
  coverage (skills, intervals, provisional, actionable), ranking significance,
  advice severity counts, ledger composition and — the point — an explicit
  **Cannot say yet** list (no interval at n < minSamples, before/after effect of
  an edit, token cost of a skill the model never loaded). The same payload is in
  the report JSON as `validity`.
- **Edit history in the turn strip.** Expanding a turn now shows the last three
  ledger entries for that skill (verdict icon, dimension, hypothesis) next to
  the fixes, so the conversation carries the evolution, not just the score.
- **Prompt hint** now teaches the safe order: report → `skill_eval_review` →
  edit → re-measure, and points at `view:"loop"` / `view:"validity"`.
- `docs/WORKFLOW.md` gained the validity entry point.

## 1.7.0

- **Batch plans are ranked by expected gain per unit of effort** instead of raw
  score: `impactOf()` weighs headroom (100 − score), severity (critical vs
  warning), evidence strength (provisional samples count less) and the usual
  cost of the fix dimension (static edit ≈ 1x, behaviour change ≈ 2.5x). The
  batch view prints `priority N` with the reasons, so "fix this first" is
  defensible rather than alphabetical.
- **docs/WORKFLOW.md**: the one-page operating manual — flow diagram, the three
  roles (human / agent / plugin), when to use which entry point, the six
  self-deception guards, common states and the honest-limits list. Linked from
  both READMEs.

## 1.6.0

- **Batch loop.** `skill_eval_report {view:"loop", all:true}` and
  `/skill-eval loop all` return one compact plan per skill that currently has an
  actionable fix, worst score first.
- **Next step in the conversation strip.** The turn card now shows
  `下一步 · 可改 <skill> · <dimension> · <fix>` when the turn's skill has a
  critical/warning fix, so the strip points forward instead of only reporting
  history. Locale strings added for both languages.

## 1.5.0

- **Guided optimization loop.** `/skill-eval loop [skill]` (and
  `skill_eval_report {view:"loop"}`) turns the current report into the next
  concrete step, RRSI style: pick the worst skill with actionable advice, cap it
  at that skill's annealed `adviceBudget`, emit the chosen fixes, require a
  `skill_eval_review` screening (leakage critic) before applying, honour the
  exploration directive, then ask for a re-measurement round and warn that
  point-estimate moves are not enough — the interval has to move.
- A quiet skill or an empty dataset explains itself instead of failing.
- Pairs with the ledger: accepted edits anneal the budget, same-dimension edits
  trigger the exploration directive, so repeated `/skill-eval loop` calls walk
  the RRSI loop.

## 1.4.0

RRSI P2/P3 plus the two static-check gaps recorded in `docs/COMPARISON.md`.

- **Annealed edit budget (P2).** Each skill carries `adviceBudget`: it starts at
  `editBudgetMax` (4), anneals toward `editBudgetMin` (1) over
  `editBudgetHorizon` (6) _accepted_ ledger edits using the RRSI cosine schedule,
  and caps how many fixes the report presents as actionable this round.
- **Exploration directive (P3).** When the last `noveltyWindow` (2) reviewed
  edits for a skill all targeted one dimension, the report emits
  `exploration: {stuck, suggestion, reason}` pointing at the least-used
  untouched dimension; `/skill-eval review` now accepts a `dimension`.
- **Reference integrity.** The static profile gains `reference-integrity`
  (weight 8): every `references/…`, `scripts/…`, `assets/…` path in the body is
  checked against the skill directory at load time (best-effort; the check is
  skipped rather than faked when no filesystem view exists). Missing files raise
  a critical `broken-references` rule.
- **Anti-trigger check.** `anti-trigger` (weight 5) scores whether the skill
  says when _not_ to use it; absent → info-level advice.
- **Skill-name check.** `skill-name` (weight 4) enforces kebab-case ids per the
  agentskills.io contract; a violation is a warning.
- New config: `editBudgetMax`, `editBudgetMin`, `editBudgetHorizon`,
  `noveltyWindow`.

## 1.3.0

RRSI P1 mechanisms (see `docs/RRSI-NOTES.md` §6.1).

- **Leakage critic.** New `skill_eval_review` tool screens a proposed skill edit
  before it is applied: hardcoded answers/expected outputs, named benchmarks,
  task ids, machine-specific paths, date windows and input-shape special-casing
  are classified `reject`/`warn`/`accept`, with a required falsifiable
  hypothesis. `lib/critic.js` is pure and tested.
- **Audit ledger.** Every review appends an edit record (skill, hypothesis,
  verdict, reason codes, diff hash) to the telemetry store. The report exposes
  `edits`, `skill_eval_report` returns it, and the Cordis Inspect provider grew
  an `edits` method — so a fix is traceable to the hypothesis it was meant to
  test.
- **Pruning.** A well-sampled skill (`pruneMinLoads`, default 6) whose score is
  below `pruneMaxScore` (60) and whose 95% interval also sits low raises a
  `prune-candidate` critical rule: delete it or merge its one useful step into a
  skill that gets used.
- New config: `registerReviewTool`, `pruneMinLoads`, `pruneMaxScore`.

## 1.2.0

Two RRSI-derived P0 mechanisms (see `docs/RRSI-NOTES.md` §6.1).

- **Noise floor on advice.** The five rate-based rules (post-load errors, user
  corrections, ignored loads, trigger collisions, loop errors — plus MCP rules
  already thresholded) now bootstrap their window-level rate and only keep
  `critical`/`warning` when the 95% interval's low end clears the threshold.
  Signals that are above the mean but still inside noise are reported as `info`
  with the interval in the evidence ("not outside noise yet"). `adviceNoiseFloor:
false` restores the old behaviour.
- **Measured token cost.** Real provider usage from every committed
  `assistant/message` is attributed to the open skill windows
  (`inputTokens/outputTokens/cacheReadTokens`), aggregated into
  `stats.tokensPerLoad` (cached input weighted by `cacheReadWeight`), and used
  for: the efficiency dimension (over `tokenBudgetPerLoad` costs up to 35 points),
  a new `token-cost` advice rule, the Runs board totals and the in-conversation
  card ("≈N tok/load"). `countTokens: false` disables capture. Per-load cost divides only by windows that carried
  real usage; cached input defaults to weight 0.
- New config: `tokenBudgetPerLoad` (20 000), `cacheReadWeight` (0.1),
  `countTokens` (true), `adviceNoiseFloor` (true).
- Token attribution is tested per window, including cache reads and ignoring
  other sessions.

## 1.1.0

- **Results now land in the conversation.** A completed turn that loaded a skill
  gets a result strip above its action row: skill scores, this turn's call and
  error counts, and an expandable fix list. It reads durable per-turn loads from
  `turnLoads`, costs zero model tokens and needs no popup.
- The popup (sidebar button + modal) is now **opt-in**: set
  `window.__SEV_ENABLE_POPUP__ = true` to bring it back. The JSON/API/html
  surfaces are unchanged and still back the in-conversation card.
- Skill loads record the loop `turn` that produced them; the report exposes
  `turnLoads` grouped per session+turn.
- New Claude-Code-pattern test corpus (`test/corpus/`): document-style,
  MCP-dependent, anti-trigger, overlong-monolith and weak-trigger skills, each
  with an asserted verdict; `docs/COMPARISON.md` records the remaining gaps
  (anti-trigger text, frontmatter integrity, reference link integrity, script
  correctness, optional metadata).
- Repository moved to `~/Documents/dsh-plugins/dsh-skill-eval`; the profile
  dependency and symlink were re-pointed.
- Acceptance tooling no longer hardcodes a GUI port: `scripts/accept.mjs`
  resolves the base URL from the argument, then `DSH_WEB_URL`, then
  `~/.dsh/remote-web-ui-relay-bridge.json` (`upstream`), and reports
  **UNREACHABLE** separately from **stale generation** so a wrong port is not
  mistaken for an old module.
- The manual acceptance row now points at the in-conversation strip instead of
  the opt-in popup.
- Live MCP capture was verified against the installed servers (context7 call
  bucketed with latency, health and per-tool breakdown).

## 1.0.0

First stable release. Everything below was built and verified inside one session
against DeepSeek Harness 0.2.2-rc.3; the acceptance report lives in
[docs/ACCEPTANCE.md](docs/ACCEPTANCE.md).

### Recording

- Records every `skill` tool load with duration, success/failure and session id.
- Records user-typed `/skill-name` loads by reading `source.kind ===
'skill-invocation'` messages on `agent/pre-step`, deduped by message id.
- Observation window per load: tool calls, tool errors, MCP calls, loop errors,
  retried model requests, user corrections, sibling skill loads.
- Windows survive the turn boundary (the correction that proves a skill failed
  usually arrives in the next user message) with a TTL sweep.
- Parallel loads inside one loop step stay open together instead of being scored
  as a collision; a load in a later step is a real switch.
- Root vs subagent origin is recorded so short subagent runs do not count as
  "ignored skill".
- MCP tools are bucketed per `mcp__<server>__<tool>` with latency samples.

### Scoring

- Skill score: static 30% / reliability 25% / effectiveness 30% / efficiency 15%,
  A–F bands, provisional + confidence labels.
- Static authoring checks (9, weight-summing 100): description, trigger
  language, whenToUse, size, sections, progressive disclosure, placeholders,
  examples.
- Runtime dimensions from load success, post-load tool error rate, loop errors,
  user corrections, ignored loads, sibling collisions, cost.
- 95% bootstrap confidence interval per skill (seeded, reproducible) and per run.
- Ranking caveat when two skills' intervals overlap closely.
- Run score with its own dimensions (quality 0.40 / stability 0.30 / outcome
  0.20 / efficiency 0.10), interval, confidence, provisional.
- MCP health per server (`100 − 70·errorRate − slow penalty`) with p50/p95,
  failing tools and MCP-specific fixes.
- Standard is user configuration: `weights`, `thresholds`, `minSamples`,
  `ciResamples`, `mcpErrorRatePercent`, `mcpToolErrorRatePercent`, `mcpP95Ms`.
  Weights normalise, a zero weight drops the dimension, unordered thresholds are
  repaired, all-zero falls back to defaults.

### Surfaces

- `skill_eval_report` tool (`skill`, `view: summary|mcp|runs|standard`, `format`).
- `/skill-eval` command (`<skill>`, `mcp`, `runs`, `standard`, `accept`).
- Sidebar footer action + modal overlay with 4 tabs (Skills / Runs / MCP / Dev),
  5 s auto-refresh, copy-as-markdown, Escape/backdrop close.
- HTML dashboard `GET /skill-eval` and JSON API `GET /skill-eval/data`
  (plus a versioned alias).
- Per-turn snapshot `reports/latest.md` + `latest.json` (no model tokens).
- Cordis Inspect provider `skill-eval` (`summary|skill|mcp|runs|standard`).

### Reliability and diagnostics

- Every listener is failure-contained; the two waterfalls always call `next()`.
- Telemetry never touches the durable session log; it lives in
  `$DSH_HOME/skill-eval/<profile>/events.jsonl`.
- `dispose()` flushes queued writes (a real data-loss bug found by tests).
- `node scripts/accept.mjs` and `/skill-eval accept` detect a stale host
  generation; the popup shows a red banner when its payload predates the boards.
- `DSH_SKILL_EVAL_DEBUG=1` mirrors diagnostics to stderr.

### Tests

118 tests, no build step: unit, integration through a fake host, jsdom rendering
of the real popup components, snapshot/acceptance, and seeded property tests over
the scoring pipeline.

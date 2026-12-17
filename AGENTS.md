# AGENTS.md — Principal Engineering & Archetype-Scoped Stop-Gate Contract

Applies to all local coding agent runs (Antigravity / `agy`, Claude Code, Codex) inside this repository or workspace.

## 1. Hard Scope, Safety & Workspace Hygiene

* **Protect Existing Work:** Inspect `git status` and untracked files first. Never run destructive `git clean` or overwrite untracked user directories (`.agents/`, `.codex/`, `AGENTS.md`, `CLAUDE.md`) or frozen baseline evidence files (`reports/*live_evidence*`, frozen submission snapshots).
* **Temp Isolation & Path/Secret Redaction:** Place all scratch clones, downloads, and throwaway probes strictly under `%TEMP%` / `/tmp` (never create folders on `Desktop`). Never print, commit, or write raw API keys, tokens, `.env` values, or unredacted `<REDACTED_HOME>\...` paths into logs, commits, or `RETURN_*.md` reports.
* **Byte & Line-Ending Hygiene (Windows 11 + Cross-OS):**
  * Write all JSON, YAML, `.ts`, `.tsx`, `.css`, `.md`, and source files in **UTF-8 without BOM** (`[System.Text.UTF8Encoding]::new($false)` in PowerShell or `fs.writeFileSync(..., 'utf8')` in Node; never PowerShell 5.1 `Set-Content -Encoding UTF8`).
  * Keep `.sh` container scripts in strict LF (`\n`) endings, set `git config core.autocrlf false` when generating unified diffs, and pipe secrets as raw UTF-8 bytes without trailing `\r\n`.
* **Zero-Egress & $0.00 Developer Billing Invariant (InterlockForge):**
  * Never declare `permissions.external`, never load third-party CDN fonts/scripts, and never add billable hosted LLM runtime dependencies. All AI reasoning runs natively through `rovo:agent`, `rovo:skill`, `rovo:mcp`, and deterministic Forge `action` modules.

## 2. Universal Engineering & Native-Safety Invariants (All Code Tasks)

* **Cross-Boundary Signatures & Un-Mocked Callers:** Whenever modifying any helper signature or return type (`Path` vs `str`, `dict` vs `tuple`, `{ payload, context }` single-object Forge resolver parameters), grep and test every real un-mocked caller plus at least 1 real subprocess CLI invocation (`pnpm run replay`).
* **Transport Cancellation, Linear Parsing & Fail-Closed State:**
  * Implement kill switches and timeouts at the transport layer (`AbortSignal.timeout(12000)` closing active HTTP streams immediately; never between-step boolean flags that sleep through retry backoffs).
  * Never run nested backtracking regexes on untrusted or LLM text (prevent cubic ReDoS via bounded linear character/token parsing in `src/engine/units.ts`).
  * Fail closed (`INTERLOCK_TRIPPED` / `HOLD_CALIBRATION`, never `CLEAR_TO_ENERGIZE`, `[]`, or `0`) on corrupt/missing safety state, inverted time windows, `NaN`/`Infinity`, or cross-dimension unit mismatches.
* **Forge Platform & Bundler Isolation Invariants:**
  * Root `tsconfig.json` strictly includes `["src/**/*"]` and excludes `["static", "tests", "scripts", "node_modules"]`.
  * Pure shared modules (`src/engine/*`, `src/sql/rowMappers.ts`, `src/jira/adfBuilder.ts`) have zero `@forge/*` imports and zero `node:*` imports in browser-shared modules.
  * Coerce all Forge SQL `DECIMAL(18,4)` / `BIGINT` JSON string columns to validated finite numbers and `0/1` to booleans via `src/sql/rowMappers.ts` before evaluation.
  * Background triggers (`src/triggers/*`) and workflow validators (`src/validators/*`) strictly use `api.asApp()`, check `event.selfGenerated === true` on line 1, and enforce semantic SHA-256 loop suppression.

## 3. Archetype-Scoped Product & Judge-Survival Gates

* **Archetype A — Standalone Hackathon, Take-Home & Open-Source Judge Repos:**
  * Wire real deterministic physics, SQL coercion, and UI sandboxes (`>= 45%` core rubric weight) rather than static fixture diaries.
  * Track every demo, replay, and trap fixture in Git. Start `README.md` with side-by-side Linux/macOS (`bash`) and Windows (`PowerShell`) commands that pass tests and run an offline `pnpm run replay` walkthrough in `< 60s` with `$0` API keys and zero special hardware/SDKs.
* **Archetype B — Web, Cockpit & Interactive UIs:**
  * Render Frame-0 UI locally (`0` cold-start LLM shimmer); run calculators, sliders, tabs, and filters in `< 100ms` pure client-side JS (`0` LLM roundtrips); ban `innerHTML` XSS; match every UI metric label to its true physical unit; keep primary CTAs at `y + height <= 780px` on `1440x900` and `1440x780`; enforce `0px` horizontal overflow across `1440x900`, `1440x780`, `390x844`, and `360x720`; and use at most 1 quiet `12px` footer disclosure.

## 4. Mandatory Single-Run Local Stop-Gate (Max 3 Self-Repair Retries)

Before declaring completion or writing any `RETURN_*` report, execute `pnpm run verify:gate` (`scripts/verify-stop-gate.mjs`) and pass all 5 checks:

1. **Gate 1 — Dual-Manifest, Byte-Budget, Zero-Egress & Bundler Isolation:** Verify both `marketplace` and `judge` manifest targets, Jan-5-2027 `app.rovo` budgets, `SKILL.md` frontmatter 1-to-1 `allowed-tools` parity, `tsc --noEmit`, and module import boundaries.
2. **Gate 2 — Native Vitest + `fast-check` Property-Based Suite:** Run `pnpm test` (`>= 75` assertions + `fast-check` `numRuns: 200`).
3. **Gate 3 — Clean-Room `$0`-Key Isolated Subprocess Check:** Copy tracked files into `%TEMP%` with credential-free env and execute `pnpm run replay` + `pnpm test` in `< 60s`.
4. **Gate 4 — Multi-Viewport Light/Dark Playwright & `impeccable` Visual Gate:** Verify `1440x900`, `1440x780`, `390x844`, and `360x720` in Light & Dark modes under `/forge-iframe-subpath/` (`0` console/page/HTTP errors, `0px` overflow, `< 100ms` slider flip, SHA-256 `PTW-2026-<HASH8>` issuance, `0` primary `impeccable` findings).
5. **Gate 5 — Secret/Path Hygiene & Hard Stop Rule:** Scan tracked files for secrets, unredacted home paths, UTF-8 BOM, CRLF in `.sh`, or banned packages. Maximum 3 local repair iterations; strictly forbid writing `RETURN_*_REPORT.md` while any gate check is non-zero.

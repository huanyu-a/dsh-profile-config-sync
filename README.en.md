# Config Backup & Sync

> **dsh-profile-config-sync** — multi-device configuration **backup / sync / restore** for the DeepSeek Harness desktop client.

[![npm](https://img.shields.io/npm/v/dsh-profile-config-sync?style=flat-square&logo=npm&logoColor=white&label=npm&color=cb3837)](https://www.npmjs.com/package/dsh-profile-config-sync)
[![release](https://img.shields.io/github/v/release/huanyu-a/dsh-profile-config-sync?style=flat-square&label=release&color=2f81f7)](https://github.com/huanyu-a/dsh-profile-config-sync/releases/latest)
[![license](https://img.shields.io/github/license/huanyu-a/dsh-profile-config-sync?style=flat-square&color=3fb950)](LICENSE)
[![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-8957e5?style=flat-square)](#sync-scope)
[![groups](https://img.shields.io/badge/sync%20scope-12%20groups-1f6feb?style=flat-square)](#sync-scope)
[![tests](https://img.shields.io/badge/self--check-64%20suites%20%C2%B7%201065%20asserts-3fb950?style=flat-square)](https://github.com/huanyu-a/dsh-profile-config-sync/blob/main/docs/CHANGELOG.md)

[中文](README.md) | English

DSH keeps its configuration in a dozen places under `~/.dsh`: the profile, the global prompt, skills, agent presets, plugin settings, plugin data, workspaces and session logs.
This plugin captures them as **12 groups** into one Git repository, pushes it to your own Git remote or a WebDAV endpoint, and lays it back down on another machine — or after a reinstall, or after a bad edit.
**Every sync runs after the client has exited**, so a half-written config never reaches the repo.

Based on [QcWyGm/dsh-config-sync-plugin](https://github.com/QcWyGm/dsh-config-sync-plugin) (MIT) — rewritten and extended; see [Upstream & license](#credits).

![panel](https://raw.githubusercontent.com/huanyu-a/dsh-profile-config-sync/main/docs/panel-1.png)

---

## What it does

- **Captures 12 groups**: profile files, global prompt (`AGENTS.md` / `prompt-inject.md`), skills, agent presets, the skill-market ledger, plugin settings & workflows (14 sources), memory data, local source plugins, plugin-data slots, extra paths, workspaces and session logs (attachments and `session_projcache` included). Every group and item can be switched off; anything that could not be captured is named at the end of the log and in a persistent panel notice.
- **Two transports**: Git remotes (SSH / HTTPS — GitHub, Gitee, GitLab, self-hosted Gitea/Forgejo) and **WebDAV**, sharing one repository layout, switchable at any time.
- **Four actions, one-click scripts**: push, pull, restore (a snapshot or a git commit) and init-push, each generated as a double-clickable `.cmd` (Windows) or `.sh` (macOS/Linux).
- **Runs after the client quits**: nothing is copied while the app is running; actions can queue for the next launch, and auto-sync can relaunch the client itself.
- **No forked repository across platforms**: PowerShell on Windows, the Node engine on macOS/Linux, one shared repository with a single shared snapshot (no platform lanes); machine identity lives in `machines/`.
- **Backs up before overwriting**: files about to be replaced or deleted go to `~/.dsh/backups/` first, so a wrong restore can itself be rolled back.
- **Panel health check**: local / cloud badges (cloud re-checked every two minutes), version contract, bundle, dependencies, backup snapshots, last sync, and a to-do list with jump links.
- **Safety boundaries**: browser profiles and credential stores are blocked at three independent layers (capture, upload, engine); three per-file size tiers (>100 MB skipped at capture, ≥95 MB dropped before commit, 50–95 MB warn only); both sides of a conflict are kept; path-traversal guards.
- **Pending counts match the executor**: all three engines report the 12 groups they actually support; unsupported platform-specific sources are marked, not silently counted.
- **Self-update**: checks the npm registry only (never GitHub) and downloads / installs from the panel.

**Four keywords**: **configure** · **back up** · **sync** · **restore**.

---

## Install

Package name **`dsh-profile-config-sync`** (the npm package `dsh-config-sync` is the *upstream* project, not this one).

| Method | Entry |
|---|---|
| npm | `npm i dsh-profile-config-sync` — **the same version the panel self-update checks**; the `latest` tag points at it |
| Plugin market | Search “Config Backup & Sync” in the client's plugin market — `market-index.json` registers `source.type: npm`, so the online registry version is what gets installed |
| Offline tgz | `pnpm add ./dsh-profile-config-sync-<version>.tgz` |

**Release status**: the current documented baseline is `v0.9.1` (issue #30 scoped-package fix, packaged-host bundle check and DSH 0.3.0-rc.3 compatibility; see `package.json`); the unreleased working tree now targets and is verified live on DSH 0.3.0-rc.5 and fixes issues #33/#34/#35 (see below); the npm package publishes alongside (`npm i dsh-profile-config-sync`). Verify npm dist-tags and GitHub Releases before announcing a new release.

> **Unreleased (in progress)**: the branch work described below — one shared snapshot plus port-time cross-platform merging — is not released. `package.json` / `release-notes.json` still say `0.9.1`, and npm's latest is still `0.9.1`. It has been verified on isolated copies and applied to this machine's real profile (with a backup), and this round adds cross-platform safe restore, explicit AGENTS.md merge preview/commit, macOS init-push/first-pull/manual-watcher fixes, and DSH 0.3.0-rc.5 verification — still not committed or released.

## HTTP route admission

Every `/config-sync/*` route now declares `auth: 'required'`. On DSH 0.3 the WebServer authenticates before the
handler and passes the admitted owner Peer as the third argument; the plugin additionally checks
`peer.principal.kind === 'owner'`, so guest Peers are refused.

On older hosts such as 0.2.2-rc.5, whose `WebRoute` has no `auth` field, the handler detects
`ctx.get('connection').admit` at runtime and obtains the Peer through the Host Connection's own Host/Origin
fence and browser-session authentication. Without an owner Peer it returns 401/403; with no authentication
service it returns 503 and **never falls back to trust based on `Origin` alone**.

**Why this layer exists**: `webServer.register` is a bare HTTP carrier — the DSH docs say the carrier "owns no
authentication or Origin policy", so route authentication belongs to the composition. Through 0.6.41 the plugin relied
only on its own `originAllowed`, which treats a request without an `Origin` header as trustworthy; a bare
`curl http://127.0.0.1:<port>/config-sync/status` (the Host port changes on every start; read `DSH_WEB_URL`) returned **200** and exposed repo paths, config digests and the pending
list, and could trigger push or restore. The same request now answers **401**, and a refusal body carries only
`{ ok: false, error: ... }` — no business fields.

`package.json` still declares `engines.dsh: ">=0.2.2-rc.5"`: the old host's `connection.admit`
already exists, while the new host's route auth is an enhancement reached through
capability detection. The floor is measured, not guessed; tighten it only when 0.2.2-rc.5 no longer matters.

## Known limits

- **No mutex off Windows**: Windows capture/apply use a named mutex (`Lock-SyncRun`, exit code 3 for a second runner); the macOS/Linux engine has no such lock.
- **Platform differences follow the panel's supported state**: the current engines cover all 12 groups; a platform-specific source that is unavailable is marked unsupported instead of being silently skipped.
- **Browser profiles never enter the repo**: `browser-profiles`, `Login Data`, `Cookies` and friends are blocked at three layers.
- **`$DSH_HOME/cordis.patch.yml` is not synced**: DSH can apply a home-level `cordis.patch.yml` overlay on top of the profile patch (`ui-cua.enabled`, `offerSkill`, etc. are often placed there). This file is neither captured nor restored today; settings written there stay on this machine.
- **Cross-platform porting/merging runs on the Node engine; PowerShell applies shared files and protects against foreign-lane overwrite**: macOS / Linux translates and merges cross-platform boot snapshots entry by entry. On Windows, PowerShell applies the shared root with placeholder expansion; when only a foreign platform lane (`profile/darwin/`, `profile/linux/`) exists, it no longer aborts on missing root `package.json` — it preserves the local boot profile, stages the foreign files for review, and continues applying portable groups. Computer-use switches (`ui-cua` and `cua-*` provider rows) and models (`profile/models.yml`) now travel in the shared snapshot instead of a platform lane; on a cross-platform pull, machine entries whose paths cannot be resolved here or whose plugin is not installed keep this machine's version or are skipped (reported in `skippedByScope`), so another system's executable paths are never applied verbatim.
- **Same-platform version drift still keeps the local boot profile**: the bundle list, cordis patch, dependencies and lock are left untouched, but the model list still updates from the shared `profile/models.yml` on both engines. Only cross-platform pulls (Node side) are ported and merged for the boot package and machine patches.
- **`presets` group archives the legacy `.agent-presets` folder only**: DSH 0.3 no longer reads `.agent-presets` (upstream `compositions.md` explicitly states "Nothing reads that directory any more"). Active presets are `preset-*` declaration rows in `cordis.patch.yml` (synced via the `profile` group) and preset bundles (synced via `package.json`).
- **`prompt-inject.md` is legacy**: current DSH hosts no longer read `$DSH_HOME/prompt-inject.md`; the plugin backs it up only when present.
- **The built-in `computer-use` skill outranks a user-directory skill of the same name**: since DSH 0.3.0-rc.2 (and still in 0.3.0-rc.3), with native computer use enabled the bundled `computer-use` skill shadows `~/.dsh/skills/computer-use` (a project-level skill still wins). The plugin still mirrors the user skills directory as-is; keep a custom version as a project-level skill or set `offerSkill: false` on the CUA provider row.


### Explicit AGENTS.md merge & cross-platform safe restore (issues #33 / #34 / #35, unreleased)

- **Shared single copy stays canonical for daily sync.** `prompt/AGENTS.md` and `profile/models.yml` remain one shared snapshot (applied with backups). What is new is safety recovery for legacy lane snapshots plus an explicit, opt-in merge tool.
- **Safe restore (#34, both engines)**: `apply.ps1` no longer `Die`s when root `profile/package.json` is missing; it resolves one source directory (shared root → native `win32` lane → foreign `darwin`/`linux` lane) and reads package, lock, patch and contract from that single directory. Missing `package.json`, foreign-lane-only snapshots, or broken contract JSON keep the local boot profile and stage raw files under `profile-from-cloud/raw/` while skills, prompt, presets, models and settings continue per scope. When profile is preserved, `pnpm install`, junction cleanup and hard bundle-resolution failures are skipped; shared `profile/models.yml` still updates model rows (unless empty or carrying unexpanded tokens). Both engines write `apply-last-result.json` (`status: "full" | "partial"`); foreign-lane-only prompts are translated into `prompt-from-cloud/AGENTS.md` and never overwrite an existing handwritten local prompt (`dryRun` writes nothing, repeated apply is idempotent).
- **Explicit AGENTS.md merge (#35)**: only `AGENTS.md` gains merging, never automatically. Entry points: "Merge…" on an `AGENTS.md` conflict row (writes a `合并-Merged/` copy and sets conflict `choice='merge'` for `sync.ps1` to apply on the next Pull) and a persistent card under "Cross-platform" for everyday merging. Diff3 3-way merge with a supplied trusted base, or two-way per-hunk manual choice without one — never blind concatenation. While any conflict is unresolved the API returns `mergedText: ""`. Commit checks preview SHA-256 hashes (409 stale rejection), rejects conflict markers and empty output, verifies byte-identical backups before writing, uses strict atomic rename writes with rollback on failure, never overwrites foreign platform lane files, respects the `prompt/AGENTS.md` scope switch (403 when disabled), and never auto-pushes.
- **macOS init push / first pull / manual post-exit fixes (issues raised in PR #31, implemented independently)**: PR #31 itself is not merged (its `git init && git add -A` lacks a stray-file guard and can push personal files, and its bare `--force-with-lease` fails with `stale info`). Its real findings are fixed and hardened: safe initialization runs before `capture`, recursive stray-file allowlist on non-git dirs, non-empty cloud refusal before any commit (judged by branch tree file count, including empty-tree branches via explicit lease), first pull bootstraps empty directories via `bootstrapRepo`, host probe fetches real branch refs instead of `HEAD` with proper cache invalidation, `.ps1` runner skeleton ships in repos while `同步-*.sh/.cmd` are git-excluded locally, `-Manual` lets explicit "Push/Pull now (on exit)" bypass `autoPush`/`autoPull` second gates (auto watchers keep them) on both `post-exit.mjs` and `post-exit.ps1`, live push uses `StringDecoder` + `'close'` + single finish and no longer runs a duplicate `git push`, and POSIX `apply`/`restore` write `config-sync-pending-paths.json` / `config-sync-absolute-paths.json` and read saved custom roots.

## Upgrading across DSH versions

There is one shared `profile/host-contract.json` (legacy `profile/<platform>/host-contract.json` is read only
for migration). It records which host version and platform produced a boot snapshot; it is not an install-time
upper bound for the plugin. On pull, the plugin first checks whether the snapshot came from another OS, then
compares versions:

- **Same platform, matching versions**: apply the shared boot snapshot — machine entries of `cordis.patch.yml` come from the shared root and model entries are taken wholesale from the shared `profile/models.yml` (if that file is missing, the local model entries are kept); the global prompt comes from the shared `prompt/AGENTS.md`. Portable content such as skills, prompts and presets keeps syncing.
- **Same platform, different versions**: keep this machine's bundle list, cordis patches, model configuration,
  `pnpm-lock.yaml` / dependencies and `cordis.yml`; the repo's boot files are staged under
  `~/.dsh/profile-from-cloud/raw/` for review. In this case the shared `profile/models.yml` still updates the model list on both engines while the rest of the local boot profile (bundles, patches, dependencies, lock) is kept. Portable content such as skills, prompts and presets keeps syncing.
- **Cross-platform (foreign snapshot, Node engine)**: no longer staged only — it is ported to this machine and merged/applied: `package.json` is merged local-first and gains the other side's extra dependencies (new dependencies are installed with the client's bundled `pnpm install`; a failed install rolls `package.json` back and reports an error), while local `link:` / `file:` dependencies that cannot be resolved here are dropped and reported; `cordis.patch.yml` entries are translated/filtered one by one (entries whose paths cannot be resolved here or whose plugin is not installed keep this machine's version or are skipped, and are reported in `skippedByScope`); the shared `profile/models.yml` is applied wholesale; `AGENTS.md` uses **coexisting platform sections**: shared `prompt/AGENTS.md` holds `common` / `darwin` (macOS) / `win32` (Windows) blocks side by side with a header instructing the Agent to detect its own OS and follow only its platform's block (plus common). Capture updates only the local OS block (never overwriting the other OS block in the repo), and apply expands tokens and merges blocks into the local file (keeping local non-empty blocks the repo lacks, backed up first), so Windows and macOS rules coexist without overwriting each other; original boot files are archived under `profile-from-cloud/raw/`.
- **Legacy repo with no usable contract**: on the same platform, this machine's boot profile is kept and the repo boot files are only staged for comparison; if the snapshot is recognised as foreign, the cross-platform porting merge above applies (Node side). Portable content still syncs, and historical sessions remain protected by the session-log guard.

**Legacy platform lanes are read-only compatible and migrated away**: old `profile/<platform>/`, `prompt/<platform>/AGENTS.md` and `settings/<platform>/<laned>` entries are still readable; when a legacy lane and the shared root coexist, the newest mtime wins (ties go to the shared root, and the boot snapshot and its contract are always read from the same source). After capture writes the shared root, it removes the old lanes and queues the old cloud paths for deletion on the next push (it never deletes before writing). The shared snapshot is the only copy going forward — there are no platform lanes.

The policy does not pretend that dropping a few experimental bundles makes a boot profile cross-version safe:
host-bound services, old patches and lockfiles can still mismatch. It deliberately under-copies boot files on
same-platform version drift; foreign snapshots go through the porting merge above. The plugin uses capability detection and public APIs, but **cannot guarantee every future
breaking DSH change will work without a plugin update**.

### Verified against DSH 0.3.0-rc.5 (2026-12-23)

This machine now runs DSH **0.3.0-rc.5** (Electron 44.11.5), the latest release on GitHub and npm (`next` tag; published 2026-12-23). Release notes cover only pwsh `description` optionality and foreground-timeout-to-background status display. Comparing rc.4 to rc.5 across 14 host packages: 13 have zero runtime `lib/` changes, and the two that changed (`dsh-tool-pwsh`, `dsh-client-ui-tool`) are not referenced by this plugin. Verified live on rc.5: `Runtime.getVersion()` returns `0.3.0-rc.5`; the client's `config-sync` sidebar entry is active; all 13 `/config-sync/*` routes return 401 without credentials (plain `unauthorized`) and 404 for bogus paths; upstream `loadProfileDirectory` loads all 22 profile bundles with `skippedBundles: []`; top-level `engines.dsh: ">=0.2.2-rc.5"` satisfies rc.5 via `evaluatePluginCompatibility` (no `compatibility.json` exemption needed). Session logs remain V4 (`session.v4.jsonl.zstd`, guard `ok:true, gaps:0` on live logs); `session_projcache` and `storages/workspace.json` layouts are unchanged; `settings.yaml` is retired (settings live in `cordis.patch.yml`, backed up by the `profile` group). Self-test fixtures now use `0.3.0-rc.5`; lower bound stays `>=0.2.2-rc.5`.

### Verified against DSH 0.3.0-rc.4 (2026-12-20)

The latest npm release, `@deepseek-ai/dsh@0.3.0-rc.4` (2026-12-17), was checked: its release notes list only a Bash-tool `description` parameter compatibility improvement, and the rc.3→rc.4 comparison contains four commits (Bash compatibility and release sync). The host packages this plugin relies on (`dsh-app-boot`, `dsh-plugin-manager`, `dsh-host-webserver`, `dsh-web-app`, `dsh-base`, `dsh-official-bundles`, `dsh-session-persistence-sqlite`, `dsh-cordis-host-runner`, `dsh-client-ui-plugin-manager`) differ between rc.3 and rc.4 only in `package.json` version fields; their `lib` code is unchanged, and the upgrade guide has no new rc.3→rc.4 entry. No plugin interface change is therefore needed: the self-test fixtures now use rc.4 and the issue #30 scoped dependency / bundle regressions still pass. This machine has since been updated to DSH 0.3.0-rc.4 (Electron 44.11.5, Desktop profile) and verified live: the `config-sync` entry registered by `dsh-profile-config-sync` in the client's `sidebar.panellist` is active; unauthenticated requests to `/config-sync/status` and `/config-sync/scope` return 401 (a nonexistent `/config-sync/nonexistent-xyz` returns 404), showing the routes are registered with authentication enforced; the installed 0.9.1 `missingDeps` / `unresolvedBundles` checks against the real rc.4 host report 11 dependencies and 22 bundles with `missing=[]` and `unresolved=[]`, so the issue #30 fix still holds on rc.4. The lower bound remains `>=0.2.2-rc.5`.

### Verified against DSH 0.3.0-rc.3 (2026-12-16)

The current working copy is checked against DSH **0.3.0-rc.3** on this machine (Electron 44.11.5, Desktop
profile): the host contracts used by the plugin — WebServer route `auth:'required'` / owner Peer,
`connection.admit`, `workspaceRegistry` — are unchanged, all 13 routes are registered and the plugin is active.
The five upgrade guides shipped with the installed DSH between rc.1 and rc.3 (`cua-bundle-retired`, `chat-tools`,
`computer-use-skill`, `cua-default-enabled`, `cua-native-cleanup`) do not touch this plugin's interfaces; DSH
itself migrates the retired `@deepseek-ai/dsh-cua-bundle` into the built-in `ui-cua` configuration, and the
version-drift protection keeps older snapshots from overwriting the migrated boot profile. Session logs are still
V4 (V0–V4 unchanged); projection-cache / SQLite / workspace paths and the settings-source list are unchanged too.

Two details tied to the latest host were fixed as well:

- **Built-in bundle check**: in the packaged host `app.asar` is mounted as a directory, so the check now reads the
  package list from the mounted `app.asar/dsh/node_modules` first (plain Node falls back to parsing the asar
  header). Truly missing bundled packages are now detected in the real host as well.
- **issue #30**: scoped packages (`@scope/name`) are joined by their npm package name directly instead of
  turning `/` into `\`; macOS / Linux no longer misreport installed scoped packages as "dependencies missing /
  bundle unresolved" because of that conversion.

The declared lower bound remains `engines.dsh: ">=0.2.2-rc.5"`; this machine was exercised on 0.3.0-rc.3, while
the `0.2.2-rc.5` legacy admission path is covered by a self-test fixture that simulates the old host handler
(`req`/`res` only) admitting through `connection.admit`.

---

## Quickstart

Push once on machine A, pull once on machine B.

```
Machine A ──────────────────────► remote (Gitee / GitHub / self-hosted) ──────► Machine B
1 install the plugin                                                          1 install the client (same version preferred), launch once
2 panel: local repo + cloud URL                                               2 install the plugin, same local repo + cloud URL
3 click "init push"                                                           3 click "pull" (same-platform matching versions apply boot config; same-platform version drift keeps the local boot profile; cross-platform is ported/merged)
```

| Prerequisite | Requirement | Otherwise |
|---|---|---|
| Client version | **same version preferred** (shared `profile/host-contract.json` records the producer) | on same-platform version drift, pull keeps this machine's boot profile (the shared models still update on both engines) and continues syncing portable content; cross-platform pulls are ported and merged (Node engine side) |
| Target `.dsh` | the client has been launched at least once | `[X] target profile does not exist`, pull exits |
| Built-in runtime | `<AppRoot>\node.exe` or the client binary | sessions' `cwd` cannot be rewritten — **the session list will be empty** |
| git | installed on both sides | `git.exe not found` |

CLI equivalent (the panel buttons do exactly this):

```powershell
pwsh -File runtime\sync.ps1 push -RepoRoot <repo> -DshHome <~\.dsh> -AppRoot <client root> -SkipInstall -Force
pwsh -File runtime\sync.ps1 pull -RepoRoot <repo> -DshHome <~\.dsh> -AppRoot <client root> -SkipInstall -Force
```

`-SkipInstall` skips `pnpm install` (required offline); `-Force` bypasses the “DSH is running” guard (quit the client instead).

Details, raw first-push/first-pull output and the five classic pitfalls: [docs/REFERENCE.md](docs/REFERENCE.md#fromscratch).

## Where the entries hang

| Entry | Slot | Notes |
|---|---|---|
| Sidebar row | `sidebar.panellist` (`id: config-sync`) | Title “Config Backup & Sync” |
| Full page | `main` (`key: config-sync`) | Both registers must happen in a nested `inject` |
| Settings summary | `settings.general.item` | One four-state chip + expandable detail |

## What the panel shows

- **Title row**: local badge (consistent / pending push / pending pull / problem) and cloud badge (re-checked automatically every two minutes).
- **Metric strip**: local/contract, bundle, dependencies, backup snapshots, last sync (with `(+N)` for later writes); a to-do list appears only when something needs attention.
- **Sections**: overview → local paths (hidden by default) → conflicts (only when real) → sync targets → automation & updates → after-exit actions → restore → sync scope → feedback.
- **Every card is read-only until you press Edit**; a never-configured card is forced into edit mode.
- **“Pending push” is not just `git status`**: the host compares mtimes across all 12 captured groups, so a new session that has not been captured yet still counts (capped at 20,000 files / 1.5 s).

## Local repo / cloud repo

- **Repo test**: `apply.ps1` plus `profile\package.json` present (plus `sync.ps1` to push/pull).
- **Resolution order**: settings file → `repoPath` → `DSH_CONFIG_REPO` → common locations. An empty directory in the settings is still a valid answer.
- **Four states**: `ok`, `empty` (await first pull), `missing`, `unusable`.
- **Empty local + cloud has content → pull only**; **both empty → init push only**.
- Cloud emptiness is probed with `ls-remote` + a shallow bare fetch (15 s timeout); unreachable means “pull only”.
- Settings live in `~\.dsh\dsh-config-sync.json` (machine-local, never committed); the SSH key path is stored, but may be left empty for `.ssh\config`.

## WebDAV: when a third-party server refuses the connection

WebDAV reuses the same repository layout and only swaps the transport (no git, no remote repository). Fill in the URL, account, password and remote folder in the panel's "Cloud repo & transport" card.

| Item | Notes |
|---|---|
| **User-Agent** | Optional client name (e.g. `Mozilla/5.0`, `davfs2/1.6.1`). Some third-party DAV servers (Synology / Jianguoyun / self-hosted) allow or block by UA — on 403, put the client name they expect. **Blank = no User-Agent header is sent at all** |
| Allowed UA characters | A single line of visible ASCII: no newlines, no CJK, no tabs, at most 200 characters. An invalid value is rejected with an explicit error instead of being silently stored as empty |
| URL | The server root (e.g. `https://dav.example.com/dav`); the subfolder goes into "Remote dir" |
| Authentication | Basic (account + password). The password stays in the machine-local `dsh-config-sync.json`; the panel only shows "set / not set" and never echoes it |
| Transport safety | Plain `http` is refused by default (credentials in clear text); set `DSH_SYNC_ALLOW_INSECURE=1` to allow it |

**When it fails, the reason is now specific** (since 0.6.48 the status code decides the message instead of one vague "cannot connect"):

| Symptom | Meaning |
|---|---|
| Auth failed (401) | Wrong username or password, or the service wants an app password / token |
| Forbidden (403) | The account has no access to that folder; it may also be blocked by User-Agent → set the client name it expects |
| 404 | No such folder under that URL → check that the URL is the server root and the folder is in "Remote dir" |
| PROPFIND not allowed (405 / 501) | This may not be a standard WebDAV endpoint, or it needs a path prefix |
| Unreachable / timeout | Check the URL, network and certificate (self-signed certs must be trusted by the system) |

"Test" also reports **the User-Agent actually sent**, so you can tell a client filter from another cause.

## Feedback (with screenshots and screen recordings)

The last panel section, "Feedback": write a title and details → **submitting creates a GitHub Issue** (label `feedback`); every machine sees the same list, and "Resolve" closes it.

**Attachments (since 0.6.48)**: screenshots and recordings are the most telling evidence in "the UI looks wrong" or "the sync failed" reports, and until now they could only be described in words. Files can now be attached directly:

| Item | Notes |
|---|---|
| Accepted types | Images (png / jpg / jpeg / gif / webp / bmp / svg), videos (mp4 / mov / webm), text (log / txt / md / json) |
| Count and size | Up to 4 files, 20 MB each |
| Where they live | Uploaded as **release assets of the feedback repo itself** (GitHub's asset interface exists only for releases, not issues) and referenced from the issue body — no third-party image host, readable from any machine, and independent of your local file still existing. The attachments hang on a **draft release** (tag `feedback-assets`), so they never show up on the Releases page |
| Body reference | Images use Markdown image syntax (shown inline); videos and logs use a plain link (click to download / play) |
| A token is required | Uploading assets needs a GitHub token. Without one the panel opens the prefilled browser page and **tells you explicitly that the attachments were not uploaded** — ask you to drag them in; they are never dropped silently |
| No network | Uploaded attachment URLs are kept in the local queue, so "Flush" references them instead of uploading twice |

Rejected attachments (wrong type, too large, unreadable) are reported one by one — the panel never pretends everything went along.

## Sync scope

All **12 groups are checked by default**; each group and each item can be unchecked, and unchecking stops both capture and restore.

| Group | Cloud dir | Items |
|---|---|---|
| profile | `profile/` | package.json / lock / cordis.patch.yml / cordis.yml / pnpm-workspace.yaml; models are stored separately in `profile/models.yml` (mandatory, cannot be unchecked) |
| prompt | `prompt/` | `AGENTS.md` (one shared copy); `prompt-inject.md` (legacy, only when present) |
| skills | `skills/` | one directory per skill |
| presets (legacy archive) | `presets/` | legacy `.agent-presets/` archive only (not read by DSH 0.3+); active `preset-*` rows sync via `profile` and preset bundles via `package.json` |
| market ledger | `storages-record/` | two ledger JSON files |
| plugin settings | `settings/` | 13 files |
| memory | `mnemon/` | the whole directory |
| local plugins | `local-plugins/` | one per linked plugin |
| plugin data | `plugin-data/` | one slot per plugin-owned directory |
| extra paths | `extra/` | absolute paths you add |
| workspaces | `workspace/` | every registered workspace |
| sessions | `conversations/` | logs, attachments and projcache (projcache is capture-only; restore skips it and the local host rebuilds it) |

One shared snapshot for all platforms: `profile/package.json`, `profile/cordis.patch.yml`, `profile/models.yml`, `profile/host-contract.json`, `prompt/AGENTS.md` and the path-bearing workspace `settings/` files are written only to the shared root — there are no `profile/<platform>/` lanes; OS differences are ported/merged at pull time (see [Upgrading across DSH versions](#upgrading-across-dsh-versions)). Legacy lanes are read-only compatible and cleaned up by capture.

Scope is stored in `~\.dsh\config-sync-scope.json` (machine-local, only the deltas). An optional switch also deletes the cloud copy when you uncheck something — off by default.

## Restore

- The restore card lists every snapshot in `~\.dsh\backups` with name, time, plugin count and whether it is restorable (no per-snapshot `stat` sweep — that used to take 7.7 s for 92 snapshots).
- **“Restore now”** is a flow: diff preview → confirm → the client quits normally → `post-exit.ps1` runs `restore.ps1` in a visible window → result written to `auto-sync-result.json` → the client relaunches. No manual `.cmd`, no typing `y`.
- **Point-in-time restore** moves newer files into `backups\manual-<ts>\rollback\` and records everything in `rollback-manifest.json`, so the rollback itself can be rolled back.
- Three backup kinds each get a button: config snapshots, plugin backups, session backups; unrecognised directories offer a manual path instead of a dead button.

## Sync conflicts

1. `sync.ps1 pull` fetches, checks fast-forward, then intersects changed paths with local modifications. On a hit it **backs up both sides**, writes `~\.dsh\sync-conflicts.json` and exits 6 — repository and config untouched, HEAD not reset.
2. The panel shows a conflict card: one row per file, expandable previews, “use local / use cloud” per row (plus both-all buttons), “restore local/cloud copy” from the backup, and “Merge…” on `AGENTS.md` rows.
3. Applying the choice deletes the working copy so git can fast-forward, then writes the local picks back as a normal local change. Choosing Merge (`choice='merge'`) writes the confirmed merged file (`合并-Merged/`) back after fast-forward; nothing is auto-pushed. Everyday merging outside a conflict list lives under the "Cross-platform" section's "Merge AGENTS.md" card (see Explicit AGENTS.md merge above).

## Auto sync (both switches off by default)

- **Auto pull on start**: 8 s after launch a read-only `git fetch` decides; if behind, a confirm dialog, then the whole client family exits and a visible window runs the pull and relaunches.
- **Auto push on exit**: queued when local commits, uncommitted changes, or newer local data exist; re-checked every two minutes and once more when you close the window.

Details (process detection, lock file, environment cleanup, exit codes): [docs/REFERENCE.md](docs/REFERENCE.md#api).

## Self-update

The panel card shows the local version and the version on **npm only — GitHub is never checked**. Status is one of: up to date / update available / downloaded (in `~\.dsh\update-staging\`) / installed pending restart / check failed.

- The version comes from npm's `dist-tags.latest`; the download URL and checksums come from that version's document (`dist.tarball` / `dist.integrity` / `dist.shasum`); release notes come from `release-notes.json` inside the package. The old GitHub manifest sources (`gh-proxy` / `ghfast` / raw / API) are retired.
- **The checksum comes from the same source as the artifact.** The npm tarball is not the same byte stream as the GitHub release asset — measured: `npm pack` is byte-identical to the registry tarball, but both differ from the `pnpm pack` asset. Verifying an npm download against the packaging-time sha256 can therefore never succeed; the registry's own `integrity` (sha512 SRI) / `shasum` (sha1) is used instead.
- The registry can be overridden (`updateRegistry` setting, or the `DSH_CONFIG_SYNC_NPM_REGISTRY` env var) — still npm-only, just a different registry.
- Download and install are separate steps, and installing quits the client, backs up the old directory, overwrites and relaunches once.

## Upstream & license

| Item | Value |
|---|---|
| Upstream | [QcWyGm/dsh-config-sync-plugin](https://github.com/QcWyGm/dsh-config-sync-plugin) (originally `dsh-config-sync`) |
| Upstream license | MIT, `Copyright (c) 2026 dsh-config-sync contributors` |
| This project | [huanyu-a/dsh-profile-config-sync](https://github.com/huanyu-a/dsh-profile-config-sync), MIT, `Copyright (c) 2026 dsh-profile-config-sync contributors` |
| What changed | Independent package/bundle names; a macOS/Linux Node engine and a WebDAV transport; pending/settings/plugin-data/extra-paths/local-plugin/memory groups in the health check and scope UI; three hard blocks for browser profiles and credential stores; conflict handling, restore snapshots, self-update and bilingual copy re-implemented |
| What was kept | The repository layout (`profile/`, `prompt/`, `skills/`, `sessions/`…), the after-exit execution model, and the historical pitfall notes from the upstream README |

Full license text: [LICENSE](LICENSE) — MIT requires keeping the original notice, so that file lists both copyright lines.

> The Chinese [README.md](README.md) is the reference (shorter, current). Dated per-version notes live in [docs/HISTORY.en.md](docs/HISTORY.en.md); the verification log is in [docs/CHANGELOG.en.md](docs/CHANGELOG.en.md) and [docs/CHANGELOG.md](docs/CHANGELOG.md).

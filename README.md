![preview](https://raw.githubusercontent.com/omdsh-dev/dsh-advisor/main/docs/preview.png)

# dsh-advisor

[English](README.md) | [中文](README.zh.md)

[![npm](https://img.shields.io/npm/dt/dsh-advisor)](https://www.npmjs.com/package/dsh-advisor)
[![license](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24-339933.svg)
![dsh](https://img.shields.io/badge/dsh-0.4.0--rc.1-4B32C3.svg)
![dsh tui](https://img.shields.io/badge/dsh%20tui-compatible-4B32C3.svg)
[![dshfind](https://dshfind.com/api/badge/omdsh-dev/dsh-advisor)](https://dshfind.com/plugins/omdsh-dev/dsh-advisor?ref=badge)

A standalone dsh (DeepSeek Harness) plugin bundle porting the omp "advisor" subsystem: a per-session independent reviewer model that observes the primary transcript, reviews each stepped turn with the official DSH auxiliary model by default (or an explicitly configured custom provider + model), and injects severity-ranked advice (nit / concern / blocker) back into the session. After each completed turn it can also predict your likely next prompt and show it as a one-click suggestion tip below the web composer (web GUI only). Neither surface pollutes or recursively reviews itself.

**Advisory only.** The advisor never approves or rejects the primary agent's actions, and never issues commands as if it were the primary agent. Every delivered message is self-described advisory content, and a misbehaving reviewer is bounded end to end (emission guard, immuneTurns cooldown, failure policy) so it can never stall or pollute the primary loop.

Works in both dsh front ends: the **web** profile (sidebar → Plugins → dsh-advisor → Advisor card) and the **dsh-tui** terminal profile (`/advisor` + `/advisor config`).

## Quick start

### Install

#### Web / Desktop (Plugins page)

In the dsh web client or the desktop app, open the sidebar **Plugins** page, use **Add plugin**, enter the package name `dsh-advisor`, press **Install**, then **Enable now**.

#### `dsh` CLI

```sh
dsh plugin --profile web add dsh-advisor      # web profile (Settings → Advisor card)
dsh plugin --profile dsh-tui add dsh-advisor  # dsh-tui terminal profile

dsh plugin --profile web update dsh-advisor@latest   # update — the same --profile flag picks the target
```

Same plugin, either front end — the only difference is the `--profile` flag. Pin a version with `@<version>` (e.g. `dsh-advisor@0.1.0`). A registry install fetches the published tarball, which ships the built artifacts (`lib/` + `cordis.patch.yml`) — nothing builds on the target machine, and runtime dependencies (`@deepseek-ai/cordis`, `@deepseek-ai/schemastery`, `@deepseek-ai/dsh-*` peers) resolve through the dsh installation's flat profile module fallback — no extra install step. Registry / git / tarball / local-directory variants (local-dir from a built checkout: `dsh plugin --profile web add .` or `dsh plugin --profile dsh-tui add .`), web Settings exposure, uninstall, and `--dump-config` verification → [docs/install.md](docs/install.md).

### Configuration

Edit the `config` of the `advisor` row in your profile's patch layer (`~/.dsh/profiles/<profile>/cordis.patch.yml`). All twelve fields are schema-volatile live fields (dsh ≥ 0.1.7-rc.1): the web card and the TUI `/settings` screen write this same entry config — persisted in the profile patch, committed without a remount. (A pre-0.1.7 `$DSH_HOME/settings.yaml` `advisor:` section no longer exists: dsh imports it into the active profile once and renames the file `.imported`.)

> **Breaking change (2026-09-26): the `enabled` config key was removed.** The plugin-row enable/disable toggle in the host UI is the master switch — a running row is enabled, and there is nothing left to configure for it. A stored profile still carrying an `enabled:` line keeps working: the line is **silently ignored** (accepted, never read, never re-persisted — 2026-09-27 ruling, no manual deletion needed); the key is deprecated and the write paths no longer persist it.

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml — the advisor row's config
- id: advisor
  config:
    modelMode: auxiliary         # optional; default auxiliary = official DSH auxiliary model; custom = explicit provider + model
    provider: deepseek-official  # custom mode only — REQUIRED (non-empty) when modelMode is custom
    model: deepseek-flash        # custom mode only — REQUIRED (non-empty) when modelMode is custom
    systemPrompt: ""             # optional; "" = built-in reviewer prompt
    immuneTurns: 3               # int ≥ 0, default 3 — cooldown after a delivered steer
    maxDeltaMessages: 60         # int ≥ 0, default 60 — delta window; 0 = unbounded
    proseFallback: false         # boolean, default false — deliver a frame-less prose reply as a nit note (opt-in)
    reasoningEffort: ""          # optional, custom mode only; absent/"" = automatic — the smallest thinking effort the selected model declares
    nextPrompt: true             # boolean, default true — predict the next prompt and show it as a tip below the web composer (web GUI only)
    nextPromptMaxChars: 120      # int 50..2000, default 120 — code-point cap on the stored suggestion (web GUI only)
    noteMaxChars: 768            # int 128..4096, default 768 — code-point cap on the delivered advice note
    defaultEnabled: true         # boolean, default true — new sessions start enabled; false = opt-in per session (enable with /advisor on)
```

`modelMode` selects the reviewer model source: **`auxiliary`** (default) follows the official DSH auxiliary model — the same shared auxiliary model and task preference (`auxiliary-model-advisor`) configured in **Settings → Models → Auxiliary model**; **`custom`** uses the explicit `provider` + `model`. A missing `modelMode` keeps backward compatibility: a stored `provider`/`model` pair (even a cleared or partial pair) is treated as `custom`; an empty config takes the new `auxiliary` default. In `custom` mode a missing or empty `provider`/`model` is a hard gate — no model call starts and the status reports disabled-with-reason. In `auxiliary` mode the official service resolves the route on every call (automatic candidates, then the session's primary model); failure of that resolution is reported and skips that review. The stored custom pair is kept when switching to `auxiliary` so a later switch back restores it. Unknown config keys are rejected.

There is **no model-side token budget** (2026-10-18 user ruling): on OpenAI-compatible APIs `max_tokens` caps reasoning + content together, so with thinking models the old `maxTokens` budget intermittently starved the final content (empty reply → `EMPTY_RESPONSE` → silent delta drops). The advisor call sends no `maxTokens` at all; output is bounded at extraction by the `noteMaxChars` cap (768 code points by default, configurable in 128..4096 — there is no unbounded setting) and latency by the 60 s call deadline. The next-prompt suggestion carries its own bound (`nextPromptMaxChars`, default 120, range 50..2000); both cuts land on a word boundary and append a `…` marker that counts toward the bound. A `maxTokens:` line still present in a stored profile is tolerated and silently dropped, like the removed `enabled` key.

If the advisor is enabled and its runtime looks healthy but it never speaks, check `/advisor status`: a non-zero `Dropped:` line names the class — `empty` replies mean the model returned a completed response with no content, `unparsed` replies mean prose without a JSON frame is being dropped (enable `proseFallback`, which delivers the cleaned prose as a low-severity note; JSON frames stay primary). Details → [docs/configuration.md](docs/configuration.md).

The same keys are read and edited from **three surfaces** (one store — the advisor entry config above; every surface shares the same hard gate, with the host-side gate as the final line of defense on every path; the web-only prediction key `nextPrompt` is deliberately absent from the `/advisor config` readback and the TUI section — the two text bounds are readable in `/advisor config` and editable on the web card):

1. **Plugin-row config** — the profile patch layer (`~/.dsh/profiles/<profile>/cordis.patch.yml`). This is where the config lives.
2. **dsh web Plugins page — the dsh-advisor bundle's own page** — the Advisor **card** (bundle key `dsh-advisor`), a flat settings form (the page's title/description come from the plugin's locale meta) whose **Model source** selector defaults to the **official auxiliary model** and reveals the provider / model selects (restricted to system-configured providers and their models) and the thinking-effort select only after choosing **Custom model**, plus the optional fields. Saving writes the advisor entry's config (landed through the config editor into the profile patch) and applies to running sessions immediately — no restart. The card requires a dsh web build whose shell declares the `plugins.bundle.config` card slot (dsh ≥ 0.1.7-rc.1) and loads packages that declare `dsh.client`; it reads and writes the config through the official `GatewayService` RPC channel (`/api/advisor/get` + `/api/advisor/set`), which is not gated by the settings exposure allowlist. It blocks saving while a required field is empty; the pair is required only in custom mode.
3. **`/advisor` command** — per-session and ephemeral: it flips a session override and pins a per-session reviewer model, never the persisted config (see [Verify](#verify)).

In a **dsh-tui** profile eight keys are editable in the TUI `/settings` screen: run `dsh --profile dsh-tui`, open `/settings`, and edit the **Advisor** section (`modelMode` / `provider` / `model` / `immuneTurns` / `maxDeltaMessages` / `proseFallback` / `defaultEnabled` / `reasoningEffort`, each with zh/en label + hint). `provider` / `model` / `reasoningEffort` apply in custom mode only; `modelMode` defaults to the official auxiliary model. Edits are staged and written on save through the revision-fenced `settings.mutate` into the same advisor entry config the web card writes, and re-apply live without a restart. `systemPrompt` is NOT a TUI field (the TUI text control is single-line; a multi-line prompt would be truncated) — edit it via the web card or the profile patch layer. The section requires dsh-tui ≥ v0.8.0 (shipped in the `dsh-tui-settings-sections` row of the v0.8.0+ bundle); older dsh-tui versions no-op it cleanly and the profile patch layer remains the edit path. `/advisor config` stays a read-only readback whose edit hint names the `/settings` screen when the seam is mounted. Save behavior differs from the web card: the TUI seam has no cross-field validation, so a custom-mode save may leave `provider`/`model` empty — the explicit model gate resolves that to disabled-with-reason at runtime (visible via `/advisor status` and `/advisor config`); the web card blocks such a save outright. Full reference → [docs/configuration.md](docs/configuration.md).

![Advisor card on the dsh web Plugins page (the dsh-advisor bundle page)](docs/screenshots/advisor-settings-card.webp)

### Verify

```sh
dsh --profile web --dump-config   # shows a "# == dsh-advisor" layer with the advisor row
```

With the advisor installed and its plugin row enabled (the row switch on the Plugins page is the master switch), control it in-session with the `/advisor` command (available when a command registry is composed):

```
/advisor            toggle the advisor for this session
/advisor on         enable the advisor for this session
/advisor off        disable the advisor for this session
/advisor status     show state, model, the effective reasoning effort, runtime status, token usage, pending count, last activity, and drop counters when non-zero
/advisor model      show the effective reviewer model and its source (session override or global default)
/advisor model set <provider>/<model>[:<effort>]   pin a reviewer model (and optionally its reasoning effort) for this session only
/advisor model auxiliary   use the official auxiliary model for this session only
/advisor model reset    drop the session pin — model and reasoning effort — and re-inherit the global defaults
```

`/advisor on|off|toggle` are session-scoped and ephemeral: they flip a per-session override, never the persisted config. In custom mode, enabling a session whose effective config lacks `provider`/`model` starts no model call — `/advisor status` (and the `/advisor on` reply) shows the gate reason; in auxiliary mode the official auxiliary model resolves the route at call time. `/advisor on` is also the manual recovery path: a session advisor paused by a quota/rate-limit (`quota_exhausted` — no auto-resume timer) resumes in place, and a halted advisor (permanent model error, e.g. invalid credentials) is rebuilt fresh for the session.

`/advisor model set <provider>/<model>[:<effort>]` pins a custom reviewer model for the **invoking session only** — one token, where the first `/` separates the provider from the model and the last `:` after it separates the model from an optional reasoning effort (model ids may themselves contain `/`, but because the **last** `:` is always the effort separator a colon-bearing model id is only expressible with an explicit declared `:<effort>` suffix, e.g. `p/m:chat:high`; a bare trailing `:` is a usage error, not an inherit). `/advisor model auxiliary` makes that session use the official auxiliary model instead. The pin is an in-memory union — a custom `{provider, model, reasoningEffort?}` pair or `auxiliary` — that lives for the live session (cleared on dispose, owner teardown, cold resume, or restart; a forked/new session inherits the global defaults). **An omitted effort inherits the global `reasoningEffort`** and follows later edits to it; an explicit effort belongs to that session alone and ignores them. It rides above the persisted global defaults without rewriting them: a complete session pair is used even when the global config has no pair yet, a malformed global config still blocks every session, half-pairs are never merged, and setting/resetting never touches the enable switch. Validation resolves the custom pair through the LLM service before commit (60 s bound, cancellable, no auto-retry), and an explicit effort the resolved model does not declare is rejected (`Not set: …` names the declared ids) with the previous selection left untouched — an undeclared id is never sent. `/advisor model reset` clears the model **and** the effort; `/advisor model` shows a pinned effort on its own `Effort:` line; `/advisor status` reports the model mode, the resolved route, and the effort the live runtime actually sends — `configured`, `auto` (the smallest declared id), `fallback` (the configured id is not declared), `not sent` (the model declares no efforts), `auxiliary` (resolved by the official auxiliary model), or `pending` before the first review call. `/advisor config` remains the readback of the **global defaults**, not the session state.

In a **dsh-tui** profile, `/advisor config` additionally reads back the composed configuration — the global defaults, read-only, with edit hints naming the real write paths: the TUI `/settings` screen (Advisor section, dsh-tui ≥ v0.8.0) and the profile patch layer. The `/advisor` / `on|off|status|config|model` commands are listed in the TUI `/` menu with subcommand completion (command discovery requires the `dsh-tui-command-trees` row — the shipped dsh-tui bundle has it).

On the **web**, the same session model controls ride the session header's **Advisor action** (requires a dsh web build whose shell declares the `conversation.session.header.actions` slot — dsh ≥ 0.1.7-rc.1). The action is bound to the session it sits on: it shows the effective reviewer route (custom pair or official auxiliary model with its resolved route), its source (`session override` / `global default`), the live-session lifetime, and an `Effort:` line carrying the same information and source labels as `/advisor status` (byte-identical English strings; the Chinese UI renders its translated equivalents). A **Model source** select chooses **Follow global default**, **Official auxiliary model**, or **Custom model**; the provider/model selects and the effort select (`Inherit global` plus the selected model's declared ids) appear only for Custom model, where **Pin this model** pins the chosen provider + model and the selected effort (inheriting the global value when the select stays on `Inherit global`). Choosing Official auxiliary model offers **Use official auxiliary model** to set it for this session only, and **Use global default** drops the session override — model, mode, and effort. It writes ONLY through the plugin's session endpoints (`/api/advisor/getSession` + `/api/advisor/setSessionModel`) — the same controller, validation, and fencing as `/advisor model`, never the persisted config — and it never falls back to the global config write when the session surface is unavailable. The control refreshes when you open it (plus on reconnect/focus while open); there is no background polling. The global card on the Plugins page stays global-only.

![Session header Advisor action popover showing the effective reviewer pair, its source, and the pin controls](docs/screenshots/advisor-session-action.webp)

## Features

- **Independent reviewer per session**: a separate model call observes the primary transcript and reviews each stepped primary turn; advisor messages are excluded from later deltas, so the advisor does not read its own advice back. The exclusion recognizes the advisor's current producer kind (`advisor`) AND both historical shapes a still-openable log can carry: the prehistoric direct `{ kind: 'advisor' }` note and the 0.1.6-era note as the V3→V4 in-memory migration rewrote it (`kind: 'plugin:advisor'`) — no generation of persisted notes is orphaned by the identity migration.
- **Severity-ranked advice with inject/steer semantics**: at most one note per review — **nit** (a minor style, clarity, or quality suggestion; delivered via non-waking `agent.inject`, consumed at the next pre-step boundary), **concern** (a material risk or clearly better direction to weigh before continuing; delivered via waking `agent.steer`, subject to the `immuneTurns` cooldown), **blocker** (continuing clearly wastes work — contradicts an explicit user instruction, going in circles, fundamentally unsound; delivered via `agent.steer`). Delivered messages carry the `[advisor:{severity}]` prefix and are self-described advisory content:

  ```
  [advisor:concern] extract the helper into a module and unit-test it
  ```

- **Explicit model gate (custom mode)**: in `custom` mode a missing `provider` + `model` never starts a model call — status reports disabled-with-reason. The gate applies to the *effective* route after session resolution: a complete per-session override pair satisfies it for that session; a malformed global config cannot be bypassed. In the default `auxiliary` mode, the official auxiliary-model service resolves the route on each call (automatic candidates, then the session's primary model), and a resolution failure skips that review with a recorded reason. Unknown config keys are rejected — the removed `enabled` key is the one legacy exception (silently ignored; the plugin-row toggle is the switch).
- **Zero-tool minimal start**: the reviewer is an independent model call only — no advisor tools, nothing it can do to the session besides advisory messages.
- **No-stall failure policy**: a failing or quota-limited advisor only drops its own bounded backlog — it can never park or pollute the primary loop.
- **Session-scoped controls**: `/advisor on|off|status|config|model` work per session; the toggles and the per-session model pin are ephemeral overrides, never persisted config — `/advisor config` always reports the global defaults. On the web, the session header's **Advisor action** drives the same per-session pin through dedicated session endpoints (see [Verify](#verify)).
- **Next-prompt suggestion (web only)**: after each completed turn the advisor makes one best-effort prediction of the user's likely next prompt and shows it as a suggestion tip below the web composer — click the tip (or press → with an empty input box) to accept it. Web GUI only (no TUI equivalent); predictions are best-effort and silent on failure. Config: `nextPrompt` (boolean, default on); the off switch is the checkbox on the Advisor config card (web Plugins page).

![Next-prompt suggestion tip below the web composer, with the accept hint](docs/screenshots/advisor-next-prompt-tip.webp)

![Advisor note injected into the session stream](docs/screenshots/advisor-injected-note.webp)

## Mount-only (no dsh modification)

The plugin installs as a **pure mount**: bundle insert + client card (the web Plugins page) + its own gateway channel (`/api/advisor/get|set` for the global config plus `/api/advisor/getSession|setSessionModel` for the per-session model surface, claimed by the host's typertGateway — the same mechanism the dsh `goals` service uses, not gated by the settings exposure allowlist) + the `/advisor` commands — no dsh patches, no postinstall step, and dsh upgrades never require re-patching.

## Limitations & roadmap

The MVP deliberately drops full omp parity. Accepted gaps (tracked in the harness iteration roadmap):

- **Single advisor per session** — no parallel advisor roster or WATCHDOG-style file discovery (next iteration).
- **No advisor tools** — the reviewer is an independent model call only; it cannot verify claims itself (next-next iteration).
- **No in-session advisor panel** — advice surfaces only as tagged injected messages; the web Advisor card is a config surface, not a session view (next-next iteration).
- **No resumable advisor transcript** — no replayable advisor history (next-next iteration); completed-call token totals are live in `/advisor status`, and delivered-note metadata is journaled under `$DSH_HOME/state/advisor/journal/` without note text.
- **No secret obfuscation of delta content** — secrets present in the transcript can reach the advisor model; mitigate by configuring a trusted reviewer model.
- **No quarantine of unsafe advisor output** — a misbehaving note can carry directive text; the JSON frame + validation + advisory-only framing are the only mitigation, and the note is delivered as-is (roadmap).
- **No `syncBacklog` catch-up wait** — a far-behind advisor does not wait for the primary loop; its backlog is bounded and dropped, so notes may arrive after the next primary turn started (roadmap: context-maintenance batch).
- **Bounded advisor context** — long-session full replays are truncated (`maxDeltaMessages`), so the advisor may lose early context after compaction (roadmap: next-next iteration).
- **Text-only review context** — the reviewer receives the transcript as text: image blocks render as identity placeholders (short attachment digest, dimensions) and file blocks as name/size placeholders, so attachment bytes never reach the reviewer. Content the primary agent reads into the transcript is still reviewed. This is the deliberate lightweight choice; passing images through is not supported.

**Sessions written by earlier versions — pre-V3 logs are not repaired here.** Advisor notes in them carry the former custom `source.kind` (`kind: 'advisor'`), which the dsh V2→V3 session-format edge refuses, so those **pre-V3** logs cannot be migrated (the raw file is intact, only unopenable). Logs already at V3 still open — they are affected only by the self-review caveat above. Repairing the pre-V3 logs is upstream work: a unified pass over this defect class is being developed in [`omdsh-dev/dsh-llm-fallbacks`](https://github.com/omdsh-dev/dsh-llm-fallbacks) and is **not yet available**. Logs written from this version onward are unaffected.

## Documentation

| Doc | Content |
|---|---|
| [docs/install.md](docs/install.md) | Web/Desktop UI install / profile install (web + dsh-tui) / registry / git / tarball / local-directory variants / web Settings exposure / uninstall / `--dump-config` verification |
| [docs/configuration.md](docs/configuration.md) | full advisor config reference: keys & defaults, explicit model gate (S4), config surfaces (web card / TUI `/settings` / patch layer), example YAML, live re-apply behavior |
| [docs/consumer-api.md](docs/consumer-api.md) | developer consumption contract: package-root library API, `dsh-advisor/client` entry, `/advisor` command surface, export inventory, lifecycle |
| [docs/verification.md](docs/verification.md) | verification records: test matrix (16 files / 319 cases), typecheck/build, CI contract, real-environment steps |
| [docs/release.md](docs/release.md) | release process: PR-driven Release prep + Release workflows, OIDC trusted publishing, version strategy, rollback |

## License

Released under the **MIT** License — see [LICENSE](LICENSE). The LICENSE file is authoritative for copyright and license terms.

# Changelog

## 0.3.1

Duplicate plugin entries are folded into a single instance and config reads/writes now merge options consistently.

### Config patch

- `patchPluginOptions` now folds **all** matching plugin entries into one `{ package, options }` entry instead of updating only the first. Stale duplicates kept running with their old options (multiple instances → repeated detection → cascading interrupt/rescue → truncated output).
- Options merged across duplicate entries and the incoming patch now go through `mergeOptions` — nested objects (`thresholds`, `detectors`, `intent`) merge by layer; the previous shallow `Object.assign` dropped nested keys.
- Extra top-level fields from duplicate entries are preserved (later entries override on key collisions); non-matching entries keep their original order.
- `readPluginOptions` now merges all matching entries' options, matching the write path.

### Tests

- New regressions: multi-entry collapse + option merge, nested merge across duplicate entries, preserved extra fields, merged `readPluginOptions`, and a single truncated long output not misdetected as a loop; the `varied()` test helper now produces exactly the requested length — 117 tests green.

## 0.3.0

OpenCode ≥ 2.6 compatibility — the desktop settings page is back, and the rescue chain is verified end-to-end against the reworked session engine.

### Desktop GUI

- Settings page rebuilt as a Psychoscript plugin (`plugin.toml`) — the Electron-era GUI was refused by OpenCode 2.6 hosts with a migration warning, leaving no way to edit options outside `opencode.json`. **Settings → Loop Recover** works again, with every option: mode, language, rescue caps, temperature bump, per-detector switches, thresholds.
- Writes go through a server-plugin RPC channel (the Psychoscript sandbox has no filesystem access) — same semantics as before: comment-preserving JSONC patch, atomic write, config watcher reloads the plugin automatically.

### Compatibility fixes (verified live on 2.6.7, not statically)

- RPC definition now carries `events: {}` — core calls `Object.entries(definition.events)` during registration and threw `TypeError` without it, silently disabling the whole write-back channel.
- `jsonc-parser` loads lazily — as a static import it made the entire plugin (including repetition detection) fail to load from local paths without `node_modules`. Core protection now has zero runtime dependencies again.
- Refuses to write options when the plugin entry lives in another config layer (project config, managed preferences, `OPENCODE_CONFIG`) — the old fallback appended a fresh npm entry that produced a duplicate plugin ID, and the newer copy always lost.

### Rescue semantics — verified, no repair needed

- Audited whether interrupted partial output still lands in durable history on the reworked engine: it does. The runner flushes in-flight fragments as `text.ended` even on cancellation, and aborted messages re-enter the next step's model context in full — so unpruned repetition would keep poisoning every subsequent step. The prune → hint → resume chain remains necessary and effective.

### Packaging

- `@opencode/plugin` devrange raised to `^2.6.6`; vite/solid-js/effect dropped (122 packages leave the install tree). Server entry still loads on older hosts — the RPC registration is guarded and degrades gracefully.
- npm tarball ships `gui/` (compiled `init.js` + manifest) — no build step needed at install time.

### Tests

- Suite rewritten for the new shape: bundle hygiene (no `Symbol()`, no `node:`), sandbox evaluation with render-path execution, RPC round-trip with input validation, config-patch regression — 112 tests green.


## 0.2.4

Detector core synced with dsh-loop-recover 0.3.7 — five-layer detection hardening, reasoning-stream false-positive relief.

### Detector

- `detectPoolRepeat` now splits on ASCII `.` — English repetition was invisible because sentences were never segmented.
- `detectNgram` samples every position by default (`ngramStep` 16 → 1) — the old alignment sampling missed most mid-size verbatim repeats at non-16-aligned distances.
- `detectCharRun` scans the whole tail window instead of only the very end — a spam run followed by normal tail text now hits.
- `detectRepetition` minimum-scan floor decoupled from `minPeriod × periodRepeats` (constant 32) — raising `minPeriod` no longer silently disables the pool/charrun layers on short text.
- `StreamLoopDetector` keeps only a bounded tail internally; `cutStart` is translated back to full-text coordinates, so memory stays flat on long blocks.

### Rescue / stream

- Reasoning blocks use relaxed thresholds (`poolMinRepeats ≥ 8`, `ngramRepeats ≥ 4`) — methodical enumeration with a repeated verdict sentence no longer triggers false positives; text blocks keep defaults. User-configured wider thresholds are respected.
- `RescueState` gains a cumulative `total` counter and `decideRescue` accepts `maxTotalRescues` — infrastructure for a total rescue cap (the plugin's per-session `maxRescues` already acts as one).

### Intent

- History entries expire after `maxAgeMs` (default 30 min) — stale topics from a previous task no longer cause false intent-loop verdicts.

### Tests / docs

- detector / intent / stream-core suites synced with the dsh repo, plus a rescue-level reasoning-relaxation case — 111 tests green.

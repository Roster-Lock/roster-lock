# Shared Lua runner: keep both hosts in step

The runner here is run by the native (Rust) plugin **and** the TypeScript
plugin. Editing it for one means updating the other in the same change:

- **Edited a part in `runner/`:** run `pnpm run sync-runner` in
  `plugins/untrusted/script/lua` to regenerate `src/runner-lua/`, then run
  that package's tests too, not just the Rust ones.
- **Added, removed, renamed or reordered a part:** change the list in both
  `RUNNER_PARTS` (`plugins/untrusted/script/lua/scripts/sync-runner.mjs`) and
  `RUNNER_LUA` (`native/rust/plugins/src/untrusted/script/lua/mod.rs`).
- **Changed the host contract** (the `__rl_*` globals or the result shape in
  `runner/prelude.lua`'s header): implement it in both
  `native/rust/plugins/src/untrusted/script/lua/mod.rs` and
  `plugins/untrusted/script/lua/src/run-script.ts`.
- **Changed what scripts can observe:** bump `runtimeVersion` in
  `plugins/untrusted/script/lua/src/index.ts` and the version in
  `runner/prelude.lua`'s first line (see README.md). Keep each part's line numbers stable unless you
  mean to change results - some error messages include them.

# Game Launchers Run With Full Permissions

Game launchers are given broad freedom. They spawn their own child processes, create directories (e.g. temp folders for logs and results), open network connections and keep long-lived state. Nothing restricts what a launcher plugin can do.

## Why
- plugin-runtime `require()`s game launchers directly into match-agent's own process (`core/plugin-runtime/src/plugin-management/module.ts`), so a launcher has everything Node can do.
- Launchers really do need most of it:
  - **Network + long-lived state** - `connectDirectIp` keeps a WebRTC tunnel (werift) alive until the game exits.
  - **Filesystem** - `getBinary` downloads and extracts releases; ikemen-go creates a temp run dir and reads Ikemen's `-log` result file.
  - **Child processes** - spawning and supervising the game itself.

## Considered: runtime-owned spawning (2026-12-24)
Tried having `startGame` return `{ command, cliArgs, cwd, customArgs }` and letting plugin-runtime spawn the game (checking that the command is inside `binaryLocation`), with a `handleEnd(args, customArgs, exit)` hook for the result. Reverted:
- It doesn't restrict anything while launchers run in-process: a plugin can still call `child_process` itself, so the `binaryLocation` check only catches bugs, not malicious plugins.
- Plugins still need network, filesystem and live state between start and end, which then has to be passed through `customArgs`.
- It doesn't fit games that hand off to another launcher (exit before play ends), or that need stdin or live stdout parsing.

## What would actually fix it
Run launchers outside match-agent's process with real restrictions, e.g. a separate Node process under the permission model (`--allow-child-process`, `--allow-fs-write=<dirs>`). Spawning by the runtime only makes launchers safer once that's in place. Note Node's permission model doesn't restrict network access, which coordinators need anyway.

## Impact
Installing a game launcher means trusting it like any program on the machine. This matters most for shared machines (see docs/v2/test-environments.md's Internet Cafe / Arcade targets) and for unofficial plugins.

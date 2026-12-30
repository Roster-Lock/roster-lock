# @roster-lock/game-launcher-ikemen-go

A `game-launcher` plugin that launches [Ikemen GO](https://github.com/ikemen-engine/Ikemen-GO)
straight into a match via its Quick-VS command line (`-p1`..`-p8`, `-tmode1`/`-tmode2`,
`-s`, `-ip`, `-setport`), skipping Ikemen's own menus/select screen entirely. Selection
UI, matchmaking, and downloading are all owned by roster-lock; this plugin's only job is
turning a finished selection into a running Ikemen process.

## Piece type convention

`RosterLockEngineConfig.pieceDefinitions` keys are arbitrary strings chosen by whoever
writes the engine config - this plugin can't discover them on its own. It expects an
Ikemen engine config to name its piece types exactly `character`, `stage` and `motif`
(see `src/pieceTypes.ts`). An engine config that uses different names won't work with
this plugin without changing one or the other.

### Motif

`motif` is a screenpack folder with `system.def` at its root. Its selection strategy is
`mandatory`, so nobody picks one: every player downloads whatever the roster lists. A
roster lists **zero** motifs, and players keep whatever motif their Ikemen install is set
to, or **one**, which is passed as `-r <folder>/system.def`. More than one is rejected,
since a match only runs one motif: the piece definition sets `count: [0, 1]`, so the lock
validator refuses such a roster, and the plugin checks again before launching. Ikemen resolves everything `system.def` references
(`fight.def` lifebars, fonts, sounds) relative to that folder.

## The `defName` path variable

Both piece types must also declare a `defName` path variable, and every roster piece
must supply a value for it - `{ "defName": "kfm" }` means that piece's folder contains
`kfm.def`. This is required, not optional; `startGame` throws with a message naming the
offending piece if it's missing.

It can't be inferred. match-agent names each downloaded piece folder with a ULID (see
`SQLFolderDB`'s `ensurePieceExists`), so the folder never carries the character's name,
and "just glob for the one `.def`" doesn't work either - a character's `intro`,
`ending`, `arcadepath` and `ratiopath` storyboards are themselves `.def` files sitting
in the same folder, named from inside the character's own def. Ikemen's kfm ships three.

Ikemen is handed the `.def` file itself, never the folder. Its char loader
(`Select.AddChar`) only infers `<name>/<name>.def` from a bare name containing no `/`;
a path with a slash that doesn't already end in `.def` just gets `.def` appended, which
for a folder path names a *sibling* of that folder. `FileExist` rejects directories
outright regardless. Absolute paths outside the Ikemen install are fine - `SearchFile`
tries `filepath.IsAbs(file)` before prefixing anything with `chars/`, so piece folders
need no symlink into the Ikemen tree.

## `binaryLocation` is a folder, not a binary

See `docs/v2/binary-location.md` for the full design. `binaryLocation` is a folder
holding the actual binaries - how that folder is laid out inside is this plugin's own
business, not a roster-lock-wide convention. Ikemen GO's official releases already sit
flat at the root of their own install folder, next to `data/`, `external/`, `save/` etc,
so that's exactly what's expected directly inside `binaryLocation` - no extra nesting,
no renaming:
- `<binaryLocation>/Ikemen_GO.exe` (`win32`)
- `<binaryLocation>/Ikemen_GO_Linux` (`linux`)
- `<binaryLocation>/Ikemen_GO_MacOS` (`darwin`)

`src/binaryLocation.ts`'s `resolveIkemenBinary` is the one place this convention is
encoded, mapping `target.platform` to the name above - `target.arch` isn't used in
resolution at all, since Ikemen's release filenames don't vary by architecture. Every
function that needs a concrete binary (`getLocalVersion`, `startGame`,
`validateBinaryLocation`) takes a required
`target: { platform, arch }` and resolves through it rather than treating `binaryLocation`
as a literal executable path. `getSupportedVersion` is the one exception - see its own
section below.

`supportedPlatforms` declares the four platform/arch pairs Ikemen GO officially ships for
(`win32`/`linux`/`darwin`-x64, `darwin`-arm64, all 64-bit only - the Go toolchain it's
built with doesn't produce 32-bit builds), independent of whether a given `binaryLocation`
folder actually has a binary for all of them yet.

`validateBinaryLocation` checks whether `binaryLocation` actually has a usable binary for
a given `target` - existence, and on POSIX, the executable bit - returning a message a
settings UI can show directly instead of a raw spawn/ENOENT failure from `startGame`.

## Working directory

`startGame` spawns Ikemen with `cwd` set to `dirname` of the *resolved* binary path (see
above) - since the binary sits at `binaryLocation`'s own root, this is just
`binaryLocation` itself. Ikemen resolves `data/`, `external/` and `save/` against the
working directory, and only chdirs to its own location on Android and inside macOS app
bundles - so launching it from wherever match-agent happens to be running dies
immediately on `external/script/main.lua: no such file or directory`. This means
`binaryLocation` has to be a complete Ikemen install on its own, not just the binary
copied out of one.

## Connection modes

`supportedConnectionModes` has one entry: the direct-IP coordinator
(`"direct-ip"`, from `@roster-lock/direct-ip-coordinator`). A match's
`connectionConfig` names the coordinator (`type`, `url` - chosen by the
matchmaker) plus this machine's own settings for it (`userArgs`, set by the
player in match-agent's settings form):

- `hostPort` - the TCP port Ikemen listens on when this machine hosts (the one to
  forward in a router).
- `hostPreference` - `"Likes Hosting"`, `"Willing to Host"` or `"Do not Host"`.

`startGame` connects through the coordinator itself (`connectDirectIp`): it decides
who hosts and what everyone else dials - `127.0.0.1` on one computer, a LAN address
on one network, the host's public address when the coordinator can reach it, or this
machine's end of a peer-to-peer WebRTC tunnel when nobody can be reached. The host
then runs with `-ip ""` (an *empty* value, not an omitted flag; see below), listening
on its port; everyone else with `-ip <hostIp>` on the port they were given. A tunnel
stays open until the game exits.

### `-ip` must be present on both sides - "omit" and "blank" are not the same

Ikemen's own `-h` output is explicit: `-ip <hostip> Connect to <hostip> for netplay;
leave blank for host`. An earlier version of this plugin took "leave blank" to mean
"omit the flag" and never passed `-ip` for the host at all - that's wrong. Without
`-ip` present on the command line, Ikemen doesn't engage netplay at all: it starts an
immediate local Quick VS match with local input controlling every side, no listening,
no handshake. That's indistinguishable from a working netplay host until you notice a
"client" process sitting idle with nothing to connect to. `buildArgs.ts` passes
`-ip ""` (the flag, with an empty value) for the host and `-ip <address>` for the
client - both sides always pass the flag.

## Version checking

Ikemen GO has no `-version` flag. `processCommandLine` (`src/main.go`) has no case for
one, its `-h` help text lists every option it does accept, and an unrecognised flag isn't
rejected - it lands in `sys.cmdFlags` and the engine boots anyway, so probing for a
version flag would start a match. The engine's `Version` is a link-time variable
(`var Version = "development"`, overridden with `-X main.Version=...` by
`build/build.sh`) that only a *running* engine surfaces, via the panic handler and the
Lua `version()` binding.

Both functions answer without starting anything: `getLocalVersion` reads the executable,
`getSupportedVersion` asks GitHub what the current release is.

### `getLocalVersion` reads the binary

Ikemen is a Go program, and every Go binary since 1.18 carries the build-info blob that
`go version -m` prints. The parts worth having are plain tab-separated text, so a byte
scan gets at them with no ELF/PE/Mach-O parse and no Go toolchain - the same code works
on `Ikemen_GO_Linux`, `Ikemen_GO.exe` and `Ikemen_GO_MacOS`.

**`id` is the commit** (`vcs.revision`), and it's what "is everyone in this room on the
same build" has to compare. It's the only field that can do that job, because a room
mixes platforms: hashing the file would report a mismatch between a Windows player and a
Linux player running the same release, while the recorded commit doesn't vary by platform
- the v0.98.2 zip's `Ikemen_GO.exe` and `Ikemen_GO_Linux` both report `38c7957`.

**`title` is what the build calls itself**, and it's what the "you're behind" notice
compares and displays. Two sources, because neither covers every build:

| source | v0.98.2 | v0.99.0 | v1.0.0-rc.2 | nightly |
|---|---|---|---|---|
| `-ldflags` recorded in build info | ✗ | ✓ | ✗ | ✓ |
| NUL-padded `-X` literal in the data section | ✗ | ✗ | ✓ | ✗ |

The literal scan is a heuristic - it keys off the linker giving each `-X` string its own
padded slot, not off a documented layout - so it only reports a title when it finds
exactly one candidate. `main.BuildTime` sits in the neighbouring slot and is
version-shaped (`build.sh` defaults it to `date +%Y.%m.%d`), so dates are filtered out.
When nothing is found the title falls back to `unknown build (<short commit>)`, which
still displays and still compares.

### `getSupportedVersion` is one API call

`GET /repos/ikemen-engine/Ikemen-GO/releases/latest` gives both halves with no download.
For v1.0.0-rc.2 its `tag_name` is byte-identical to the literal baked into the released
binary, and its `target_commitish` is the same commit that binary records. Ikemen marks
its release candidates `prerelease: false`, so `/latest` resolves to rc.2 rather than
skipping back to v0.99.0.

`GameLauncherPlugin.getSupportedVersion` takes no `target` - the answer doesn't vary by
platform (see `docs/v2/binary-location.md`) - but picking a channel still needs *some*
local binary to sniff, so `fetchSupportedVersion` reads whatever's bundled for the
*current host* internally. If nothing's bundled for it, the read fails and is swallowed
the same way "no binary configured at all" already was - falls back to the stable
channel. The nightly release re-points constantly and calls itself `nightly` forever, so
a nightly user compared against the stable channel would be permanently "behind"
something they didn't ask for. **For a nightly the behind-check has to compare `id`, not
`title`** - every nightly is titled `nightly`.

Responses are cached for five minutes. Unauthenticated GitHub allows 60 requests an hour
per IP and nothing stops a settings screen from asking on every render.

### What this can't do

- **Deriving a commit from a tag is not reliable**, so don't use `id` as the
  behind-the-latest signal on the stable channel. A tag's commit isn't guaranteed to be
  the commit the release *binary* was built from: the official v0.98.2 zip records
  `38c7957` while the v0.98.2 tag points at `69b3936`. `target_commitish` is used when
  it's a commit and the tag is only resolved as a fallback (older releases store a branch
  name there - v0.99.0's is `master`).
- **Pre-Go-1.18 builds can't be identified at all** and `getLocalVersion` throws for
  them. The v0.98.2 zip's `Ikemen_GO_MacOS` was built with Go 1.15, before build settings
  and commit stamping existed - its Linux and Windows siblings in the same zip were built
  with Go 1.18rc1 and are fine. Nothing that old can host a roster-lock match anyway.
- **A dirty build is indistinguishable from the release it was built on.** `vcs.modified`
  is true even for the official v1.0.0-rc.2 release, so it can't be read as "somebody
  built this themselves", and two people building the same commit with different local
  edits report the same `id`.
- **Matching engines doesn't guarantee a desync-free match** - Ikemen's rollback netcode
  also needs identical character and stage content. That part is the lock's job, not
  this check's.

## Shared vs. local config

Match settings (`teamMode`, `roundTime`, `rounds`) live in the **roster lock**'s top-level
`gameConfig`, set by the roster author. The lock's `engine.gameConfigSchema` describes them: it's
this plugin's `src/gameConfigSchema.ts`, so an editor can render the form, prefilled from the
schema's `default`s (`teamMode: "single"`, `roundTime: -1`, `rounds: 3`). With the config
editor CLI that's `engine set-game-config-schema --json <schema>` (which also fills in
`gameConfig` from the schema's defaults), then `game-config set --set rounds=1`.
`gameConfig` exists exactly when `engine.gameConfigSchema` does and has to match it - the lock
validator (core/shared) refuses a lock otherwise, so the config editor, match-agent and anything
else that loads the lock all check it.
The lock's `gameConfig` is authoritative: every match on that lock uses it, exactly as written.
All three settings are required, so a `gameConfig` missing one is refused. Only a lock with
neither (no `engine.gameConfigSchema`, so no `gameConfig`) runs on this plugin's defaults.
`IKEMEN_ENGINE_CONFIG` (from `./engine-config`) is the whole engine section a lock carries:
name, version, `pieceDefinitions`, `gameConfigSchema` and `suggestedSelections` (see below).
Keep it as-is: a matchmaker compares a lock's engine section against all of it before creating a
room (titled-room hashes both sides), so change any of it and the lock no longer matches this
plugin. The plugin itself carries no hash - that comparison is the matchmaker's job. The
`./engine-config` export is Node-free, so a Worker can import it.
On top of that, this plugin checks `gameConfig` against its own schema, not just the lock's
`engine.gameConfigSchema`, so the check doesn't depend on the lock's copy at all.

So the room has nothing left to decide. `GameLauncherPlugin.gameConfigSchema` is an empty
object schema, `StartGameArgs["gameConfig"]` is never read, and `validateGameConfig`
reports a problem if a room sends any keys. `localConfigSchema` is empty
`{}` - the only per-machine value this plugin needs today is `binaryLocation`, which
`GameLauncherPlugin` already handles as its own first-class concept (passed directly to
`startGame`/`getLocalVersion`/`getSupportedVersion`), not something bundled into a
generic local-config blob. The hosting port and hosting preference
are per-machine too, but they're the direct-IP coordinator's settings
(`supportedConnectionModes["direct-ip"].userArgs`), not this plugin's.

## Team mode is set by the lock, checked against the selection config

This plugin supports three of Ikemen's four team modes: `single` (1 character), `tag`
(up to 4), and `turns` (up to 4). **`simul` is rejected outright**, not just unimplemented
- it needs more than one human player per side, and this plugin only ever drives exactly
2 sides, one player each (`buildArgs.ts`'s 2-side requirement). A `gameConfig.teamMode`
of `"simul"` fails with an explicit error naming the reason, rather than being silently
downgraded or guessed around - see `selectionValidation.ts`'s `assertSupportedTeamMode`.

The mode is `gameConfig.teamMode`, which every lock has to set, and it has to fit how many
characters the selection config hands out. `single` requires *exactly* 1 character;
`tag`/`turns` accept anywhere from 1 up to the 4-character cap - a selection config that
could hand out more characters than the mode allows (e.g. `single` paired with a selection
config that lets someone pick 3) is rejected, via `validateSelectionCount`. That's the only
link between the two: nothing ties a selection config to a mode by name.

`teamMode` applies to both sides (Ikemen's `-tmode1`/`-tmode2` don't have to
match, but this plugin doesn't yet expose per-side config).

## Suggested selections

`IKEMEN_ENGINE_CONFIG.suggestedSelections` (`src/engineConfig/suggestedSelections.ts`) is
the set of ready-made selection configs a roster author can start from, instead of working
out the config's shape by hand:

| piece type | title | config |
|---|---|---|
| `character` | `Single` | exactly 1 pick - for `teamMode: "single"` |
| `character` | `Team of 2` / `3` / `4` | exactly that many picks - for `tag` or `turns` |
| `stage` | `Vote` | 1 unique pick, merged by `democracy-random.js` (most-picked wins, ties random) |

Applying one (the config editor GUI's piece selection page, or
`selection apply-suggestion <pieceType> <title>` in the CLI) copies its config into the
lock and merges its scripts into `selection.scriptDictionary`. After that it's an ordinary
config: this plugin validates the lock's selection by the rules above, never by whether it
matches a suggestion - a lock's copy of the suggestions is only as trustworthy as whoever
wrote the lock.

See `examples/mugen/roster-locks/build-draft.sh` for a worked example that builds a selection
config for each supported mode.

### Where this is checked

`selectionValidation.ts` exports `validateGameConfig(roomGameConfig, rosterConfig)` - a pure,
Node-free async function (also wired up as this plugin's `GameLauncherPlugin.validateGameConfig`
hook, and published under this package's `./selection-validation` subpath export) that
reports every problem with a proposed config *before* a room exists: a non-empty room
gameConfig, JSON-Schema errors in the lock's `gameConfig` against
`gameConfigSchema`, more than one motif, plus the teamMode/selection-count checks above. It's
called from three places - the room-creation client and, for matchmakers that opt in
(see titled-room's `pluginValidators.ts`), the matchmaker server itself, both via this
same function, and `buildArgs.ts`'s dynamic per-match check at match-start (the only place
actual final picks exist, so the last line of defense even if the earlier two are skipped
or bypassed).

Characters are dealt into `-p<n>` slots **interleaved by side**, not consecutively:
Ikemen derives a slot's side from its parity (`main.f_playerSide` - odd is side 1, even
is side 2), so side 1 gets 1/3/5/7 and side 2 gets 2/4/6/8. Numbering them consecutively
looks correct for a 1v1 and hands every side's second pick to the opponent in a
tag/turns match. Four per side is the cap (Ikemen's `MaxSimul`, and all `-p1..-p8` has
room for).

The schema takes the readable names, but `-tmode1`/`-tmode2` are emitted as the numbers
Ikemen's `TeamMode` enum uses (`single`=0, `simul`=1, `turns`=2, `tag`=3 - `buildArgs.ts`
keeps this full 4-value mapping even though `simul` is rejected before it's ever used,
purely to document Ikemen's real numeric enum). Ikemen reads those flags through Lua's
`tonumber()`, so a name arrives as `nil` - which doesn't error where you'd notice, it
quietly drops the side to single before failing later in `setTeamMode`. Keep the mapping
in `buildArgs.ts` in sync with `TM_*` in Ikemen's `src/system.go` if that enum ever gains
a mode.

## Self-downloading via `getBinary`

`getBinary` (`src/getBinary.ts`) downloads+extracts the official release zip for whatever
`target` it's called with, so a player never has to find/download/extract an Ikemen
install themselves. It doesn't take a `binaryLocation` - unlike every other function here,
it *acquires* one rather than operating on an already-configured one: match-agent hands it
a `dataDir` it alone owns (`<pluginDir>/data/<this package>/binaries`, not something a user
sees or configures) and persists whatever path comes back as the new active
`binaryLocation`. Each call lands in its own subfolder named for the release tag
(`<dataDir>/<tag>/`), so a later call for a different release never overwrites an earlier
one - multiple versions can sit side by side.

The release lookup always targets the stable channel (`version.ts`'s
`fetchLatestStableRelease`), not whichever channel a previous `binaryLocation` happened to
be on - once more than one version can coexist, "the channel I'm currently on" stops being
well-defined. `findReleaseAsset` matches `assets[]` by filename suffix
(`Ikemen_GO-<tag>-<linux|windows|macos>.zip` - no per-arch assets, same reasoning as
`EXECUTABLE_NAMES` in `binaryLocation.ts`). Extraction goes through
`@roster-lock/dl-archive-zip`'s `extractFiles` as a plain dependency, not match-agent's
dynamic plugin-discovery (`getBinary`'s signature never receives a `PluginManager`) - which
also means a future sibling asset (a specific motif bundle, say) is just another archive
fetched into the same returned folder, not a reason to add a second hook.

## Piece previews

`getPreview` reads a real sprite out of a downloaded piece's own `.sff` and hands it back
as a PNG data URI - `src/preview.ts`, with the SFF v2 reader under `src/sff/`. The `.def`
is the source of truth for which `.sff` to open (a character's `[Files]`/`sprite`, a
stage's `[BGdef]`/`spr`) - the file isn't reliably named after the piece.

Characters are tried at `9000,1` (the large select-screen portrait), then `9000,0` (the
small one some characters use instead), then `0,0` - the idle stance, which every
character has, so a character shipping no 9000 portrait still gets a real preview rather
than none. Stages have no preview convention at all; `0,0` there is a best-effort guess at
the background layer.

Unsupported sprite formats, missing sprites and missing files all resolve to "no preview"
rather than an error - match-agent then falls back to the roster author's own
`humanInfo.image`, and to `useDefaultPreview`'s bundled placeholder for a piece that isn't
downloaded yet.

### Checking previews really are per-piece

Set `ROSTERLOCK_IKEMEN_CHARACTER_PREVIEW` on the match-agent process to change what a
character preview is made of:

| value | preview |
| --- | --- |
| unset / `portrait` | the candidates above (the default) |
| `stance` | the `.air` standing animation (action 0), as a looping GIF |
| `action:<n>` | that `.air` action, as a looping GIF |
| `<group>,<number> …` | those sprites, still, in order (space/semicolon separated) |

```sh
ROSTERLOCK_IKEMEN_CHARACTER_PREVIEW="stance" pnpm --filter @roster-lock/match-agent dev
```

Characters in one roster usually share a near-identical head-and-shoulders portrait (the
six kfm variants in `examples/mugen/pieces` are indistinguishable at `9000,1`), so a
selection screen full of working previews looks much like one full of a placeholder. A
moving stance is unmistakably alive, unmistakably per-piece, and unmistakably read out of
that piece's own files.

The override deliberately does *not* fall back to the portrait when what it names is
missing - a silent fall-through would defeat the check. Stages are unaffected. Leave it
unset for normal use: the portrait is what belongs on a select screen.

#### How the animation is built

`.air` is the source of truth for frame order and timing (`src/sff/air.ts`); MUGEN's
action 0 is the standing animation by convention. Each frame's sprite is decoded out of
the `.sff` and composited onto one canvas sized to the union of every frame, aligned on
each sprite's own axis - kfm's stance frames run 47px to 51px wide, so laying them out on
anything but the axis makes the character jitter. Ticks are 1/60s and GIF delays 1/100s,
hence the 100/60 conversion in `src/sff/animation.ts`.

GIF rather than APNG or a list of frames in `PiecePreview`, because it costs nothing
anywhere else: `PiecePreview` stays `{ kind: "image", dataUri }` and browsers animate a
GIF inside a plain `<img>`, so the selection screen plays one with no change at all. It
also suits the input - MUGEN sprites are already palette-indexed, so quantizing back down
to a GIF color table is usually lossless (`src/sff/gif.ts`).

A frame whose sprite is missing or uses an unsupported format is dropped rather than
failing the animation; only an action where *nothing* decodes gives no preview. Frame
count is capped (`MAX_ANIMATION_FRAMES`) to bound the data URI, which the selection screen
holds once per card - kfm's stance is ~15KB, but a high-resolution character like kfm720
reaches ~97KB.

#!/usr/bin/env bash
# Rebuilds mugen.rosterlock.draft.json from ./pieces using the config-editor CLI.
#
# Everything here is derived from what's actually in ./pieces - piece names and
# authors come from each .def's [Info] section, and the version hashes are
# computed by the CLI's own folder scan, so re-running this after touching a
# piece produces a new logic/media hash the same way the real editor would.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO="$(cd "$HERE/../../.." && pwd)"
PIECES_DIR="$HERE/../pieces"
UTILS_DIR="$HERE/../utils"
CLI="/usr/local/bin/node $REPO/core/config-editor-cli/dist/index.js"
DRAFT="$HERE/mugen.rosterlock.draft.json"

# Portrait/preview thumbnails embedded into humanInfo.image, extracted from each
# piece's own .sff (character group 9000 = select-screen portrait, stage group
# 9000 = stage preview - both standard MUGEN conventions). Regenerated into a
# scratch dir every run rather than committed, same "derived from ./pieces"
# philosophy as everything else this script builds.
IMG_DIR="$(mktemp -d)"
trap 'rm -rf "$IMG_DIR"' EXIT

# Placeholder host - these pieces are served by the example's dockerized
# download-provider on port 7442, which is the public URL the relay clients
# and sync-dl flow use.
BASE_URL="http://localhost:7442/pieces"

rm -f "$DRAFT"
$CLI draft init "$DRAFT" --title "MUGEN / Ikemen GO" --author "roster-lock"
$CLI engine set-info --draft "$DRAFT" --name ikemen-go --engine-version 1.0.0

# --- character -------------------------------------------------------------
# `defName` is what the ikemen-go game-launcher plugin reads to build the -p<n>
# argument. It's a separate variable from the character's other asset names on
# purpose: in kfm_zss the def is kfm_zss.def while every asset it references is
# kfm.* (kfm.sff, kfm.snd, kfm.air), so one name can't cover both.
$CLI engine add-piece-type character --draft "$DRAFT" \
  --strategy personal --path-variables defName

# count 1 is the guarantee the plugin relies on: exactly one file is *the*
# character def. The intro/ending storyboards below are also .def files sitting
# in the same folder, which is why globbing *.def wouldn't be good enough.
$CLI engine add-asset character definition --draft "$DRAFT" \
  --classification logic --count 1 --glob '<defName>.def'
$CLI engine add-asset character storyboards --draft "$DRAFT" \
  --classification logic --count 0:'*' --glob 'intro.def' --glob 'ending.def'
$CLI engine add-asset character states --draft "$DRAFT" \
  --classification logic --count 1:'*' \
  --glob '**/*.cns' --glob '**/*.cmd' --glob '**/*.air' \
  --glob '**/*.const' --glob '**/*.zss'
$CLI engine add-asset character movelist --draft "$DRAFT" \
  --classification logic --count 0:'*' --glob 'movelist.dat'
$CLI engine add-asset character sprites --draft "$DRAFT" \
  --classification media --count 1:'*' --glob '**/*.sff'
$CLI engine add-asset character sounds --draft "$DRAFT" \
  --classification media --count 0:'*' --glob '**/*.snd'
$CLI engine add-asset character palettes --draft "$DRAFT" \
  --classification media --count 0:'*' \
  --glob '**/*.act' --glob '**/*.png' --glob '**/*.bmp'
$CLI engine add-asset character docs --draft "$DRAFT" \
  --classification doc --count 0:'*' --glob '**/*.txt'

# --- stage -----------------------------------------------------------------
$CLI engine add-piece-type stage --draft "$DRAFT" \
  --strategy shared --path-variables defName

$CLI engine add-asset stage definition --draft "$DRAFT" \
  --classification logic --count 1 --glob '<defName>.def'
$CLI engine add-asset stage sprites --draft "$DRAFT" \
  --classification media --count 1:'*' --glob '**/*.sff'
# Optional source art (e.g. PNGs spliced into the .sff via
# utils/append-sff-sprites.js) kept alongside the piece for future edits -
# same idea as the character "palettes" asset below.
$CLI engine add-asset stage art --draft "$DRAFT" \
  --classification media --count 0:'*' --glob '**/*.png'
$CLI engine add-asset stage docs --draft "$DRAFT" \
  --classification doc --count 0:'*' --glob '**/*.txt'

# --- motif -----------------------------------------------------------------
# Ikemen's screenpack: system.def plus the lifebars/fonts/sounds it references.
# "mandatory" - nobody picks it; every player downloads whatever's in the roster.
# This example lists one (pieces/motifs/mugen1). --count 0:1: Ikemen runs at
# most one motif per match, passed as -r <folder>/system.def, so the lock
# itself refuses a roster with more.
$CLI engine add-piece-type motif --draft "$DRAFT" --strategy mandatory --count 0:1

# First, so the root system.def lands here rather than in "screens" below (a
# file goes to the first asset whose glob matches).
$CLI engine add-asset motif definition --draft "$DRAFT" \
  --classification logic --count 1 --glob 'system.def'
$CLI engine add-asset motif screens --draft "$DRAFT" \
  --classification logic --count 0:'*' --glob '**/*.def'
$CLI engine add-asset motif scripts --draft "$DRAFT" \
  --classification logic --count 0:'*' --glob '**/*.air' --glob '**/*.lua' --glob '**/*.zss'
$CLI engine add-asset motif sprites --draft "$DRAFT" \
  --classification media --count 1:'*' --glob '**/*.sff'
$CLI engine add-asset motif sounds --draft "$DRAFT" \
  --classification media --count 0:'*' \
  --glob '**/*.snd' --glob '**/*.wav' --glob '**/*.mp3' --glob '**/*.ogg' --glob '**/*.flac'
$CLI engine add-asset motif fonts --draft "$DRAFT" \
  --classification media --count 0:'*' --glob '**/*.fnt' --glob '**/*.ttf' --glob '**/*.otf'
$CLI engine add-asset motif images --draft "$DRAFT" \
  --classification media --count 0:'*' --glob '**/*.png' --glob '**/*.act' --glob '**/*.bmp'
$CLI engine add-asset motif docs --draft "$DRAFT" \
  --classification doc --count 0:'*' --glob '**/*.txt' --glob '**/*.md'

# --- game config -----------------------------------------------------------
# Every match on these locks uses the lock's gameConfig - a room can't change
# it. game-config-schema.json is the ikemen-go plugin's schema (its
# test/engineConfig.test.ts checks it hasn't drifted); setting it fills in
# gameConfig from the schema's defaults. Each published lock below then sets
# teamMode to its own mode.
$CLI engine set-game-config-schema --draft "$DRAFT" --json "$HERE/game-config-schema.json"

# --- portraits ---------------------------------------------------------------
extract_portrait(){
  local sffPath="$1" spriteKey="$2" outName="$3"
  /usr/local/bin/node "$UTILS_DIR/extract-sff-sprite.js" "$sffPath" "$spriteKey" "$IMG_DIR/$outName.png"
}

# kfm's own kfm.sff stores its 9000,1 portrait as RLE8, which extract-sff-sprite.js
# doesn't decode (see its header comment) - kfm_zaxis's copy of kfm.sff has the
# pixel-identical portrait stored as PNG8 instead, so borrow that one for both.
extract_portrait "$PIECES_DIR/chars/kfm_zaxis/kfm.sff" 9000,1 kfm
extract_portrait "$PIECES_DIR/chars/kfm720/kfm720.sff" 9000,1 kfm720
extract_portrait "$PIECES_DIR/chars/kfm_zaxis/kfm.sff" 9000,1 kfm_zaxis
extract_portrait "$PIECES_DIR/chars/kfm_zss/kfm.sff" 9000,1 kfm_zss
extract_portrait "$PIECES_DIR/chars/kfm_thunder/kfm_thunder.sff" 9000,1 kfm_thunder
extract_portrait "$PIECES_DIR/chars/kfm_shadow/kfm_shadow.sff" 9000,1 kfm_shadow

# All three stage variants share stage0's original sprites untouched (only group
# 500 overlay sprites differ - see the readme), so stage0 itself uses its real
# 9000,1 preview sprite as-is, but the storm/rainbow variants would get that exact
# same preview if extracted the same way - not representative of what makes them
# different. Instead, composite their own group-500 overlay art onto the base
# preview so each variant's thumbnail actually looks distinct.
extract_portrait "$PIECES_DIR/stages/stage0/stage0.sff" 9000,1 stage0

extract_portrait "$PIECES_DIR/stages/stage0_storm/stage0_storm.sff" 500,0 storm_rain
extract_portrait "$PIECES_DIR/stages/stage0_storm/stage0_storm.sff" 500,1 storm_flash
/usr/local/bin/node "$UTILS_DIR/compose-stage-preview.js" storm \
  --base "$IMG_DIR/stage0.png" --rain "$IMG_DIR/storm_rain.png" --flash "$IMG_DIR/storm_flash.png" \
  --out "$IMG_DIR/stage0_storm.png"

# stage0_rainbow's overlay sprites were appended from these same loose PNGs
# (see readme.txt), so use them directly rather than re-extracting from the sff.
/usr/local/bin/node "$UTILS_DIR/compose-stage-preview.js" rainbow \
  --base "$IMG_DIR/stage0.png" --arc "$PIECES_DIR/stages/stage0_rainbow/rainbow-arc.png" \
  --sparkle "$PIECES_DIR/stages/stage0_rainbow/rainbow-sparkle.png" --out "$IMG_DIR/stage0_rainbow.png"

# The motif's title logo (system.sff 0,0).
extract_portrait "$PIECES_DIR/motifs/mugen1/system.sff" 0,0 mugen1

# --- rosters ---------------------------------------------------------------
# kfm and kfm_zss both self-report as "Kung Fu Man" by Elecbyte, which would
# collide on the generated @author/name id - hence the explicit names here.
add_piece(){
  local type="$1" folder="$2" defName="$3" name="$4" author="$5" imageName="$6"
  local imageJson=""
  if [ -n "$imageName" ]; then
    imageJson=",\"image\":\"data:image/png;base64,$(base64 -w0 "$IMG_DIR/$imageName.png")\""
  fi
  # A motif has no path variables - its definition is always system.def.
  local pathVarArgs=()
  if [ -n "$defName" ]; then pathVarArgs=(--path-variables "defName=$defName"); fi
  printf '{"humanInfo":{"name":"%s","author":"%s","url":"%s"%s}}' \
    "$name" "$author" "https://example.local/mugen/$type" "$imageJson" \
    | $CLI roster add-piece "$type" "$PIECES_DIR/$folder" --draft "$DRAFT" \
        "${pathVarArgs[@]}" \
        --download-source "$BASE_URL/$folder.tar" \
        --json -
}

add_piece character chars/kfm        kfm        "Kung Fu Man"          "Elecbyte" kfm
add_piece character chars/kfm720     kfm720     "Kung Fu Man 720"      "Elecbyte" kfm720
add_piece character chars/kfm_zaxis  kfm_zaxis  "Kung Fu Man Z Axis"   "Elecbyte" kfm_zaxis
add_piece character chars/kfm_zss    kfm_zss    "Kung Fu Man ZSS"      "Elecbyte" kfm_zss
add_piece character chars/kfm_thunder kfm_thunder "Kung Fu Man (Thunder)" "Elecbyte" kfm_thunder
add_piece character chars/kfm_shadow   kfm_shadow   "Kung Fu Man (Shadow)"   "Elecbyte" kfm_shadow

add_piece stage stages/stage0         stage0         "Training Room"          "Elecbyte" stage0
add_piece stage stages/stage0_storm   stage0_storm   "Training Room (Storm)"   "Elecbyte" stage0_storm
add_piece stage stages/stage0_rainbow stage0_rainbow "Training Room (Rainbow)" "Elecbyte" stage0_rainbow

# One motif, so every match runs on it (-r <folder>/system.def). It labels its
# title menu and round call "MOTIF TEST" so it's obvious it loaded - see
# pieces/motifs/mugen1/readme.txt.
add_piece motif motifs/mugen1 "" "MUGEN 1.0 (Motif Test)" "Elecbyte" mugen1

# --- suggested selections --------------------------------------------------
# The engine's ready-made selection configs - the same ones the ikemen-go
# plugin ships as IKEMEN_ENGINE_CONFIG.suggestedSelections (its
# test/engineConfig.test.ts checks they haven't drifted). A roster author picks
# one per piece type with "selection apply-suggestion" (or in the GUI) instead
# of writing the config by hand.
#
# Characters: one per count Ikemen accepts - exactly 1 fits "single", 2-4 fit
# "tag"/"turns" (Ikemen's MaxSimul is 4).
set_character_suggestion(){
  local title="$1" count="$2" description="$3"
  printf '{"validation":{"count":%s,"unique":false,"banList":[],"customValidation":[]}}' "$count" \
    | $CLI engine set-suggested-selection character "$title" --draft "$DRAFT" \
        --description "$description" --json - > /dev/null
}
set_character_suggestion "Single" 1 "One character each. For teamMode single."
for count in 2 3 4; do
  set_character_suggestion "Team of $count" "$count" "A team of $count characters each. For teamMode tag or turns."
done

# Stages are "shared", so every player picks one and they're reconciled to a
# single stage by a merge algorithm, which the suggestion brings with it.
printf '{"validation":{"count":1,"unique":true,"banList":[],"customValidation":[]},"mergeAlgorithm":{"src":"democracy-random.js"}}' \
  | $CLI engine set-suggested-selection stage "Vote" --draft "$DRAFT" \
      --description "Everyone picks a stage; the most-picked one wins, ties broken at random." \
      --script "$HERE/selection-scripts/democracy-random.js" --json - > /dev/null

# --- selection -------------------------------------------------------------
# Same stage selection for every mode.
$CLI selection apply-suggestion stage "Vote" --draft "$DRAFT"

# One lock per Ikemen team mode, differing only in how many characters a
# player picks (and gameConfig.teamMode), since a lock carries exactly one
# selection config. The ikemen-go plugin only checks that the count fits the
# mode. No "simul": ikemen-go doesn't support it (it needs more than one
# player per side), so there's no lock for it.
MODES="single:Single tag:Team_of_3 turns:Team_of_4"

set_team_mode(){
  $CLI game-config set --draft "$DRAFT" --set "teamMode=$1" > /dev/null
}

$CLI selection apply-suggestion character "Single" --draft "$DRAFT" > /dev/null
$CLI validate --draft "$DRAFT"
echo "Wrote $DRAFT"

for entry in $MODES; do
  mode="${entry%%:*}"; title="${entry##*:}"; title="${title//_/ }"
  $CLI selection apply-suggestion character "$title" --draft "$DRAFT" > /dev/null
  set_team_mode "$mode"
  $CLI draft publish "$HERE/mugen-$mode.roster-lock.json" --draft "$DRAFT" > /dev/null
  echo "Published mugen-$mode.roster-lock.json ($title)"
done

# Leave the draft on "single" so re-running is deterministic.
$CLI selection apply-suggestion character "Single" --draft "$DRAFT" > /dev/null
set_team_mode single

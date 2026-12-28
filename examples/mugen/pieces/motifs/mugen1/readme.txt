MUGEN 1.0 motif (screenpack), self-contained
============================================

Source: data/mugen1/ from Ikemen GO's Elecbyte screenpack
(github.com/ikemen-engine/Ikemen_GO-Elecbyte-Screenpack, commit 4d5fb2e6).
Licence: see LICENCE.txt (Elecbyte art: CC BY-NC 3.0). Open_Sans/ is from the
Ikemen GO v1.0.0-rc.2 release (SIL OFL, see Open_Sans/LICENSE.txt).

Upstream, data/mugen1/system.def only holds the system/fight .def and .sff
files. Everything else (sounds, select.def, fightfx, gofx, glyphs, fonts) is
found through Ikemen's fallback to the install's data/ and font/ folders. A
roster-lock motif is passed with -r <piece folder>/system.def, so it has to
stand alone. Changes from upstream:

- Copied in the files it borrowed from data/ (system.snd, select.def,
  fight.snd, fightfx.*, common.snd, gofx*, glyphs.sff), all of font/, and
  data/kfm/ (logo/intro/gameover/credits storyboards).
- system.def: "../kfm/logo.def" and "../kfm/intro.def" now point at "kfm/...".
- infofont.def, options.def, mssansserif-tt36.def: arial.ttf (looked up in the
  OS font folders; missing on Linux, which crashes Ikemen at startup) replaced
  with the bundled Open_Sans/OpenSans-Regular.ttf.
- Visible markers so it's obvious this motif loaded rather than the install's
  own default, which also has Ikemen branding:
    system.def  title menu: "MOTIF TEST ARCADE", "MOTIF TEST VS MODE"
    fight.def   round call: "Motif Test Round %i"
  (No ":" in the labels; the menu font has no glyph for it.)

Harmless warnings on load: glyphs.sff lacks sprites 136-144 (a few command
list button icons), and select.def lists characters that aren't installed.

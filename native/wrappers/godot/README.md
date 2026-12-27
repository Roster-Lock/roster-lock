# Roster Lock for Godot 4

A GDExtension (Rust, [gdext](https://github.com/godot-rust/gdext)) over the
`roster-lock` crate. Three classes:

- **`RosterLockPieces`** (RefCounted): a pieces folder. Several running copies
  of the game may share one.
- **`RosterLockRoom`** (Node): runs one room on a background thread and emits
  its events as signals on the main thread.
- **`RosterLockDownload`** (Node): downloads one piece outside a room, the
  same way - so a player can fetch a piece from the select screen.

```gdscript
var pieces := RosterLockPieces.new()
var error := pieces.open({"piecesFolder": "user://pieces"})
# optional: "bundledFolders": [...], "staleClaimSeconds": 30

var room := RosterLockRoom.new()
add_child(room)
room.phase_changed.connect(func(phase): print("phase ", phase))
room.peer_download.connect(func(update): pass)  # every machine's progress
room.completed.connect(func(final_selection, download_results):
	# download_results[piece_type][piece_id].folder is where the piece's files are
	pass)
room.failed.connect(func(reason): print("room failed: ", reason))

error = room.start({
	"relayUrl": "https://relay.example",
	"roomId": room_id,              # from your matchmaker
	"privateKey": machine_key_hex,  # this machine's key (RosterLockMachineKey)
	"playerSelections": {"0": {...}},
	"lock": FileAccess.get_file_as_string("res://my-game.lock.json"),  # text or Dictionary
}, pieces)
```

Before a room - say on a select screen - the pieces folder answers what's
already here, without downloading anything:

```gdscript
if pieces.is_downloaded(lock, "character", "red"):
	var where: Dictionary = pieces.locate(lock, "character", "red")  # {folder, origin, ...}
	for file in pieces.asset_files(lock, "character", "red", "select-sound"):
		var path: String = where.folder.path_join(file)
```

A piece that isn't here can be downloaded then, so the match doesn't wait
for it:

```gdscript
var download := RosterLockDownload.new()
add_child(download)
download.progress.connect(func(update):  # {type, pieceType, pieceVersions, progress?}
	if update.type == "download-progress": bar.value = update.progress)
download.completed.connect(func(result): pass)  # {folder, origin, pieceVersions, ...}
download.failed.connect(func(reason): print("download failed: ", reason))
error = download.start(lock, "character", "red", pieces)
```

It opens its own connection to the pieces folder, so `locate` and
`asset_files` don't wait on it, and a room that needs the same piece waits
for it like a second game sharing the folder would. Freeing the node stops
its signals, not the download: the piece still lands in the folder.

- `open` and each `start` return `""` on success, otherwise the error. After a
  room starts, problems arrive as `failed`. Exactly one of `completed` /
  `failed` is the last signal.
- `cancel()` (or removing the node from the tree) ends a running room; it
  fails for every machine.
- `user://` and `res://` paths are turned into real paths. Bundled pieces must
  be real folders, not inside the exported `.pck`.
- Godot's `JSON.parse_string` makes every number a float. The extension sends
  whole numbers as integers, so a lock loaded that way validates the same as
  anywhere else.

## Building and testing

```sh
cd native/wrappers/godot
cargo build                       # target/debug/libroster_lock_godot.so
godot --headless --path project --import
godot --headless --path project --script res://tests/unit.gd
```

`project/roster_lock.gdextension` points at `target/`; a game copies it and
points the paths at the libraries it ships. The live-relay test in
`core/machine-conformance` runs `project/tests/room.gd` as one machine of a
room.

Built with gdext 0.5 against the Godot 4.6 API, so it loads in Godot 4.6 and
later (tested in 4.8). Needs Rust 1.94 or newer.

**Known issue:** Godot 4.8 crashes *on exit* the first time a project with a
gdext extension is imported headless (`--import`), after the import has
finished; later runs are fine. It happens with any gdext extension that
registers a class (an empty one with a single trivial Node class does it),
with gdext 0.4 and 0.5 alike, so it's upstream of this wrapper.

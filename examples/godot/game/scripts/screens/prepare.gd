# Everything between being matched and the fight:
# 1. the Roster Lock room - selections committed, revealed, validated and
#    merged; then every machine downloads the final selection's pieces
# 2. the WebRTC connection to the opponent, through the game coordinator
# 3. loading the pieces' models, skins and sounds from their folders
# 4. agreeing on a shared random seed (commit, then reveal), then both
#    ready - the fight screen counts down
extends Control

const PHASES := {
	"user-selection": "Committing selections",
	"all-selection-for-user-decryption": "Revealing selections",
	"all-decryption-for-user-final": "Validating and merging",
	"user-download": "Downloading pieces",
	"all-download": "Waiting for everyone's downloads",
	"ended": "Room complete",
}

var room_status: Label
var downloads: VBoxContainer
var download_rows := {}
var peer_status: Label
var peer_steps := {}
var load_status: Label
var piece_names := {}

func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	var root := UI.screen("Preparing the match")
	add_child(root)
	room_status = UI.label("Room: joining ...")
	downloads = UI.column([UI.label("Downloads", 20)])
	peer_status = UI.label("Opponent connection: waiting for the room", 18)
	load_status = UI.label("", 18)
	root.add_child(room_status)
	root.add_child(downloads)
	root.add_child(peer_status)
	root.add_child(load_status)
	for piece_type in Game.lock.rosters:
		for piece in Game.lock.rosters[piece_type]:
			piece_names[piece.version.logic + piece.version.media] = piece.humanInfo.name
	run()

func run() -> void:
	# 1. The room.
	var result: Variant = await run_room()
	if result == null:
		return
	# 2. The opponent.
	link = PeerLink.new()
	Game.add_child(link)
	link.step.connect(func(step: String, detail: String):
		peer_steps[step] = detail
		_show_peer_steps())
	link.start(Game.coordinator_url, Game.match_info.roomId, Game.key)
	while link.state != "open":
		if link.state == "closed":
			return _fail("couldn't connect to the opponent")
		if not is_inside_tree():
			return
		await get_tree().process_frame
	var ping := await link.measure_ping()
	peer_steps["ping"] = "%d ms round trip" % ping
	_show_peer_steps()

	# 3. Pieces.
	load_status.text = "Loading pieces ..."
	await get_tree().process_frame
	var final_selection: Dictionary = result.final_selection
	var keys := [Game.key.public_key(), link.other_key]
	keys.sort()
	var players := []
	for key in keys:
		var picks: Array = final_selection.character.value["%s:0" % key]
		var character := PieceAssets.character(Game.lock, picks[0].id)
		if character.stats == null or character.model == null:
			return _fail("couldn't load character %s" % picks[0].id)
		players.append({"key": key, "me": key == Game.key.public_key(), "character": character})
	var stage := PieceAssets.stage(Game.lock, final_selection.stage.value[0].id)
	if stage.model == null:
		return _fail("couldn't load the stage")
	load_status.text = "Loaded %s vs %s on %s" % [
		players[0].character.stats.name, players[1].character.stats.name, stage.info.name]

	# 4. A shared random seed neither side picked alone.
	var seed := Rules.random_hex()
	link.send({"t": "seed-commit", "hash": Rules.sha256(seed)})
	var their_commit: Variant = await link.receive("seed-commit")
	link.send({"t": "seed-reveal", "seed": seed})
	var their_reveal: Variant = await link.receive("seed-reveal")
	if their_commit == null or their_reveal == null:
		return _fail("the opponent stopped answering")
	if Rules.sha256(their_reveal.seed) != their_commit.hash:
		return _fail("the opponent's seed doesn't match its commitment")
	var seeds := {Game.key.public_key(): seed, link.other_key: their_reveal.seed}
	var combined := Rules.sha256(JSON.stringify(keys.map(func(k): return seeds[k])))

	# 5. Both ready, then count down.
	link.send({"t": "ready"})
	if await link.receive("ready") == null:
		return _fail("the opponent never got ready")
	var origins := {}
	for piece_type in result.download_results:
		for id in result.download_results[piece_type]:
			origins["%s/%s" % [piece_type, id]] = result.download_results[piece_type][id].origin
	Game.fight = {
		"players": players, "stage": stage, "link": link, "origins": origins,
		"seed": combined.substr(0, 15).hex_to_int(), "final_selection": final_selection,
	}
	Game.go("fight")

var link: PeerLink

# Leaving while preparing: the room fails for everyone (the room node is
# freed with this screen) and the opponent connection closes.
func leave() -> void:
	if link:
		await link.leave()

func run_room() -> Variant:
	var room := RosterLockRoom.new()
	add_child(room)
	var outcome := {}
	room.phase_changed.connect(func(phase: String):
		room_status.text = "Room: " + PHASES.get(phase, phase))
	room.peer_download.connect(_on_download)
	room.completed.connect(func(final_selection, download_results):
		outcome.result = {"final_selection": final_selection, "download_results": download_results})
	room.failed.connect(func(reason): outcome.error = reason)
	var error := room.start({
		"relayUrl": Game.match_info.relayUrl,
		"roomId": Game.match_info.roomId,
		"privateKey": Game.key.private_key(),
		"playerSelections": {"0": _selection()},
		"lock": Game.lock,
	}, Game.pieces)
	if error != "":
		_fail("couldn't start the room: " + error)
		return null
	while outcome.is_empty():
		await get_tree().process_frame
	if outcome.has("error"):
		_fail("the room failed: %s" % outcome.error)
		return null
	room_status.text = "Room: complete - everyone agrees on the selection and has the pieces"
	return outcome.result

func _on_download(update: Dictionary) -> void:
	if not update.has("pieceVersions"):
		return
	var who := "You" if update.publicKey == Game.key.public_key() else "Opponent"
	var versions: Dictionary = update.pieceVersions
	var name: String = piece_names.get(versions.logic + versions.media, update.pieceType)
	var row_key := "%s %s" % [update.publicKey, versions.logic + versions.media]
	if not download_rows.has(row_key):
		var label := UI.label("%s: %s" % [who, name], 16)
		label.custom_minimum_size = Vector2(320, 0)
		var progress := UI.bar()
		var state := UI.label("", 16, Color(0.7, 0.7, 0.7))
		download_rows[row_key] = {"bar": progress, "state": state}
		downloads.add_child(UI.row([label, progress, state]))
	var row: Dictionary = download_rows[row_key]
	match update.type:
		"download-progress":
			row.bar.value = update.get("progress", 0.0)
			row.state.text = "downloading"
		"download-validation":
			row.state.text = "checking"
		"download-finished":
			row.bar.value = 1.0
			row.state.text = "ready"
		"download-failure":
			row.state.text = "a source failed: %s" % update.get("error", "")

func _show_peer_steps() -> void:
	var lines := ["Opponent connection:"]
	for step in ["signaling", "role", "offer", "answer", "ice", "channel", "ping"]:
		if peer_steps.has(step):
			lines.append("  %s - %s" % [step, peer_steps[step]])
	peer_status.text = "\n".join(lines)

func _fail(reason: String) -> void:
	load_status.text = reason
	load_status.add_theme_color_override("font_color", Color(1, 0.4, 0.4))
	if Game.autoplay:
		Game.fail(reason)
	else:
		load_status.get_parent().add_child(UI.button("Back to selection", func(): Game.go("characters")))

# This player's picks as the room wants them: {piece type: [{id, required}]}.
func _selection() -> Dictionary:
	var selection := {}
	for piece_type in Game.choice:
		selection[piece_type] = [{"id": Game.choice[piece_type], "required": {}}]
	return selection

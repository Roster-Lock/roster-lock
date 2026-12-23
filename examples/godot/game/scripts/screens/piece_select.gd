# A page for picking one piece of a type: a scrolling grid of every piece of
# that type in the lock, beside the picked one's picture and summary. Pictures
# come from the lock itself (humanInfo.image), so they show before anything
# downloads; a downloaded piece also shows its summary and plays its type's
# "select-sound" asset, if the lock's piece definition has one. A piece that
# isn't here yet can be downloaded from the page (RosterLockDownload), so the
# match doesn't wait for it; otherwise it arrives with the match.
#
# A page extends this, sets the vars below in _init() and overrides summary().
class_name PieceSelect
extends Control

const SELECT_SOUND := "select-sound"

var piece_type := ""
var title := ""
var back_screen := ""  # "" for no Back button
var next_screen := ""
var next_label := ""

var cards: Dictionary
var picture: TextureRect
var details: Label
var next_button: Button
var download_button: Button
var download_bar: ProgressBar
var voice := AudioStreamPlayer.new()
# Downloads started on this page, by piece id: {"node": RosterLockDownload,
# "progress": 0..1} while running, {"error": reason} once one failed.
var downloads := {}

# A downloaded piece's details, read from its files; "" if it isn't here yet.
func summary(_id: String) -> String:
	return ""

func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	add_child(voice)
	var root := UI.screen(title)
	add_child(root)
	var hint := _hint()
	if hint != "":
		root.add_child(UI.label(hint, 16, Color(0.6, 0.6, 0.6)))

	var grid := UI.piece_grid(Game.lock.rosters[piece_type], piece_type, pick)
	cards = grid.cards
	picture = TextureRect.new()
	picture.custom_minimum_size = Vector2(200, 200)
	picture.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
	picture.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	details = UI.label("Pick one.", 18, Color(0.8, 0.85, 0.95))
	details.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	download_button = UI.button("⬇ Download now", func(): _download(Game.choice[piece_type]), 18)
	download_button.visible = false
	download_bar = UI.bar()
	download_bar.visible = false
	var side := UI.column([picture, details, download_button, download_bar])
	side.custom_minimum_size = Vector2(320, 0)
	var body := UI.row([grid.view, side])
	body.size_flags_vertical = SIZE_EXPAND_FILL
	root.add_child(body)

	next_button = UI.button(next_label, func(): Game.go(next_screen), 24)
	next_button.disabled = true
	next_button.size_flags_horizontal = SIZE_EXPAND_FILL
	var buttons := UI.row([next_button])
	if back_screen != "":
		buttons.add_child(UI.button("‹ Back", func(): Game.go(back_screen), 24))
		buttons.move_child(buttons.get_child(-1), 0)
	root.add_child(buttons)

	if Game.choice.get(piece_type, "") != "":
		pick(Game.choice[piece_type], false)
	if Game.autoplay:
		_autopick()

func pick(id: String, play_sound := true) -> void:
	Game.choice[piece_type] = id
	UI.pick_card(cards, id)
	next_button.disabled = false
	var piece := _piece(id)
	picture.texture = PieceAssets.portrait(piece)
	var text := summary(id)
	_show_download(id, text == "")
	if text == "":
		return
	details.text = text
	if play_sound and _has_asset(SELECT_SOUND):
		var sound := PieceAssets.sound(PieceAssets.file(Game.lock, piece_type, id, SELECT_SOUND))
		if sound:
			voice.stream = sound
			voice.play()

# What the lock says about how this type's picks become the match's: a shared
# type with a merge script is drawn from every player's picks.
func _hint() -> String:
	var definition: Dictionary = Game.lock.engine.pieceDefinitions.get(piece_type, {})
	var rules: Dictionary = Game.lock.selection.piece.get(piece_type, {})
	if definition.get("selectionStrategy") == "shared" and rules.has("mergeAlgorithm"):
		return "The match is played on one of the two players' picks."
	return ""

# The side panel's download state for the picked piece: hidden once it's
# here, else a Download button (Retry after a failure) or the running
# download's progress.
func _show_download(id: String, missing: bool) -> void:
	var state: Dictionary = downloads.get(id, {})
	var running := state.has("node")
	download_button.visible = missing and not running
	download_bar.visible = missing and running
	if not missing:
		return
	download_bar.value = state.get("progress", 0.0)
	download_button.text = "⬇ Retry download" if state.has("error") else "⬇ Download now"
	var name: String = _piece(id).humanInfo.name
	if running:
		details.text = "%s\n\nDownloading ..." % name
	elif state.has("error"):
		details.text = "%s\n\nThe download failed: %s\nTry again, or it arrives with the match." % [name, state.error]
	else:
		details.text = "%s\n\nNot downloaded yet: download it now, or it arrives with the match." % name

func _download(id: String) -> void:
	if downloads.get(id, {}).has("node"):
		return
	var download := RosterLockDownload.new()
	add_child(download)
	downloads[id] = {"node": download, "progress": 0.0}
	download.progress.connect(func(update: Dictionary): _on_download_progress(id, update))
	download.completed.connect(func(_result: Dictionary): _on_download_done(id, ""))
	download.failed.connect(func(reason: String): _on_download_done(id, reason))
	var error := download.start(Game.lock, piece_type, id, Game.pieces)
	if error != "":
		_on_download_done(id, error)
		return
	_update_card(id, "⬇ 0%")
	if Game.choice[piece_type] == id:
		_show_download(id, true)

func _on_download_progress(id: String, update: Dictionary) -> void:
	match update.type:
		"download-progress":
			downloads[id].progress = update.get("progress", 0.0)
			_update_card(id, "⬇ %d%%" % roundi(downloads[id].progress * 100))
		"download-validation":
			downloads[id].progress = 1.0
			_update_card(id, "checking ...")
	if Game.choice[piece_type] == id:
		download_bar.value = downloads[id].progress

# A download ended: error is "" if the piece is here now.
func _on_download_done(id: String, error: String) -> void:
	downloads[id].node.queue_free()
	if error == "":
		downloads.erase(id)
		_update_card(id, "✓ downloaded")
	else:
		downloads[id] = {"error": error}
		_update_card(id, "⬇ not yet")
	if Game.choice[piece_type] == id:
		pick(id, error == "")

func _update_card(id: String, state: String) -> void:
	cards[id].text = UI.card_text(_piece(id), state)

func _has_asset(asset: String) -> bool:
	for definition in Game.lock.engine.pieceDefinitions[piece_type].assets:
		if definition.name == asset:
			return true
	return false

func _piece(id: String) -> Dictionary:
	for piece in Game.lock.rosters[piece_type]:
		if piece.id == id:
			return piece
	return {}

func _autopick() -> void:
	var ids: Array = Game.lock.rosters[piece_type].map(func(p): return p.id)
	var id: String = Game.args.get(piece_type, ids.pick_random())
	pick(id)
	Game.say("picked %s %s" % [piece_type, id])
	# --download-picks: fetch the pick from this page, before the match.
	if Game.args.has("download-picks") and not Game.pieces.is_downloaded(Game.lock, piece_type, id):
		_download(id)
		while downloads.get(id, {}).has("node"):
			await get_tree().process_frame
		if downloads.has(id):
			return Game.fail("couldn't download %s %s: %s" % [piece_type, id, downloads[id].error])
		Game.say("downloaded %s %s" % [piece_type, id])
	await get_tree().create_timer(1.5 if Game.args.has("screenshots") else 0.3).timeout
	Game.go(next_screen)

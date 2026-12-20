# A page for picking one piece of a type: a scrolling grid of every piece of
# that type in the lock, beside the picked one's picture and summary. Pictures
# come from the lock itself (humanInfo.image), so they show before anything
# downloads; a downloaded piece also shows its summary and plays its type's
# "select-sound" asset, if the lock's piece definition has one.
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
var voice := AudioStreamPlayer.new()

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
	var side := UI.column([picture, details])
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
	if text == "":
		details.text = "%s\n\nNot downloaded yet: it arrives with the match." % piece.humanInfo.name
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
	pick(Game.args.get(piece_type, ids.pick_random()))
	Game.say("picked %s %s" % [piece_type, Game.choice[piece_type]])
	await get_tree().create_timer(1.5 if Game.args.has("screenshots") else 0.3).timeout
	Game.go(next_screen)

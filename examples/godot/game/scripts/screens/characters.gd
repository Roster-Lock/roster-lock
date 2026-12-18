# Choose a character: a scrolling grid of every character in the lock, and
# the picked one's details. Portraits come from the lock itself
# (humanInfo.image), so they show before anything downloads; a downloaded
# character also shows its stats and plays its select sound.
extends Control

var cards: Dictionary
var portrait: TextureRect
var details: Label
var next_button: Button
var voice := AudioStreamPlayer.new()

func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	add_child(voice)
	var root := UI.screen("Choose your fighter")
	add_child(root)

	var grid := UI.piece_grid(Game.lock.rosters.character, "character", pick)
	cards = grid.cards
	portrait = TextureRect.new()
	portrait.custom_minimum_size = Vector2(200, 200)
	portrait.stretch_mode = TextureRect.STRETCH_KEEP_ASPECT_CENTERED
	portrait.expand_mode = TextureRect.EXPAND_IGNORE_SIZE
	details = UI.label("Pick a fighter.", 18, Color(0.8, 0.85, 0.95))
	var side := UI.column([portrait, details])
	side.custom_minimum_size = Vector2(320, 0)
	var body := UI.row([grid.view, side])
	body.size_flags_vertical = SIZE_EXPAND_FILL
	root.add_child(body)

	next_button = UI.button("Next: choose a stage  ›", func(): Game.go("stages"), 24)
	next_button.disabled = true
	root.add_child(next_button)

	if Game.choice.character != "":
		pick(Game.choice.character)
	if Game.autoplay:
		_autopick()

func pick(id: String) -> void:
	Game.choice.character = id
	UI.pick_card(cards, id)
	next_button.disabled = false
	var piece := _piece(id)
	portrait.texture = PieceAssets.portrait(piece)
	var stats: Variant = PieceAssets.read_json(PieceAssets.file(Game.lock, "character", id, "stats"))
	if stats == null:
		details.text = "%s\n\nNot downloaded yet: stats and sounds arrive with the match." % piece.humanInfo.name
		return
	var attacks: Dictionary = stats.attacks
	details.text = "%s\n\nHP %d   Speed %.1f\nWind-up %d   Normal %d   Step-in %d" % [
		stats.name, stats.hp, stats.speed,
		attacks["wind-up"].damage, attacks["normal"].damage, attacks["step-in"].damage]
	var sound := PieceAssets.sound(PieceAssets.file(Game.lock, "character", id, "select-sound"))
	if sound:
		voice.stream = sound
		voice.play()

func _piece(id: String) -> Dictionary:
	for piece in Game.lock.rosters.character:
		if piece.id == id:
			return piece
	return {}

func _autopick() -> void:
	var ids: Array = Game.lock.rosters.character.map(func(p): return p.id)
	pick(Game.args.get("character", ids.pick_random()))
	Game.say("picked %s" % Game.choice.character)
	await get_tree().create_timer(1.5 if Game.args.has("screenshots") else 0.3).timeout
	Game.go("stages")

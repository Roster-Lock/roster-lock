# Pick a character and a stage. Pieces already on this machine are marked;
# picking a downloaded character plays its select sound.
extends Control

var details: Label
var find_button: Button
var character_buttons := {}
var stage_buttons := {}
var voice := AudioStreamPlayer.new()

func _ready() -> void:
	set_anchors_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	add_child(voice)
	var root := UI.screen("Choose your fighter")
	add_child(root)

	var characters := UI.column([UI.label("Characters", 22)])
	for piece in Game.lock.rosters.character:
		var id: String = piece.id
		var button := UI.button(_title(piece, "character"), pick_character.bind(id), 18)
		button.toggle_mode = true
		button.alignment = HORIZONTAL_ALIGNMENT_LEFT
		character_buttons[id] = button
		characters.add_child(button)

	var stages := UI.column([UI.label("Stage (one of the two players' picks)", 22)])
	for piece in Game.lock.rosters.stage:
		var id: String = piece.id
		var button := UI.button(_title(piece, "stage"), pick_stage.bind(id), 18)
		button.toggle_mode = true
		button.alignment = HORIZONTAL_ALIGNMENT_LEFT
		stage_buttons[id] = button
		stages.add_child(button)

	details = UI.label("", 18, Color(0.8, 0.85, 0.95))
	details.custom_minimum_size = Vector2(360, 0)
	var columns := UI.row([characters, stages, details])
	columns.size_flags_vertical = SIZE_EXPAND_FILL
	root.add_child(columns)
	root.add_child(UI.label("⬇ = downloads when the match starts", 14, Color(0.6, 0.6, 0.6)))
	find_button = UI.button("Find a match", func(): Game.go("waiting"), 24)
	find_button.disabled = true
	root.add_child(find_button)

	if Game.autoplay:
		_autopick()

func _title(piece: Dictionary, piece_type: String) -> String:
	var downloaded: bool = Game.pieces.is_downloaded(Game.lock, piece_type, piece.id)
	return "%s  %s" % ["✓" if downloaded else "⬇", piece.humanInfo.name]

func pick_character(id: String) -> void:
	Game.choice.character = id
	for other in character_buttons:
		character_buttons[other].button_pressed = other == id
	var stats: Variant = PieceAssets.read_json(PieceAssets.file(Game.lock, "character", id, "stats"))
	if stats == null:
		details.text = "%s\n\nNot downloaded yet: stats and sounds arrive with the match." % _name("character", id)
	else:
		var attacks: Dictionary = stats.attacks
		details.text = "%s\n\nHP %d   Speed %.1f\nWind-up %d   Normal %d   Step-in %d" % [
			stats.name, stats.hp, stats.speed,
			attacks["wind-up"].damage, attacks["normal"].damage, attacks["step-in"].damage]
		var sound := PieceAssets.sound(PieceAssets.file(Game.lock, "character", id, "select-sound"))
		if sound:
			voice.stream = sound
			voice.play()
	_update()

func pick_stage(id: String) -> void:
	Game.choice.stage = id
	for other in stage_buttons:
		stage_buttons[other].button_pressed = other == id
	_update()

func _name(piece_type: String, id: String) -> String:
	for piece in Game.lock.rosters[piece_type]:
		if piece.id == id:
			return piece.humanInfo.name
	return id

func _update() -> void:
	find_button.disabled = Game.choice.character == "" or Game.choice.stage == ""

func _autopick() -> void:
	var characters: Array = Game.lock.rosters.character.map(func(p): return p.id)
	var stages: Array = Game.lock.rosters.stage.map(func(p): return p.id)
	pick_character(Game.args.get("character", characters.pick_random()))
	pick_stage(Game.args.get("stage", stages.pick_random()))
	Game.say("picked %s on %s" % [Game.choice.character, Game.choice.stage])
	await get_tree().create_timer(0.3).timeout
	Game.go("waiting")

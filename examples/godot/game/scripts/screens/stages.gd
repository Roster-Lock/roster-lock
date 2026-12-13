# Choose a stage: a scrolling grid of every stage in the lock. The match is
# played on one of the two players' picks, drawn by the lock's merge script.
extends Control

var cards: Dictionary
var find_button: Button

func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	var root := UI.screen("Choose a stage")
	add_child(root)
	root.add_child(UI.label("The match is played on one of the two players' picks.", 16, Color(0.6, 0.6, 0.6)))

	var grid := UI.piece_grid(Game.lock.rosters.stage, "stage", pick)
	cards = grid.cards
	root.add_child(grid.view)

	find_button = UI.button("Find a match", func(): Game.go("waiting"), 24)
	find_button.disabled = true
	root.add_child(UI.row([UI.button("‹ Back", func(): Game.go("characters"), 24), find_button]))
	find_button.size_flags_horizontal = SIZE_EXPAND_FILL

	if Game.choice.stage != "":
		pick(Game.choice.stage)
	if Game.autoplay:
		_autopick()

func pick(id: String) -> void:
	Game.choice.stage = id
	UI.pick_card(cards, id)
	find_button.disabled = false

func _autopick() -> void:
	var ids: Array = Game.lock.rosters.stage.map(func(p): return p.id)
	pick(Game.args.get("stage", ids.pick_random()))
	Game.say("picked %s on %s" % [Game.choice.character, Game.choice.stage])
	await get_tree().create_timer(1.5 if Game.args.has("screenshots") else 0.3).timeout
	Game.go("waiting")

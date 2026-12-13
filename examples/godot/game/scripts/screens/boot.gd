# Fetches the roster lock from the matchmaker.
extends Control

var status: Label

func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	var root := UI.screen("Roster Lock Brawl")
	add_child(root)
	status = UI.label("Fetching the roster from %s ..." % Game.matchmaker_url)
	root.add_child(status)
	fetch()

func fetch() -> void:
	var reply := await Http.json(self, HTTPClient.METHOD_GET, Game.matchmaker_url + "/lock")
	if not reply.ok:
		status.text = "Couldn't get the roster: %s\nIs the matchmaker running? (examples/godot/integration: pnpm services)" % reply.error
		if Game.autoplay:
			return Game.fail(status.text)
		var retry := UI.button("Try again", func(): status.text = "Fetching ..."; fetch())
		status.get_parent().add_child(retry)
		return
	Game.lock = reply.data.lock
	Game.roster_hash = reply.data.rosterConfigHash
	Game.say("roster: %d characters, %d stages" % [Game.lock.rosters.character.size(), Game.lock.rosters.stage.size()])
	Game.go("characters")

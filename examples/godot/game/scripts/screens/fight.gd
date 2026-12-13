# The fight: each turn both players lock in an attack (commit a hash, then
# reveal it, so neither can wait to see the other's), and both machines
# resolve it with the same rules and the same shared random generator.
extends Node3D

var players: Array
var link: PeerLink
var rng := RandomNumberGenerator.new()
var fighters := []          # [{hp, speed, attacks}] in players' order
var bodies := []            # their Node3D models
var voices := []            # an AudioStreamPlayer3D each
var hp_bars := []
var hp_labels := []
var turn_label: Label
var countdown: Label
# Seconds per countdown step: 120 beats a minute.
const COUNTDOWN_BEAT := 60.0 / 120.0
var log_label: Label
var buttons := {}
var picked := ""
var turn := 0
var history := []
var pace := 1.0
var finished := false
# Someone's HP reached 0: the result is settled, so the connection closing
# now is just the other machine finishing first - not a forfeit.
var decided := false
var leave_button: Button

func _ready() -> void:
	var setup: Dictionary = Game.fight
	players = setup.players
	link = setup.link
	rng.seed = setup.seed
	pace = 0.15 if Game.autoplay else 1.0
	_build_world(setup.stage)
	_build_hud()
	link.closed.connect(_on_link_closed)
	run()

# ------------------------------------------------------------ the fight

func run() -> void:
	# 3, 2, 1, GO! at 120 beats a minute; the attack buttons stay disabled
	# until the first turn starts after it.
	for text in ["3", "2", "1", "GO!"]:
		countdown.text = text
		countdown.pivot_offset = countdown.size / 2
		countdown.scale = Vector2(1.4, 1.4)
		create_tween().tween_property(countdown, "scale", Vector2.ONE, 0.15)
		await get_tree().create_timer(COUNTDOWN_BEAT).timeout
		if finished:
			return
	countdown.hide()
	var me := 0 if players[0].me else 1
	while fighters[0].hp > 0 and fighters[1].hp > 0:
		turn += 1
		Game.say("turn %d" % turn)
		if Game.autoplay and int(Game.args.get("leave-at-turn", "0")) == turn:
			await leave_match()
			return
		turn_label.text = "Turn %d - choose an attack" % turn
		var mine := await choose()
		if finished:
			return
		var salt := Rules.random_hex()
		link.send({"t": "commit", "turn": turn, "hash": Rules.sha256("%s:%s:%d" % [mine, salt, turn])})
		turn_label.text = "Turn %d - waiting for the opponent" % turn
		var commit: Variant = await link.receive("commit")
		link.send({"t": "reveal", "turn": turn, "attack": mine, "salt": salt})
		var reveal: Variant = await link.receive("reveal")
		if finished:
			return
		if commit == null or reveal == null:
			_forfeit("the opponent stopped answering")
			return
		if commit.turn != turn or reveal.turn != turn or not reveal.attack in Rules.ATTACKS \
				or Rules.sha256("%s:%s:%d" % [reveal.attack, reveal.salt, turn]) != commit.hash:
			finish("the opponent's attack doesn't match what it locked in")
			return
		var choices := [mine, reveal.attack] if me == 0 else [reveal.attack, mine]
		var events := Rules.resolve(fighters, choices, rng)
		decided = fighters[0].hp == 0 or fighters[1].hp == 0
		history.append({"turn": turn, "choices": choices, "events": events})
		await show_turn(choices, events)
		if finished:
			return
	finish("")

func choose() -> String:
	if Game.autoplay:
		await get_tree().create_timer(0.05).timeout
		return Rules.ATTACKS.pick_random()
	picked = ""
	for attack in buttons:
		buttons[attack].disabled = false
	while picked == "" and not finished:
		await get_tree().process_frame
	for attack in buttons:
		buttons[attack].disabled = true
	return picked

# The opponent's connection closed - they left, crashed or lost their
# network. Unless this player left first, they win by forfeit.
func _on_link_closed(reason: String) -> void:
	if not finished and not decided:
		_forfeit(reason)

func _forfeit(reason: String) -> void:
	finished = true
	countdown.hide()
	turn_label.text = "Opponent left (%s) - you win by forfeit" % reason
	_end({"ok": true, "forfeit": true, "reason": reason, "winner": _me().key})

# This player leaves: the opponent wins by forfeit.
func leave_match() -> void:
	if finished:
		return
	finished = true
	await link.leave()
	turn_label.text = "You left the match"
	_end({"ok": true, "left": true, "winner": players[1 - _my_index()].key})

# Closing the window mid-fight leaves the match properly.
func leave() -> void:
	await leave_match()

func finish(problem: String) -> void:
	if finished:
		return
	finished = true
	var winner := ""
	if problem == "":
		if fighters[0].hp == 0 and fighters[1].hp == 0:
			winner = "draw"
		else:
			winner = players[0].key if fighters[1].hp == 0 else players[1].key
	if problem != "":
		turn_label.text = problem
	elif winner == "draw":
		turn_label.text = "Draw!"
	else:
		turn_label.text = "You win!" if winner == _me().key else "You lose"
	link.close()
	_end({"ok": problem == "", "error": problem, "winner": winner})

func _end(result: Dictionary) -> void:
	for attack in buttons:
		buttons[attack].disabled = true
	leave_button.disabled = true
	result.merge({
		"turns": turn,
		"hp": {players[0].key: fighters[0].hp, players[1].key: fighters[1].hp},
		"characters": [players[0].character.id, players[1].character.id],
		"stage": Game.fight.stage.id,
		"origins": Game.fight.origins,
		"history": history.map(func(h): return h.choices),
	})
	Game.report(result)
	if not Game.autoplay:
		var again := UI.button("Play again", func(): Game.go("characters"), 24)
		again.position = Vector2(560, 360)
		$Hud.add_child(again)

func _my_index() -> int:
	return 0 if players[0].me else 1

func _me() -> Dictionary:
	return players[_my_index()]

# ------------------------------------------------------------ showing a turn

func show_turn(choices: Array, events: Array) -> void:
	var me := 0 if players[0].me else 1
	var lines := ["%s: %s    %s: %s" % [_name(me), choices[me], _name(1 - me), choices[1 - me]]]
	for event in events:
		var line := "%s's %s hits %s for %d" % [_name(event.attacker), event.attack, _name(event.defender), event.damage]
		if event.has("speeds"):
			line += "  (speeds %d / %d%s)" % [event.speeds[0], event.speeds[1], ", together" if event.has("simultaneous") else ""]
		lines.append(line)
	if events.is_empty():
		lines.append("No hits.")
	log_label.text = "\n".join(lines)
	for event in events:
		await _animate_hit(event)
	_update_hp()
	await get_tree().create_timer(0.6 * pace).timeout

func _animate_hit(event: Dictionary) -> void:
	var attacker: Node3D = bodies[event.attacker]
	var defender: Node3D = bodies[event.defender]
	var home := attacker.position
	var toward := (defender.position - home).normalized()
	var tween := create_tween()
	if event.attack == "wind-up":
		tween.tween_property(attacker, "position", home - toward * 0.4, 0.35 * pace)
	tween.tween_property(attacker, "position", home + toward * 1.2, 0.15 * pace)
	await tween.finished
	_play(event.attacker, "attack")
	_play(event.defender, "hit")
	var knock := create_tween()
	knock.tween_property(defender, "scale", Vector3(1.15, 0.85, 1.15), 0.08 * pace)
	knock.tween_property(defender, "scale", Vector3.ONE, 0.12 * pace)
	knock.parallel().tween_property(attacker, "position", home, 0.25 * pace)
	await knock.finished

func _play(index: int, sound: String) -> void:
	var stream: AudioStream = players[index].character.sounds[sound]
	if stream:
		voices[index].stream = stream
		voices[index].play()

func _update_hp() -> void:
	for i in 2:
		hp_bars[i].value = fighters[i].hp
		hp_labels[i].text = "%s  %d / %d" % [_name(i), fighters[i].hp, hp_bars[i].max_value]

func _name(index: int) -> String:
	var who := "You" if players[index].me else "Opponent"
	return "%s (%s)" % [who, players[index].character.stats.name]

# ------------------------------------------------------------ building the scene

func _build_world(stage: Dictionary) -> void:
	var info: Dictionary = stage.info
	# A sky in the stage's colour, not a flat background: metallic skins
	# (Chrome) show only reflections, and a flat colour gives them nothing to
	# reflect - they'd render black.
	var tint: Array = info.get("sky", [0.5, 0.6, 0.8])
	var sky_color := Color(tint[0], tint[1], tint[2])
	var sky_material := ProceduralSkyMaterial.new()
	sky_material.sky_top_color = sky_color.darkened(0.15)
	sky_material.sky_horizon_color = sky_color.lightened(0.35)
	# The sky's lower half is what metal reflects downward and what shows
	# past the stage's edges: keep it light.
	sky_material.ground_horizon_color = sky_color.lightened(0.35)
	sky_material.ground_bottom_color = sky_color.lightened(0.1)
	var sky := Sky.new()
	sky.sky_material = sky_material
	var environment := Environment.new()
	environment.background_mode = Environment.BG_SKY
	environment.sky = sky
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
	environment.reflected_light_source = Environment.REFLECTION_SOURCE_SKY
	var world := WorldEnvironment.new()
	world.environment = environment
	add_child(world)
	var sun := DirectionalLight3D.new()
	sun.rotation_degrees = Vector3(-50, 30, 0)
	add_child(sun)
	add_child(stage.model)

	# This player stands on the screen's left (spawns[1], from the camera's
	# side), the opponent on the right.
	var spawns: Array = info.spawns
	for i in 2:
		var character: Dictionary = players[i].character
		fighters.append({"hp": character.stats.hp, "speed": character.stats.speed, "attacks": character.stats.attacks})
		var body: Node3D = character.model
		add_child(body)
		var at: Array = spawns[1] if players[i].me else spawns[0]
		var other: Array = spawns[0] if players[i].me else spawns[1]
		body.position = Vector3(at[0], at[1], at[2])
		body.look_at(Vector3(other[0], body.position.y, other[2]), Vector3.UP, true)
		bodies.append(body)
		var voice := AudioStreamPlayer3D.new()
		body.add_child(voice)
		voices.append(voice)

	var camera := Camera3D.new()
	var at: Array = info.camera.position
	var look: Array = info.camera.look_at
	camera.position = Vector3(at[0], at[1], at[2])
	add_child(camera)
	camera.look_at(Vector3(look[0], look[1], look[2]))
	camera.current = true

func _build_hud() -> void:
	var hud := CanvasLayer.new()
	hud.name = "Hud"
	add_child(hud)
	var root := VBoxContainer.new()
	root.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT, Control.PRESET_MODE_MINSIZE, 24)
	hud.add_child(root)
	var health := HBoxContainer.new()
	health.add_theme_constant_override("separation", 40)
	for i in 2:
		var label := UI.label("", 20)
		var hp := UI.bar(fighters[i].hp)
		hp.custom_minimum_size = Vector2(420, 24)
		hp_labels.append(label)
		hp_bars.append(hp)
		health.add_child(UI.column([label, hp]))
	# This player's bar on the left, like their fighter.
	if players[1].me:
		health.move_child(health.get_child(1), 0)
	root.add_child(health)
	turn_label = UI.label("", 26, Color(1, 0.9, 0.5))
	root.add_child(turn_label)
	log_label = UI.label("", 18)
	log_label.size_flags_vertical = Control.SIZE_EXPAND_FILL
	root.add_child(log_label)
	var attacks := HBoxContainer.new()
	attacks.add_theme_constant_override("separation", 16)
	for attack in Rules.ATTACKS:
		var button := UI.button(attack.capitalize(), func(): picked = attack, 24)
		button.disabled = true
		button.custom_minimum_size = Vector2(200, 56)
		buttons[attack] = button
		attacks.add_child(button)
	leave_button = UI.button("Leave match", leave_match, 18)
	var spacer := Control.new()
	spacer.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	attacks.add_child(spacer)
	attacks.add_child(leave_button)
	root.add_child(attacks)
	root.add_child(UI.label("Wind-up beats Step-in, Step-in beats Normal, Normal beats Wind-up", 14, Color(0.75, 0.75, 0.75)))
	countdown = UI.label("", 140, Color(1, 0.85, 0.3))
	countdown.horizontal_alignment = HORIZONTAL_ALIGNMENT_CENTER
	countdown.vertical_alignment = VERTICAL_ALIGNMENT_CENTER
	countdown.add_theme_constant_override("outline_size", 12)
	countdown.add_theme_color_override("font_outline_color", Color(0, 0, 0, 0.7))
	countdown.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	hud.add_child(countdown)
	_update_hp()

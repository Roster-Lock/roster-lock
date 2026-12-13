# The fight rules, headless:  godot --headless --path game --script res://tests/rules_test.gd
extends SceneTree

var failures := 0

func check(condition: bool, what: String) -> void:
	if not condition:
		failures += 1
		printerr("FAILED: ", what)

func fighter(hp: int, speed: float) -> Dictionary:
	return {"hp": hp, "speed": speed, "attacks": {"wind-up": {"damage": 30}, "normal": {"damage": 10}, "step-in": {"damage": 15}}}

func _initialize() -> void:
	var rng := RandomNumberGenerator.new()
	rng.seed = 7

	# The triangle: the winner deals its damage, the loser nothing.
	for case in [["wind-up", "step-in", 0], ["step-in", "normal", 0], ["normal", "wind-up", 0],
			["step-in", "wind-up", 1], ["normal", "step-in", 1], ["wind-up", "normal", 1]]:
		var f := [fighter(100, 5), fighter(100, 5)]
		var events := Rules.resolve(f, [case[0], case[1]], rng)
		check(events.size() == 1 and events[0].attacker == case[2], "%s vs %s" % [case[0], case[1]])
		check(f[1 - case[2]].hp == 100 - f[case[2]].attacks[case[0] if case[2] == 0 else case[1]].damage, "damage %s" % [case])
		check(f[case[2]].hp == 100, "the loser deals nothing %s" % [case])

	# The same attack: the faster goes first; whole speeds never tie-break randomly.
	var f := [fighter(100, 6.0), fighter(100, 3.0)]
	var events := Rules.resolve(f, ["normal", "normal"], rng)
	check(events.size() == 2 and events[0].attacker == 0, "faster first")
	# ...and a knocked-out fighter doesn't hit back.
	f = [fighter(100, 6.0), fighter(20, 3.0)]
	events = Rules.resolve(f, ["wind-up", "wind-up"], rng)
	check(events.size() == 1 and f[1].hp == 0 and f[0].hp == 100, "the slower is out before hitting")
	# Equal speeds hit together, even if both go down.
	f = [fighter(10, 4.0), fighter(10, 4.0)]
	events = Rules.resolve(f, ["normal", "normal"], rng)
	check(events.size() == 2 and events[0].has("simultaneous") and f[0].hp == 0 and f[1].hp == 0, "together")

	# Fractional speed: 5.5 is 5 or 6, about evenly.
	var sixes := 0
	for i in 4000:
		var speed := Rules.roll_speed(5.5, rng)
		check(speed == 5 or speed == 6, "5.5 rolls 5 or 6")
		sixes += int(speed == 6)
	check(sixes > 1800 and sixes < 2200, "5.5 rolls 6 about half the time (%d / 4000)" % sixes)
	check(Rules.roll_speed(4.0, rng) == 4, "whole speeds don't roll")

	# Same seed, same fight.
	var a := RandomNumberGenerator.new()
	var b := RandomNumberGenerator.new()
	a.seed = 12345
	b.seed = 12345
	var fa := [fighter(100, 5.5), fighter(100, 5.5)]
	var fb := [fighter(100, 5.5), fighter(100, 5.5)]
	for i in 20:
		Rules.resolve(fa, ["normal", "normal"], a)
		Rules.resolve(fb, ["normal", "normal"], b)
	check(fa == fb, "the same seed gives the same fight")

	if failures == 0:
		print("ok")
	quit(0 if failures == 0 else 1)

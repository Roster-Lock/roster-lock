# The fight's rules - the same on both machines, so both compute every turn
# themselves from the two revealed attacks and the shared random generator.
#
# - Wind-up beats step-in, step-in beats normal, normal beats wind-up; the
#   winner deals its attack's damage and the loser deals nothing.
# - The same attack on both sides: both hit. Each fighter's speed this turn is
#   its speed rounded down, plus 1 with chance equal to the fraction (5.5 is 5
#   or 6, evenly). The faster hits first, and the slower only if still up;
#   equal speeds hit at the same time.
# - A fighter at 0 HP is out.
class_name Rules

const ATTACKS := ["wind-up", "normal", "step-in"]
const BEATS := {"wind-up": "step-in", "step-in": "normal", "normal": "wind-up"}

static func roll_speed(speed: float, rng: RandomNumberGenerator) -> int:
	var base := floori(speed)
	var fraction := speed - base
	if fraction > 0.0 and rng.randf() < fraction:
		return base + 1
	return base

# fighters: two {hp, speed, attacks: {name: {damage}}}, changed in place.
# choices: their two attacks, in the same order. Returns what happened, in
# order: {attacker, defender, attack, damage, simultaneous?, speeds?}.
static func resolve(fighters: Array, choices: Array, rng: RandomNumberGenerator) -> Array:
	var events := []
	var a: String = choices[0]
	var b: String = choices[1]
	if a == b:
		var speeds := [roll_speed(fighters[0].speed, rng), roll_speed(fighters[1].speed, rng)]
		if speeds[0] == speeds[1]:
			events.append(_hit(fighters, 0, a, {"simultaneous": true, "speeds": speeds}))
			events.append(_hit(fighters, 1, b, {"simultaneous": true, "speeds": speeds}))
		else:
			var first := 0 if speeds[0] > speeds[1] else 1
			events.append(_hit(fighters, first, choices[first], {"speeds": speeds}))
			if fighters[first].hp > 0 and fighters[1 - first].hp > 0:
				events.append(_hit(fighters, 1 - first, choices[1 - first], {"speeds": speeds}))
	elif BEATS[a] == b:
		events.append(_hit(fighters, 0, a, {}))
	else:
		events.append(_hit(fighters, 1, b, {}))
	return events

static func _hit(fighters: Array, attacker: int, attack: String, extra: Dictionary) -> Dictionary:
	var damage: int = fighters[attacker].attacks[attack].damage
	var defender: Dictionary = fighters[1 - attacker]
	defender.hp = maxi(0, defender.hp - damage)
	var event := {"attacker": attacker, "defender": 1 - attacker, "attack": attack, "damage": damage}
	event.merge(extra)
	return event

static func sha256(text: String) -> String:
	var context := HashingContext.new()
	context.start(HashingContext.HASH_SHA256)
	context.update(text.to_utf8_buffer())
	return context.finish().hex_encode()

static func random_hex(bytes := 16) -> String:
	return Crypto.new().generate_random_bytes(bytes).hex_encode()

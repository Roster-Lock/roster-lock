# Choose a character (see piece_select.gd); the summary is its stats.
extends PieceSelect

func _init() -> void:
	piece_type = "character"
	title = "Choose your fighter"
	next_screen = "stages"
	next_label = "Next: choose a stage  ›"

func summary(id: String) -> String:
	var stats: Variant = PieceAssets.read_json(PieceAssets.file(Game.lock, "character", id, "stats"))
	if stats == null:
		return ""
	var attacks: Dictionary = stats.attacks
	return "%s\n\nHP %d   Speed %.1f\nWind-up %d   Normal %d   Step-in %d" % [
		stats.name, stats.hp, stats.speed,
		attacks["wind-up"].damage, attacks["normal"].damage, attacks["step-in"].damage]

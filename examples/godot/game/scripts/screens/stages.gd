# Choose a stage (see piece_select.gd); the summary is its name and
# description. The match is played on one of the two players' picks, drawn
# by the lock's merge script.
extends PieceSelect

func _init() -> void:
	piece_type = "stage"
	title = "Choose a stage"
	back_screen = "characters"
	next_screen = "waiting"
	next_label = "Find a match"

func summary(id: String) -> String:
	var info: Variant = PieceAssets.read_json(PieceAssets.file(Game.lock, "stage", id, "info"))
	if info == null:
		return ""
	return "%s\n\n%s" % [info.name, info.get("description", "")]

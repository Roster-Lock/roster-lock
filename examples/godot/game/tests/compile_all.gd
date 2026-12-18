# Loads (compiles) every game script, with the autoloads in place.
#   godot --headless --path game --script res://tests/compile_all.gd
extends SceneTree

func _initialize() -> void:
	var failed := 0
	for path in _scripts("res://scripts"):
		var script: GDScript = load(path)
		if script == null or not script.can_instantiate():
			failed += 1
			printerr("FAILED: ", path)
	print("ok" if failed == 0 else "%d scripts failed" % failed)
	quit(0 if failed == 0 else 1)

func _scripts(dir: String) -> Array:
	var found := []
	for file in DirAccess.get_files_at(dir):
		if file.ends_with(".gd"):
			found.append(dir.path_join(file))
	for sub in DirAccess.get_directories_at(dir):
		found.append_array(_scripts(dir.path_join(sub)))
	return found

# Joins one relay room - the Godot counterpart of roster-lock-room, used by
# the live-relay test in core/machine-conformance.
#   godot --headless --path project --script res://tests/room.gd -- request.json
# request.json holds the room request and the pieces options together:
#   { relayUrl, roomId, privateKey, playerSelections, lock, piecesFolder, ... }
# Events are printed as they arrive; the last stdout line is the final event,
# {"type":"completed",...} or {"type":"failed",...}. Exit status 0 on completed.
extends SceneTree

func finish(event: Dictionary) -> void:
	print(JSON.stringify(event))
	quit(0 if event.type == "completed" else 1)

func _initialize() -> void:
	var path: String = OS.get_cmdline_user_args()[0]
	# JSON.parse_string makes every number a float; the extension turns whole
	# ones back into integers.
	var request: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(path))

	var pieces := RosterLockPieces.new()
	var error := pieces.open(request)
	if error != "":
		return finish({"type": "failed", "reason": "pieces: " + error})

	var room := RosterLockRoom.new()
	root.add_child(room)
	room.phase_changed.connect(func(phase): printerr("[room.gd] phase ", phase))
	room.completed.connect(func(final_selection, download_results):
		finish({"type": "completed", "finalSelection": final_selection, "downloadResults": download_results}))
	room.failed.connect(func(reason): finish({"type": "failed", "reason": reason}))
	error = room.start(request, pieces)
	if error != "":
		finish({"type": "failed", "reason": "start: " + error})

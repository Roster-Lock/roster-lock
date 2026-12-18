# The extension's API without a relay. Prints "ok" and exits 0 on success.
#   godot --headless --path project --script res://tests/unit.gd
extends SceneTree

var failures := 0

func check(condition: bool, what: String) -> void:
	if not condition:
		failures += 1
		printerr("FAILED: ", what)

func _initialize() -> void:
	check(ClassDB.class_exists("RosterLockPieces"), "RosterLockPieces is registered")
	check(ClassDB.class_exists("RosterLockRoom"), "RosterLockRoom is registered")

	var key := RosterLockMachineKey.generate()
	check(key.public_key().length() == 64, "a generated key has a public key")
	check(RosterLockMachineKey.from_private_key("nope") == null, "a bad key is refused")
	var same := RosterLockMachineKey.from_private_key(key.private_key())
	check(same.public_key() == key.public_key(), "a saved key loads back")
	var signature := key.sign_service_request({"service": "x", "t": 1.0})
	check(signature.length() == 128, "signatures are 64 bytes of hex")
	check(signature == same.sign_service_request({"t": 1, "service": "x"}), "canonical JSON: order and 1.0 don't matter")

	var pieces := RosterLockPieces.new()
	check(pieces.open({}).contains("piecesFolder"), "open needs piecesFolder")
	check(not pieces.is_open(), "a failed open leaves it closed")
	check(pieces.open({"piecesFolder": "user://unit-test-pieces", "staleClaimSeconds": 5}) == "", "opens user://")
	check(pieces.is_open(), "is open")
	check(FileAccess.file_exists("user://unit-test-pieces/rosterlock.sqlite3.db"), "the index is in the user:// folder")

	var small_lock := {
		"engine": {"name": "e", "pieceDefinitions": {"stage": {"assets": [
			{"name": "art", "classification": "media", "glob": ["*.png"]}]}}},
		"rosters": {"stage": [{"id": "beach", "version": {"logic": "l", "media": "m"}}]},
	}
	check(pieces.locate(small_lock, "stage", "beach") == null, "nothing is downloaded yet")
	check(not pieces.is_downloaded(JSON.stringify(small_lock), "stage", "beach"), "lock as text works too")
	check(pieces.asset_files(small_lock, "stage", "beach", "art").is_empty(), "no files for a missing piece")

	var room := RosterLockRoom.new()
	root.add_child(room)
	check(room.start({"roomId": "r"}, pieces).contains("relayUrl"), "start checks the request")
	check(room.start({}, RosterLockPieces.new()).contains("isn't open"), "start needs open pieces")
	check(not room.is_running(), "nothing is running")

	# A relay nobody listens on: the room starts, then fails, as a signal.
	var request := {
		"relayUrl": "http://127.0.0.1:9", "roomId": "r",
		"privateKey": "11".repeat(32), "playerSelections": {"0": {}},
		"lock": "{}",  # the lock may be the lock file's text
	}
	check(room.start(request, pieces) == "", "starts")
	check(room.is_running(), "is running")
	check(room.start(request, pieces).contains("already"), "one room per node")
	var reason: String = await room.failed
	check(reason != "", "failed carries a reason")
	print("failed as expected: ", reason)
	check(not room.is_running(), "not running after the last event")

	if failures == 0:
		print("ok")
	quit(0 if failures == 0 else 1)

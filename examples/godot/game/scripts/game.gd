# The game's state across screens (autoload "Game"), and its settings.
#
# Command line (after "--"):
#   --matchmaker=URL     default http://localhost:7444
#   --coordinator=URL    default ws://localhost:7445/signaling
#   --pieces=PATH        the pieces folder, default user://pieces
#   --name=NAME          display name
#   --autoplay           pick, queue and fight without input; prints the
#                        result as "RESULT {json}" and quits (used by tests)
#   --character=ID --stage=ID   autoplay's picks (default: random)
#   --download-picks     autoplay downloads each pick from its select page
#                        (as a player's Download button does) before the match
#   --leave-at-turn=N    autoplay leaves the match at turn N (tests)
#   --screenshots=FOLDER  saves a PNG of each screen (and every few seconds of
#                        the fight) there - for checking the UI without watching
extends Node

const SCREENS := {
	"boot": "res://scripts/screens/boot.gd",
	"characters": "res://scripts/screens/characters.gd",
	"stages": "res://scripts/screens/stages.gd",
	"waiting": "res://scripts/screens/waiting.gd",
	"prepare": "res://scripts/screens/prepare.gd",
	"fight": "res://scripts/screens/fight.gd",
}

var main: Node
var args := {}
var autoplay := false
var matchmaker_url := "http://localhost:7444"
var coordinator_url := "ws://localhost:7445/signaling"
var display_name := "Player"

var key: RosterLockMachineKey
var pieces := RosterLockPieces.new()

# From the matchmaker.
var lock: Dictionary
var roster_hash := ""
# What this player picked.
var choice := {"character": "", "stage": ""}
# The match: {roomId, relayUrl} once matched.
var match_info := {}
# Filled in by the prepare screen for the fight.
var fight := {}

func _ready() -> void:
	for arg in OS.get_cmdline_user_args():
		var parts: PackedStringArray = arg.trim_prefix("--").split("=", true, 1)
		args[parts[0]] = parts[1] if parts.size() > 1 else true
	autoplay = args.has("autoplay")
	matchmaker_url = args.get("matchmaker", matchmaker_url)
	coordinator_url = args.get("coordinator", coordinator_url)
	display_name = args.get("name", "Player %d" % (randi() % 1000))
	if autoplay:
		Engine.max_fps = 60
	# A fresh machine key per run, so two copies on one computer are two
	# machines. A real game would save key.private_key() and reload it.
	get_tree().auto_accept_quit = false
	key = RosterLockMachineKey.generate()
	var error := pieces.open({"piecesFolder": args.get("pieces", "user://pieces")})
	if error != "":
		fail("couldn't open the pieces folder: " + error)

# Closing the window leaves whatever the player is in properly - the queue,
# the room, the match - before quitting. A screen does that in leave().
func _notification(what: int) -> void:
	if what == NOTIFICATION_WM_CLOSE_REQUEST:
		_quit()

func _quit() -> void:
	var screen: Node = main.current if main else null
	if screen and screen.has_method("leave"):
		await screen.leave()
	get_tree().quit()

func go(screen: String) -> void:
	var node: Node = load(SCREENS[screen]).new()
	main.show_screen(node)
	if args.has("screenshots"):
		_screenshot(screen, node)

var _shots := 0

# A screenshot shortly after a screen appears, then every 3s while it's up.
func _screenshot(screen: String, node: Node) -> void:
	var folder: String = args.screenshots
	DirAccess.make_dir_recursive_absolute(folder)
	var delay := 1.0
	while is_instance_valid(node) and node.is_inside_tree():
		await get_tree().create_timer(delay).timeout
		if not is_instance_valid(node) or not node.is_inside_tree():
			return
		await RenderingServer.frame_post_draw
		_shots += 1
		var path := folder.path_join("%s-%02d-%s.png" % [display_name, _shots, screen])
		get_viewport().get_texture().get_image().save_png(path)
		delay = 3.0

func now_ms() -> int:
	return int(Time.get_unix_time_from_system() * 1000.0)

func say(text: String) -> void:
	print("[%s] %s" % [display_name, text])

# Autoplay runs end with one machine-readable line.
func report(result: Dictionary) -> void:
	print("RESULT " + JSON.stringify(result))
	if autoplay:
		get_tree().quit(0 if result.get("ok", false) else 1)

func fail(reason: String) -> void:
	push_error(reason)
	report({"ok": false, "error": reason})

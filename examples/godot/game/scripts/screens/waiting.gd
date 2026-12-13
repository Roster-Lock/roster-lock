# Joins the matchmaker's queue and waits for an opponent. Every request is
# signed with this machine's key.
extends Control

var status: Label
var started := 0
var cancelled := false

func _ready() -> void:
	set_anchors_and_offsets_preset(PRESET_FULL_RECT)
	add_child(UI.background(Color(0.08, 0.09, 0.12)))
	var root := UI.screen("Looking for an opponent")
	add_child(root)
	status = UI.label("Joining the queue ...")
	root.add_child(status)
	root.add_child(UI.button("Cancel", cancel))
	started = Time.get_ticks_msec()
	run()

func run() -> void:
	var key := Game.key
	var timestamp := Game.now_ms()
	var machine_id := key.public_key().substr(0, 16)
	var signature := key.sign_service_request({
		"service": "join-queue", "machineId": machine_id, "displayName": Game.display_name,
		"rosterHash": Game.roster_hash, "timestamp": timestamp, "publicKey": key.public_key()})
	var joined := await Http.json(self, HTTPClient.METHOD_POST, Game.matchmaker_url + "/join", {
		"machineId": machine_id, "displayName": Game.display_name,
		"publicKey": key.public_key(), "timestamp": timestamp, "signature": signature})
	if not joined.ok:
		return _fail("couldn't join the queue: %s" % joined.error)
	Game.say("queued")
	while not cancelled:
		await get_tree().create_timer(1.0).timeout
		if cancelled:
			return
		status.text = "Waiting ... %ds" % ((Time.get_ticks_msec() - started) / 1000)
		timestamp = Game.now_ms()
		signature = key.sign_service_request({
			"service": "queue-status", "rosterConfigHash": Game.roster_hash,
			"timestamp": timestamp, "publicKey": key.public_key()})
		var url := "%s/status/%s?publicKey=%s&timestamp=%d&signature=%s" % [
			Game.matchmaker_url, Game.roster_hash, key.public_key(), timestamp, signature]
		var reply := await Http.json(self, HTTPClient.METHOD_GET, url)
		if not reply.ok:
			return _fail("the matchmaker failed: %s" % reply.error)
		if reply.data.status == "matched":
			Game.match_info = {"roomId": reply.data.roomId, "relayUrl": reply.data.url}
			Game.say("matched into room %s" % reply.data.roomId)
			Game.go("prepare")
			return

func cancel() -> void:
	await leave()
	Game.go("characters")

# Takes this machine out of the queue.
func leave() -> void:
	cancelled = true
	var key := Game.key
	var signature := key.sign_service_request({
		"service": "leave-queue", "rosterConfigHash": Game.roster_hash, "publicKey": key.public_key()})
	await Http.json(self, HTTPClient.METHOD_POST, Game.matchmaker_url + "/leave", {
		"rosterConfigHash": Game.roster_hash, "publicKey": key.public_key(), "signature": signature})

func _fail(reason: String) -> void:
	status.text = reason
	if Game.autoplay:
		Game.fail(reason)

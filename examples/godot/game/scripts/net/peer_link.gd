# The connection to the opponent: the game coordinator's signaling
# (examples/services/game-coordinator/webrtc) sets up a WebRTC data channel,
# then game messages travel over it as JSON.
#
# Coordinator protocol: the coordinator picks a host. It asks the other
# machine for an offer ("get-offer"), the host for an answer
# ("offer-for-answer"), hands the answer back ("finish-answer") and relays
# "ice" events; each side reports "connect-<other key>" once the channel opens.
class_name PeerLink
extends Node

# Human-readable progress for the prepare screen.
signal step(name: String, detail: String)
signal opened
signal closed(reason: String)

var my_key: String
var other_key := ""
var is_host := false
var state := "idle"   # idle, signaling, connecting, open, closed
var ice_sent := 0
var ice_received := 0
var round_trip_ms := -1

# Once the channel is open, each side sends "alive" every ALIVE_EVERY ms; an
# opponent silent for GONE_AFTER ms has left (crashed, lost its connection)
# even if WebRTC hasn't noticed yet - that can take much longer.
const ALIVE_EVERY := 1000
const GONE_AFTER := 5000
var _last_heard := 0
var _last_sent := 0

var _socket := WebSocketPeer.new()
var _socket_open := false
var _bridge: MessageBridge
var _url := ""
var _attempts := 0
var _retry_at := 0
var _rtc: WebRTCPeerConnection
var _channel: WebRTCDataChannel
var _description: Array = []
# Remote ICE candidates wait here until the remote description is set -
# WebRTC refuses them before that, and they can arrive first.
var _early_ice: Array = []
var _remote_set := false
var _inbox := {}

func start(coordinator_url: String, room_id: String, key: RosterLockMachineKey) -> void:
	my_key = key.public_key()
	var timestamp := Game.now_ms()
	var signature := key.sign_service_request({
		"service": "webrtc", "roomId": room_id, "publicKey": my_key, "timestamp": timestamp})
	_url = "%s?room=%s&t=%d&pk=%s&sig=%s" % [coordinator_url, room_id.uri_encode(), timestamp, my_key, signature]
	_bridge = MessageBridge.new(func(message): _socket.send_text(JSON.stringify(message)))
	_bridge.on_request("get-offer", _get_offer)
	_bridge.on_request("offer-for-answer", _offer_for_answer)
	_bridge.on_request("finish-answer", _finish_answer)
	_bridge.event_received.connect(_on_event)
	state = "signaling"
	_connect()

func _connect() -> void:
	_attempts += 1
	_socket = WebSocketPeer.new()
	_socket_open = false
	_socket.connect_to_url(_url)
	step.emit("signaling", "connecting to the game coordinator")

# ------------------------------------------------------------ messages

func send(message: Dictionary) -> void:
	if state == "open":
		_last_sent = Time.get_ticks_msec()
		_channel.put_packet(JSON.stringify(message).to_utf8_buffer())

# Leaves on purpose: tells the opponent (who learns at once, instead of
# after GONE_AFTER), gives the message a moment to go out, then closes.
func leave() -> void:
	if state != "open":
		close("you left")
		return
	send({"t": "leave"})
	for frame in 10:
		_rtc.poll()
		await get_tree().process_frame
	close("you left")

# The next message of a type, or null after `timeout` seconds or if the
# connection closes.
func receive(type: String, timeout := 60.0) -> Variant:
	var deadline := Time.get_ticks_msec() + int(timeout * 1000)
	while _queue(type).is_empty():
		if state == "closed" or Time.get_ticks_msec() > deadline:
			return null
		await get_tree().process_frame
	return _queue(type).pop_front()

func _queue(type: String) -> Array:
	if not _inbox.has(type):
		_inbox[type] = []
	return _inbox[type]

# Measures the round trip a few times; the median, in ms.
func measure_ping(count := 5) -> int:
	var times := []
	for n in count:
		var sent := Time.get_ticks_usec()
		send({"t": "ping", "n": n})
		var pong: Variant = await receive("pong", 10.0)
		if pong == null:
			return -1
		times.append((Time.get_ticks_usec() - sent) / 1000.0)
	times.sort()
	round_trip_ms = int(times[times.size() / 2])
	return round_trip_ms

func close(reason := "closed") -> void:
	if state == "closed":
		return
	state = "closed"
	if _channel:
		_channel.close()
	if _rtc:
		_rtc.close()
	_socket.close()
	closed.emit(reason)

# ------------------------------------------------------------ signaling

func _on_event(path: String, value: Variant) -> void:
	match path:
		"host":
			is_host = true
			step.emit("role", "hosting the connection")
		"ice":
			ice_received += 1
			step.emit("ice", "%d sent, %d received" % [ice_sent, ice_received])
			var ice: Dictionary = value.ice
			if _rtc and _remote_set:
				_rtc.add_ice_candidate(ice.mid, 0, ice.candidate)
			else:
				_early_ice.append(ice)

func _make_peer(other: String) -> void:
	other_key = other
	_rtc = WebRTCPeerConnection.new()
	_rtc.initialize({"iceServers": []})
	_rtc.session_description_created.connect(func(type: String, sdp: String):
		_rtc.set_local_description(type, sdp)
		_description = [type, sdp])
	_rtc.ice_candidate_created.connect(func(media: String, _index: int, candidate: String):
		ice_sent += 1
		step.emit("ice", "%d sent, %d received" % [ice_sent, ice_received])
		_bridge.send_event("ice", {"user": other_key, "ice": {"candidate": candidate, "mid": media}}))
	# Negotiated on both sides with the same id: no in-band channel announcement.
	_channel = _rtc.create_data_channel("game", {"negotiated": true, "id": 1})
	state = "connecting"

func _set_remote(type: String, sdp: String) -> void:
	_rtc.set_remote_description(type, sdp)
	_remote_set = true
	for ice in _early_ice:
		_rtc.add_ice_candidate(ice.mid, 0, ice.candidate)
	_early_ice.clear()

func _next_description() -> Array:
	while _description.is_empty():
		await get_tree().process_frame
	var description := _description
	_description = []
	return description

func _get_offer(value: Dictionary) -> Variant:
	step.emit("role", "joining the host")
	_make_peer(value.user)
	_rtc.create_offer()
	var offer := await _next_description()
	step.emit("offer", "sent an offer")
	return {"type": offer[0], "sdp": offer[1]}

func _offer_for_answer(value: Dictionary) -> Variant:
	_make_peer(value.user)
	step.emit("offer", "received an offer")
	_set_remote("offer", value.offer.sdp)
	var answer := await _next_description()
	step.emit("answer", "sent an answer")
	return {"type": answer[0], "sdp": answer[1]}

func _finish_answer(value: Dictionary) -> Variant:
	_set_remote("answer", value.answer.sdp)
	step.emit("answer", "received the answer")
	return true

# ------------------------------------------------------------ polling

func _process(_delta: float) -> void:
	if state == "idle" or state == "closed":
		return
	_poll_socket()
	if _rtc:
		_rtc.poll()
		if state == "connecting" and _channel.get_ready_state() == WebRTCDataChannel.STATE_OPEN:
			state = "open"
			_last_heard = Time.get_ticks_msec()
			_bridge.send_event("connect-" + other_key, true)
			step.emit("channel", "data channel open")
			opened.emit()
		if state == "open":
			if _channel.get_ready_state() == WebRTCDataChannel.STATE_CLOSED:
				close("the opponent disconnected")
				return
			while _channel.get_available_packet_count() > 0:
				_last_heard = Time.get_ticks_msec()
				_deliver(JSON.parse_string(_channel.get_packet().get_string_from_utf8()))
			var now := Time.get_ticks_msec()
			if now - _last_heard > GONE_AFTER:
				close("the opponent stopped responding")
				return
			if now - _last_sent > ALIVE_EVERY:
				send({"t": "alive"})

func _poll_socket() -> void:
	if _retry_at > 0:
		if Time.get_ticks_msec() >= _retry_at:
			_retry_at = 0
			_connect()
		return
	_socket.poll()
	match _socket.get_ready_state():
		WebSocketPeer.STATE_OPEN:
			if not _socket_open:
				_socket_open = true
				step.emit("signaling", "connected to the game coordinator")
			while _socket.get_available_packet_count() > 0:
				_bridge.handle(JSON.parse_string(_socket.get_packet().get_string_from_utf8()))
		WebSocketPeer.STATE_CLOSED:
			# The coordinator closes the socket once the peers are connected.
			# Before that, the room may not exist there yet (the relay's
			# webhook can arrive after the room completes for us): retry.
			if state == "open" or state == "closed":
				return
			if _attempts < 20 and state == "signaling":
				step.emit("signaling", "waiting for the game coordinator (%s)" % _socket.get_close_reason())
				_retry_at = Time.get_ticks_msec() + 500
			elif state != "connecting":
				close("signaling failed: %s" % _socket.get_close_reason())

func _deliver(message: Variant) -> void:
	if not message is Dictionary:
		return
	match message.get("t"):
		"ping":
			send({"t": "pong", "n": message.get("n")})
		"alive":
			pass
		"leave":
			close("the opponent left the match")
		_:
			_queue(str(message.get("t"))).append(message)

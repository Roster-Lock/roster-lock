# MessageBridge over a loopback wire, headless:
#   godot --headless --path game --script res://tests/message_bridge_test.gd
extends SceneTree

var failures := 0
var _wires: Array = []   # each pair's ends, cleared at the end to break the test's own cycles

func check(condition: bool, what: String) -> void:
	if not condition:
		failures += 1
		printerr("FAILED: ", what)

# Two bridges joined by a JSON round trip, delivered on a later frame like a socket.
func pair() -> Array[MessageBridge]:
	var ends: Array[MessageBridge] = []
	var a := MessageBridge.new(func(m: Dictionary) -> void: _deliver.call_deferred(ends, 1, JSON.stringify(m)))
	var b := MessageBridge.new(func(m: Dictionary) -> void: _deliver.call_deferred(ends, 0, JSON.stringify(m)))
	ends.append_array([a, b])
	_wires.append(ends)
	return ends

func _deliver(ends: Array[MessageBridge], to: int, text: String) -> void:
	ends[to].handle(JSON.parse_string(text))

func frames(n := 3) -> void:
	for i in n:
		await process_frame

func _initialize() -> void:
	_run.call_deferred()

func _run() -> void:
	await events()
	await requests()
	await streams()
	await bridges()
	await teardown()
	check(MessageBridge.cast_message({"messageType": "response", "id": "x", "valueType": "nope", "value": 1}).has("invalid"), "bad valueType rejected")
	check(MessageBridge.cast_message([]).has("invalid"), "non-object rejected")
	check(not MessageBridge.cast_message({"messageType": "event", "path": "p", "value": null}).has("invalid"), "null value is a value")
	for ends: Array in _wires:
		ends.clear()
	_wires.clear()
	print("message bridge: %s" % ("ok" if failures == 0 else "%d failed" % failures))
	quit(1 if failures else 0)

func events() -> void:
	var p := pair()
	var got := []
	var off := p[1].on_event("ping", func(v: Variant) -> void: got.append(["first", v]))
	p[1].on_event("ping", func(v: Variant) -> void: got.append(["second", v]))
	var signalled := []
	p[1].event_received.connect(func(path: String, v: Variant) -> void: signalled.append(path))
	p[0].send_event("ping", 1)
	await frames()
	check(got == [["first", 1.0], ["second", 1.0]], "event listeners in order: %s" % [got])
	check(signalled == ["ping"], "event_received signal")
	off.call()
	got.clear()
	p[0].send_event("ping", 2)
	await frames()
	check(got == [["second", 2.0]], "unsubscribed listener not called: %s" % [got])

func requests() -> void:
	var p := pair()
	p[1].on_request("add", func(v: Dictionary) -> Variant: return v.a + v.b)
	p[1].on_request("slow", func(v: Variant) -> Variant:
		await process_frame
		return "late %s" % v)
	p[1].on_request("fail", func(_v: Variant) -> Variant: return MessageBridge.error("nope"))
	p[0].on_request("echo", func(v: Variant) -> Variant: return v)
	check(await p[0].send_request("add", {"a": 2, "b": 3}) == 5, "request result")
	check(await p[0].send_request("slow", "x") == "late x", "awaiting handler")
	var err: Variant = await p[0].send_request("fail", null)
	check(err is MessageBridge.BridgeError and err.message == "nope", "error response")
	err = await p[0].send_request("missing", null)
	check(MessageBridge.is_error(err) and "missing" in err.message, "no listener is an error")
	check(await p[1].send_request("echo", [1, "two"]) == [1.0, "two"], "requests both ways")

func streams() -> void:
	var p := pair()
	var server_got := []
	var server_ended := [false]
	# Held in an array cleared at the end: a lambda connected to a stream's
	# own signal that captures the stream would keep it alive forever.
	var server_stream := [null]
	p[1].on_stream("chat", func(s: BridgeStream) -> void:
		server_stream[0] = s
		s.data_received.connect(func(v: Variant) -> void:
			server_got.append(v)
			server_stream[0].send_data("re: %s" % v))
		s.ended.connect(func() -> void: server_ended[0] = true))
	var stream := p[0].send_stream("chat")
	var client_got := []
	stream.data_received.connect(func(v: Variant) -> void: client_got.append(v))
	check(stream.state == "setup", "starts in setup")
	check(await stream.wait_for_open(), "stream opens")
	stream.send_data("hi")
	await frames()
	check(server_got == ["hi"] and client_got == ["re: hi"], "stream data both ways: %s %s" % [server_got, client_got])
	stream.send_end()
	await frames()
	check(stream.state == "closed" and server_ended[0], "stream end reaches the other side")
	server_stream[0] = null
	var refused := p[0].send_stream("nowhere")
	check(not await refused.wait_for_open() and refused.state == "failed", "stream to no listener fails")

func bridges() -> void:
	var p := pair()
	var server_session: Array = [null]
	p[1].on_bridge("room", func(s: BridgedSession) -> void:
		server_session[0] = s
		s.on_request("whoami", func(_v: Variant) -> Variant: return "server"))
	var session := p[0].send_bridge("room")
	session.on_request("whoami", func(_v: Variant) -> Variant: return "client")
	check(await session.wait_for_open(), "bridge opens")
	check(await session.send_request("whoami", null) == "server", "request inside a bridge")
	check(await server_session[0].send_request("whoami", null) == "client", "request back inside a bridge")
	check(not p[1]._request_listeners.has("whoami"), "bridge listeners stay inside the bridge")
	session.send_end()
	await frames()
	check(session.is_destroyed() and server_session[0].is_destroyed(), "ending the bridge destroys both sessions")

func teardown() -> void:
	var p := pair()
	p[1].on_request("never", func(_v: Variant) -> Variant:
		await create_timer(0.05).timeout
		return true)
	var result := [null]
	var waiting := func() -> void: result[0] = await p[0].send_request("never", null)
	waiting.call()
	await frames()
	p[0].destroy()
	check(result[0] is MessageBridge.BridgeError and result[0].message == "Bridge destroyed", "destroy fails pending requests")
	await create_timer(0.1).timeout  # let the handler finish (its answer is dropped)

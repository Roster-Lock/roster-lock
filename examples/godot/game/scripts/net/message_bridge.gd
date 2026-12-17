# The request/response/event/stream framing Roster Lock services speak over
# a WebSocket or postMessage - a port of core/utils/src/MessageBridge.
#
#   {messageType: "event", path, value}
#   {messageType: "request", id, path, value}
#     -> {messageType: "response", id, valueType: "result" | "error", value}
#   {messageType: "stream-attempt", id, path}
#     -> {messageType: "stream-response", id, value: "start" | "error"}
#   {messageType: "stream-data", id, value}, {messageType: "stream-end", id}
#
# A "bridge" is a nested MessageBridge carried over a stream (BridgedSession).
#
# GDScript has no exceptions, so failures are BridgeError values: a request
# handler returns one to answer with an error, and send_request() resolves to
# one when the other side answered with an error (or the bridge went away).
class_name MessageBridge
extends RefCounted

# Every event, whether or not a listener is registered for its path.
signal event_received(path: String, value: Variant)
signal destroyed

class BridgeError extends RefCounted:
	var message: String
	func _init(error_message: String) -> void:
		message = error_message
	func _to_string() -> String:
		return "BridgeError(%s)" % message

class _Pending extends RefCounted:
	signal settled
	var done := false
	var value: Variant
	func settle(result: Variant) -> void:
		if done:
			return
		done = true
		value = result
		settled.emit()

static var _id_counter := 0

var debug := false
var _send: Callable
var _destroyed := false
var _event_listeners := {}      # path -> Array[Callable]
var _request_listeners := {}    # path -> Callable
var _stream_listeners := {}     # path -> Callable
var _pending_requests := {}     # id -> _Pending
var _pending_streams := {}      # id -> BridgeStream
var _active_streams := {}       # id -> BridgeStream

# send(message: Dictionary) puts a message on the wire (JSON-encode it there).
func _init(send: Callable, debug_enabled := false) -> void:
	_send = send
	debug = debug_enabled

static func error(message: String) -> BridgeError:
	return BridgeError.new(message)

static func is_error(value: Variant) -> bool:
	return value is BridgeError

func is_destroyed() -> bool:
	return _destroyed

# ------------------------------------------------------------ incoming

# Feed every message received from the other side (already JSON-decoded).
func handle(raw: Variant) -> void:
	var message := cast_message(raw)
	if message.has("invalid"):
		_log("invalid message: %s" % message.invalid)
		return
	match message.messageType:
		"event":
			_handle_event(message)
		"request":
			_handle_request(message)
		"response":
			_handle_response(message)
		"stream-attempt":
			_handle_stream_attempt(message)
		"stream-response":
			_handle_stream_response(message)
		"stream-data":
			var stream: BridgeStream = _active_streams.get(message.id)
			if stream == null:
				_log("no active stream for %s" % message.id)
				return
			stream.data_received.emit(message.value)
		"stream-end":
			var stream: BridgeStream = _active_streams.get(message.id)
			if stream == null:
				_log("no active stream for %s" % message.id)
				return
			_active_streams.erase(message.id)
			stream._end()

func _handle_event(message: Dictionary) -> void:
	event_received.emit(message.path, message.value)
	var listeners: Array = _event_listeners.get(message.path, []).duplicate()
	if listeners.is_empty():
		_log("no event listener at %s" % message.path)
		return
	# One after another, each finishing (awaits included) before the next.
	for listener: Callable in listeners:
		if listener.is_valid():
			await listener.call(message.value)

func _handle_request(message: Dictionary) -> void:
	var handler: Variant = _request_listeners.get(message.path)
	if handler == null:
		_respond(message.id, BridgeError.new("no request listener at %s" % message.path))
		return
	_respond(message.id, await (handler as Callable).call(message.value))

func _respond(id: String, result: Variant) -> void:
	if _destroyed:
		return
	if result is BridgeError:
		_send.call({"messageType": "response", "id": id, "valueType": "error", "value": result.message})
	else:
		_send.call({"messageType": "response", "id": id, "valueType": "result", "value": result})

func _handle_response(message: Dictionary) -> void:
	var pending: _Pending = _pending_requests.get(message.id)
	if pending == null:
		_log("no pending request for %s" % message.id)
		return
	_pending_requests.erase(message.id)
	if message.valueType == "error":
		pending.settle(BridgeError.new(message.value if message.value is String else str(message.value)))
	else:
		pending.settle(message.value)

func _handle_stream_attempt(message: Dictionary) -> void:
	var id: String = message.id
	var handler: Variant = _stream_listeners.get(message.path)
	if _active_streams.has(id) or handler == null:
		_log("duplicate stream id %s" % id if _active_streams.has(id) else "no stream listener at %s" % message.path)
		_send.call({"messageType": "stream-response", "id": id, "value": "error"})
		return
	var stream := _create_stream(id)
	# The handler runs first so it can connect data_received/ended before the
	# other side is told it may send. A coroutine handler isn't waited for.
	(handler as Callable).call(stream)
	stream.state = "active"
	_active_streams[id] = stream
	_send.call({"messageType": "stream-response", "id": id, "value": "start"})

func _handle_stream_response(message: Dictionary) -> void:
	var stream: BridgeStream = _pending_streams.get(message.id)
	if stream == null:
		_log("no pending stream for %s" % message.id)
		return
	_pending_streams.erase(message.id)
	if _active_streams.has(message.id):
		_log("duplicate stream id %s" % message.id)
		stream._settle_open(false)
		return
	if message.value == "error":
		stream._settle_open(false)
		return
	_active_streams[message.id] = stream
	stream._settle_open(true)

# ------------------------------------------------------------ outgoing

func send_event(path: String, value: Variant) -> void:
	if _refuse("send_event"):
		return
	_send.call({"messageType": "event", "path": path, "value": value})

# Resolves to the response value, or a BridgeError. Always await it.
func send_request(path: String, value: Variant) -> Variant:
	if _refuse("send_request"):
		return BridgeError.new("Bridge destroyed")
	var id := unique_id()
	var pending := _Pending.new()
	_pending_requests[id] = pending
	_send.call({"messageType": "request", "id": id, "path": path, "value": value})
	if not pending.done:
		await pending.settled
	return pending.value

# Opens a stream to the other side's on_stream(path). Connect its signals,
# then `if await stream.wait_for_open():` before sending on it.
func send_stream(path: String) -> BridgeStream:
	var id := unique_id()
	var stream := _create_stream(id)
	if _refuse("send_stream"):
		stream._settle_open(false)
		return stream
	_pending_streams[id] = stream
	# Deferred, like the TS version, so the caller can connect first.
	(func() -> void:
		if not _destroyed and _pending_streams.has(id):
			_send.call({"messageType": "stream-attempt", "id": id, "path": path})
	).call_deferred()
	return stream

# A MessageBridge nested inside a stream to the other side's on_bridge(path).
func send_bridge(path: String) -> BridgedSession:
	return BridgedSession.new(send_stream(path), debug)

# ------------------------------------------------------------ listeners
# Each returns a Callable that removes the listener again.

func on_event(path: String, listener: Callable) -> Callable:
	if _refuse("on_event"):
		return func() -> void: pass
	if not _event_listeners.has(path):
		_event_listeners[path] = []
	_event_listeners[path].append(listener)
	return func() -> void:
		var listeners: Array = _event_listeners.get(path, [])
		listeners.erase(listener)
		if listeners.is_empty():
			_event_listeners.erase(path)

# handler(value) returns the result (or a BridgeError) and may await.
func on_request(path: String, handler: Callable) -> Callable:
	return _listen(_request_listeners, path, handler, "on_request")

# handler(stream: BridgeStream) connects to the stream's signals.
func on_stream(path: String, handler: Callable) -> Callable:
	return _listen(_stream_listeners, path, handler, "on_stream")

# handler(session: BridgedSession) registers its own listeners on the session.
func on_bridge(path: String, handler: Callable) -> Callable:
	var bridge_debug := debug
	return on_stream(path, func(stream: BridgeStream) -> void:
		handler.call(BridgedSession.new(stream, bridge_debug)))

func _listen(listeners: Dictionary, path: String, handler: Callable, what: String) -> Callable:
	if _refuse(what):
		return func() -> void: pass
	if listeners.has(path):
		push_error("MessageBridge.%s: duplicate path %s" % [what, path])
		return func() -> void: pass
	listeners[path] = handler
	return func() -> void:
		if listeners.get(path) == handler:
			listeners.erase(path)

# ------------------------------------------------------------ teardown

# Fails pending requests and streams and ends the active streams.
func destroy() -> void:
	if _destroyed:
		return
	_destroyed = true
	var pending_requests := _pending_requests
	var pending_streams := _pending_streams
	var active_streams := _active_streams
	_pending_requests = {}
	_pending_streams = {}
	_active_streams = {}
	for pending: _Pending in pending_requests.values():
		pending.settle(BridgeError.new("Bridge destroyed"))
	for stream: BridgeStream in pending_streams.values():
		stream._settle_open(false)
	for stream: BridgeStream in active_streams.values():
		stream._end()
	destroyed.emit()

# Dropped without destroy(): still end the streams, which releases the
# sessions they keep alive.
func _notification(what: int) -> void:
	if what == NOTIFICATION_PREDELETE and not _destroyed:
		_destroyed = true
		for stream: BridgeStream in _pending_streams.values():
			stream._settle_open(false)
		for stream: BridgeStream in _active_streams.values():
			stream._end()

# ------------------------------------------------------------ helpers

# The stream reaches back through a weakref, so the bridge isn't kept alive
# by its own streams.
func _create_stream(id: String) -> BridgeStream:
	var stream := BridgeStream.new()
	stream._bridge = weakref(self)
	stream._id = id
	return stream

func _stream_send(id: String, value: Variant) -> void:
	if not _active_streams.has(id):
		push_error("MessageBridge: stream %s isn't active" % id)
		return
	_send.call({"messageType": "stream-data", "id": id, "value": value})

func _stream_end(id: String) -> void:
	if not _active_streams.has(id):
		push_error("MessageBridge: stream %s isn't active" % id)
		return
	_active_streams.erase(id)
	_send.call({"messageType": "stream-end", "id": id})

func _refuse(what: String) -> bool:
	if _destroyed:
		push_error("MessageBridge.%s: bridge destroyed" % what)
	return _destroyed

func _log(text: String) -> void:
	if debug:
		printerr("MessageBridge: ", text)

static func unique_id() -> String:
	_id_counter += 1
	return "%08x-%08x-%08x" % [Time.get_ticks_usec() & 0xffffffff, _id_counter & 0xffffffff, randi()]

# Validates a decoded message like the TS castMessage. Returns the cleaned
# message, or {"invalid": reason}.
static func cast_message(message: Variant) -> Dictionary:
	if not message is Dictionary:
		return {"invalid": "expecting a complex type"}
	var type: Variant = message.get("messageType")
	if not type is String:
		return {"invalid": "expecting a message type"}
	var needs: Array
	match type:
		"event": needs = ["path", "value"]
		"request": needs = ["id", "path", "value"]
		"response": needs = ["id", "valueType", "value"]
		"stream-attempt": needs = ["id", "path"]
		"stream-response", "stream-data": needs = ["id", "value"]
		"stream-end": needs = ["id"]
		_: return {"invalid": "invalid message type"}
	var out := {"messageType": type}
	for key: String in needs:
		if not message.has(key):
			return {"invalid": "expecting %s" % key}
		if key in ["id", "path", "valueType"] and not message[key] is String:
			return {"invalid": "expecting %s to be a string" % key}
		out[key] = message[key]
	if type == "response" and not out.valueType in ["result", "error"]:
		return {"invalid": "invalid value type"}
	if type == "stream-response" and not out.value in ["start", "error"]:
		return {"invalid": "expecting a value as \"start\" or \"error\""}
	return out

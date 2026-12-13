# The request/response/event framing Roster Lock services speak over a
# WebSocket (core/utils MessageBridge): {messageType: "event", path, value},
# {messageType: "request", id, path, value} answered by {messageType:
# "response", id, valueType: "result" | "error", value}. This side only
# answers requests and sends events - all the game coordinator needs.
class_name MessageBridge
extends RefCounted

signal event_received(path: String, value: Variant)

var _send: Callable
var _handlers := {}

func _init(send: Callable) -> void:
	_send = send

# handler(value) returns the result, may await, and reports an error by
# returning {"error": "..."}.
func on_request(path: String, handler: Callable) -> void:
	_handlers[path] = handler

func send_event(path: String, value: Variant) -> void:
	_send.call({"messageType": "event", "path": path, "value": value})

func handle(message: Variant) -> void:
	if not message is Dictionary:
		return
	match message.get("messageType"):
		"event":
			event_received.emit(message.get("path", ""), message.get("value"))
		"request":
			_answer(message)

func _answer(message: Dictionary) -> void:
	var handler: Variant = _handlers.get(message.get("path", ""))
	if handler == null:
		_send.call({"messageType": "response", "id": message.id, "valueType": "error",
			"value": "no handler for %s" % message.get("path")})
		return
	var result: Variant = await (handler as Callable).call(message.get("value"))
	if result is Dictionary and result.has("error"):
		_send.call({"messageType": "response", "id": message.id, "valueType": "error", "value": result.error})
	else:
		_send.call({"messageType": "response", "id": message.id, "valueType": "result", "value": result})

# One stream of a MessageBridge (send_stream / on_stream) - the TS
# SimpleStream and StreamRequest in one. A stream from send_stream() starts in
# "setup": wait_for_open() before sending. One handed to an on_stream()
# handler is already open.
class_name BridgeStream
extends RefCounted

signal data_received(value: Variant)
signal ended
signal open_settled(ok: bool)

var state := "setup"   # setup, failed, active, closed

var _bridge: WeakRef   # the MessageBridge this stream belongs to
var _id := ""
# A BridgedSession over this stream, kept alive while the stream is.
var _session: RefCounted

# True once open, false if the other side refused (or the bridge went away).
func wait_for_open() -> bool:
	if state == "setup":
		return await open_settled
	return state != "failed"

func send_data(value: Variant) -> bool:
	if not _can("send on"):
		return false
	var bridge: MessageBridge = _bridge.get_ref() if _bridge else null
	if bridge == null:
		push_error("BridgeStream: its bridge is gone")
		return false
	bridge._stream_send(_id, value)
	return true

func send_end() -> void:
	if not _can("end"):
		return
	var bridge: MessageBridge = _bridge.get_ref() if _bridge else null
	if bridge:
		bridge._stream_end(_id)
	_end()

func _can(what: String) -> bool:
	if state == "active":
		return true
	push_error("BridgeStream: cannot %s a stream that is %s" % [what, state])
	return false

func _settle_open(ok: bool) -> void:
	if state != "setup":
		return
	state = "active" if ok else "failed"
	open_settled.emit(ok)
	if not ok:
		_session = null

func _end() -> void:
	if state == "active":
		state = "closed"
	ended.emit()
	_session = null

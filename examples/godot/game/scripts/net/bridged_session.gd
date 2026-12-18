# A MessageBridge carried over a BridgeStream - what send_bridge() returns
# and on_bridge() handlers receive (the TS BridgedSession and BridgeRequest).
# Ending the stream from either side destroys it.
class_name BridgedSession
extends MessageBridge

var stream: BridgeStream

func _init(bridge_stream: BridgeStream, debug_enabled := false) -> void:
	super(func(message: Dictionary) -> void: bridge_stream.send_data(message), debug_enabled)
	stream = bridge_stream
	# Signal connections don't hold a reference: the stream keeps the session
	# alive until it ends, so an on_bridge() handler needn't store it.
	if stream.state == "setup" or stream.state == "active":
		stream._session = self
	stream.data_received.connect(handle)
	stream.ended.connect(destroy)
	if stream.state == "setup":
		stream.open_settled.connect(_on_open_settled)
	elif stream.state == "failed":
		destroy()

func _on_open_settled(ok: bool) -> void:
	if not ok:
		destroy()

# For a session from send_bridge(): true once the other side accepted it.
func wait_for_open() -> bool:
	return await stream.wait_for_open()

func send_end() -> void:
	stream.send_end()

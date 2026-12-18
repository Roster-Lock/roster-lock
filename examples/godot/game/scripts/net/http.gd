# JSON over HTTP with an HTTPRequest node: await Http.json(self, ...).
class_name Http

# {ok, code, data, error}
static func json(owner: Node, method: int, url: String, body: Variant = null) -> Dictionary:
	var request := HTTPRequest.new()
	owner.add_child(request)
	var text := "" if body == null else JSON.stringify(body)
	var error := request.request(url, ["Content-Type: application/json"], method, text)
	if error != OK:
		request.queue_free()
		return {"ok": false, "code": 0, "data": null, "error": "%s: %s" % [url, error_string(error)]}
	var response: Array = await request.request_completed
	request.queue_free()
	var reply: String = (response[3] as PackedByteArray).get_string_from_utf8()
	var data: Variant = JSON.parse_string(reply) if reply != "" else null
	var ok: bool = response[0] == HTTPRequest.RESULT_SUCCESS and response[1] >= 200 and response[1] < 300
	var error_text := ""
	if not ok:
		error_text = "couldn't reach %s" % url if response[0] != HTTPRequest.RESULT_SUCCESS else "%s: %d %s" % [url, response[1], reply]
	return {"ok": ok, "code": response[1], "data": data, "error": error_text}

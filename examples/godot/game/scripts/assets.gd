# Loads a piece's files - pieces are data (glTF, JSON, WAV), never code.
class_name PieceAssets

# The absolute path of a piece's file for one asset, or "".
static func file(lock: Dictionary, piece_type: String, piece_id: String, asset: String) -> String:
	var where: Variant = Game.pieces.locate(lock, piece_type, piece_id)
	if where == null:
		return ""
	var files: PackedStringArray = Game.pieces.asset_files(lock, piece_type, piece_id, asset)
	return "" if files.is_empty() else (where.folder as String).path_join(files[0])

static func read_json(path: String) -> Variant:
	return JSON.parse_string(FileAccess.get_file_as_string(path)) if path != "" else null

static func sound(path: String) -> AudioStream:
	return AudioStreamWAV.load_from_file(path) if path != "" else null

static func model(path: String) -> Node3D:
	if path == "":
		return null
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	if document.append_from_file(path, state) != OK:
		push_error("couldn't load %s" % path)
		return null
	return document.generate_scene(state)

# A piece's picture from the lock (humanInfo.image, a "data:image/<type>;
# base64,..." URI) - there before the piece is downloaded. null if none.
static func portrait(piece: Dictionary) -> Texture2D:
	var uri: String = piece.humanInfo.get("image", "")
	var comma := uri.find(",")
	if not uri.begins_with("data:image/") or comma < 0:
		return null
	var bytes := Marshalls.base64_to_raw(uri.substr(comma + 1))
	var image := Image.new()
	var error := ERR_FILE_UNRECOGNIZED
	if uri.begins_with("data:image/png"):
		error = image.load_png_from_buffer(bytes)
	elif uri.begins_with("data:image/jpeg"):
		error = image.load_jpg_from_buffer(bytes)
	elif uri.begins_with("data:image/webp"):
		error = image.load_webp_from_buffer(bytes)
	elif uri.begins_with("data:image/svg"):
		error = image.load_svg_from_buffer(bytes)
	return ImageTexture.create_from_image(image) if error == OK else null

# Everything the fight needs from a character piece.
static func character(lock: Dictionary, id: String) -> Dictionary:
	var stats: Dictionary = read_json(file(lock, "character", id, "stats"))
	var skin: Dictionary = read_json(file(lock, "character", id, "skin"))
	var body := model(file(lock, "character", id, "model"))
	if body:
		apply_skin(body, skin)
	return {
		"id": id, "stats": stats, "skin": skin, "model": body,
		"sounds": {
			"select": sound(file(lock, "character", id, "select-sound")),
			"attack": sound(file(lock, "character", id, "attack-sound")),
			"hit": sound(file(lock, "character", id, "hit-sound")),
		},
	}

static func stage(lock: Dictionary, id: String) -> Dictionary:
	return {
		"id": id,
		"info": read_json(file(lock, "stage", id, "info")),
		"model": model(file(lock, "stage", id, "model")),
	}

static func apply_skin(node: Node, skin: Dictionary) -> void:
	var material := StandardMaterial3D.new()
	var albedo: Array = skin.get("albedo", [1, 1, 1, 1])
	material.albedo_color = Color(albedo[0], albedo[1], albedo[2], albedo[3])
	material.metallic = skin.get("metallic", 0.0)
	material.roughness = skin.get("roughness", 0.5)
	if skin.get("transparent", false):
		material.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	_set_material(node, material)

static func _set_material(node: Node, material: Material) -> void:
	if node is MeshInstance3D:
		(node as MeshInstance3D).material_override = material
	for child in node.get_children():
		_set_material(child, material)

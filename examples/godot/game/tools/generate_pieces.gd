# Writes the example's pieces into ../pieces: 7 characters (one shared model,
# seven skins, their stats, a portrait and three sounds each) and 3 stages
# (a model, its info, a preview picture and a select sound each). Everything is
# data - glTF models, JSON and WAV - so a downloaded piece can't run code.
#   godot --headless --path game --script res://tools/generate_pieces.gd
# Output is deterministic for a given Godot version; the pieces are
# committed, so only rerun it to change them (then rebuild the lock).
extends SceneTree

const CHARACTERS := {
	# id: name, skin, stats, voice (Hz)
	"transparent": ["Glass", {"albedo": [0.75, 0.9, 1.0, 0.35], "metallic": 0.0, "roughness": 0.05, "transparent": true},
		{"hp": 80, "speed": 6.5, "attacks": {"wind-up": 26, "normal": 11, "step-in": 13}}, 660.0],
	"black": ["Shadow", {"albedo": [0.06, 0.06, 0.07, 1.0], "metallic": 0.1, "roughness": 0.6},
		{"hp": 100, "speed": 4.5, "attacks": {"wind-up": 32, "normal": 13, "step-in": 15}}, 180.0],
	"blue": ["Tide", {"albedo": [0.15, 0.35, 0.95, 1.0], "metallic": 0.0, "roughness": 0.5},
		{"hp": 110, "speed": 5.0, "attacks": {"wind-up": 27, "normal": 11, "step-in": 13}}, 330.0],
	"red": ["Ember", {"albedo": [0.9, 0.12, 0.1, 1.0], "metallic": 0.0, "roughness": 0.5},
		{"hp": 90, "speed": 5.5, "attacks": {"wind-up": 34, "normal": 14, "step-in": 16}}, 392.0],
	"yellow": ["Spark", {"albedo": [0.98, 0.85, 0.1, 1.0], "metallic": 0.0, "roughness": 0.45},
		{"hp": 85, "speed": 6.0, "attacks": {"wind-up": 28, "normal": 12, "step-in": 14}}, 523.0],
	"white": ["Frost", {"albedo": [0.95, 0.95, 0.97, 1.0], "metallic": 0.0, "roughness": 0.7},
		{"hp": 120, "speed": 4.0, "attacks": {"wind-up": 25, "normal": 10, "step-in": 12}}, 262.0],
	"metal": ["Chrome", {"albedo": [0.8, 0.8, 0.85, 1.0], "metallic": 1.0, "roughness": 0.15},
		{"hp": 140, "speed": 3.5, "attacks": {"wind-up": 30, "normal": 12, "step-in": 14}}, 131.0],
}

const STAGES := {
	# id: name, description
	"training": ["Training Grounds", "A dirt yard with a sparring mat, practice dummies and a fence."],
	"city-street": ["City Street", "The middle of a road at dusk, between tower blocks and street lamps."],
	"forest": ["Forest Clearing", "A grassy clearing ringed by pines and mossy rocks."],
}

const RATE := 22050
var out_dir: String

func _initialize() -> void:
	out_dir = ProjectSettings.globalize_path("res://").path_join("../pieces").simplify_path()
	for id in CHARACTERS:
		write_character(id, CHARACTERS[id])
	for id in STAGES:
		write_stage(id, STAGES[id])
	print("pieces written to ", out_dir)
	quit(0)

# ------------------------------------------------------------ characters

func write_character(id: String, info: Array) -> void:
	var dir := out_dir.path_join("character").path_join(id)
	DirAccess.make_dir_recursive_absolute(dir)
	write_glb(fighter_model(), dir.path_join("model.glb"))
	write_json(dir.path_join("skin.json"), info[1])
	profile_image(info[1]).save_png(dir.path_join("profile.png"))
	var stats: Dictionary = info[2]
	write_json(dir.path_join("stats.json"), {
		"name": info[0], "hp": stats.hp, "speed": stats.speed,
		"attacks": {
			"wind-up": {"damage": stats.attacks["wind-up"]},
			"normal": {"damage": stats.attacks["normal"]},
			"step-in": {"damage": stats.attacks["step-in"]},
		},
	})
	var voice: float = info[3]
	write_wav(dir.path_join("select.wav"), select_sound(voice))
	write_wav(dir.path_join("attack.wav"), attack_sound(voice, id.hash()))
	write_wav(dir.path_join("hit.wav"), hit_sound(voice, id.hash() + 1))

# One model for every character, mid-grey so it shows up in any model viewer
# (the game tints it with the character's skin): a body built from capsules
# and spheres, facing +Z, feet at y = 0.
func fighter_model() -> Node3D:
	var root := Node3D.new()
	root.name = "Fighter"
	var white := StandardMaterial3D.new()
	white.albedo_color = Color(0.6, 0.6, 0.64)
	white.roughness = 0.6
	add_part(root, "Torso", capsule(0.32, 0.9), Vector3(0, 1.15, 0), white)
	add_part(root, "Head", sphere(0.22), Vector3(0, 1.82, 0), white)
	add_part(root, "LeftLeg", capsule(0.13, 0.8), Vector3(-0.15, 0.42, 0), white)
	add_part(root, "RightLeg", capsule(0.13, 0.8), Vector3(0.15, 0.42, 0), white)
	add_part(root, "LeftArm", capsule(0.1, 0.65), Vector3(-0.42, 1.2, 0.12), white, Vector3(deg_to_rad(-60), 0, 0))
	add_part(root, "RightArm", capsule(0.1, 0.65), Vector3(0.42, 1.2, 0.12), white, Vector3(deg_to_rad(-60), 0, 0))
	add_part(root, "LeftFist", sphere(0.12), Vector3(-0.42, 1.38, 0.42), white)
	add_part(root, "RightFist", sphere(0.12), Vector3(0.42, 1.38, 0.42), white)
	return root

# A head-and-shoulders portrait in the character's skin, lit from the upper
# left with a rim light, on a backdrop that contrasts with the skin (light
# behind dark skins); see-through skins get stripes behind them to show it.
func profile_image(skin: Dictionary) -> Image:
	const SIZE := 160
	var albedo: Array = skin.albedo
	var tint := Color(albedo[0], albedo[1], albedo[2])
	var opacity: float = albedo[3]
	var metallic: float = skin.get("metallic", 0.0)
	var image := Image.create_empty(SIZE, SIZE, false, Image.FORMAT_RGBA8)
	var light := Vector3(-0.5, -0.6, 0.65).normalized()
	var dark_skin := tint.get_luminance() < 0.25
	for y in SIZE:
		for x in SIZE:
			var t := float(y) / SIZE
			var backdrop: Color
			if dark_skin:
				backdrop = Color(0.75, 0.78, 0.85).darkened(0.25 * t)
			else:
				backdrop = tint.darkened(0.55 + 0.3 * t).lerp(Color(0.12, 0.13, 0.18), 0.45)
			if opacity < 1.0 and (x + y) / 12 % 2 == 0:
				backdrop = backdrop.lightened(0.25)
			var color := backdrop
			# Head (a sphere), shoulders (a squashed sphere cut off at the bottom).
			var shape := _portrait_normal(x, y)
			if shape != Vector3.ZERO:
				var diffuse := maxf(0.0, shape.dot(light))
				var lit := tint * (0.35 + 0.75 * diffuse)
				var reflected := (2.0 * shape.dot(light) * shape - light).normalized()
				var specular := pow(maxf(0.0, reflected.z), 24.0) * (0.25 + 0.9 * metallic)
				lit = lit.lightened(specular)
				color = backdrop.lerp(lit, opacity) if opacity < 1.0 else lit
				# Rim light: edges catch the light, so dark skins keep a silhouette.
				color = color.lightened((0.7 if opacity < 1.0 else 0.35) * pow(1.0 - shape.z, 4.0))
			# A thin frame.
			if x < 3 or y < 3 or x >= SIZE - 3 or y >= SIZE - 3:
				color = tint.lightened(0.3)
			color.a = 1.0
			image.set_pixel(x, y, color)
	return image

# The surface normal of the portrait's shapes at a pixel, or zero outside them.
func _portrait_normal(x: int, y: int) -> Vector3:
	var head := Vector2(x - 80, y - 54) / 30.0
	if head.length() < 1.0:
		return Vector3(head.x, head.y, sqrt(1.0 - head.length_squared()))
	# The neck: a short cylinder joining head and shoulders.
	var across := (x - 80) / 12.0
	if absf(across) < 1.0 and y >= 78 and y <= 106:
		return Vector3(across, 0.0, sqrt(1.0 - across * across))
	var body := Vector2((x - 80) / 64.0, (y - 156) / 56.0)
	if body.length() < 1.0:
		return Vector3(body.x, body.y, sqrt(1.0 - body.length_squared())).normalized()
	return Vector3.ZERO

# ------------------------------------------------------------ stages

func write_stage(id: String, about: Array) -> void:
	var dir := out_dir.path_join("stage").path_join(id)
	DirAccess.make_dir_recursive_absolute(dir)
	var rng := RandomNumberGenerator.new()
	rng.seed = id.hash()
	var root := Node3D.new()
	root.name = "Stage"
	var info := {"name": about[0], "description": about[1], "spawns": [[0, 0, -1.6], [0, 0, 1.6]], "camera": {"position": [5.5, 3.2, 0], "look_at": [0, 1.1, 0]}}
	match id:
		"training":
			add_part(root, "Ground", box(Vector3(14, 0.2, 14)), Vector3(0, -0.1, 0), color(0.55, 0.5, 0.42))
			add_part(root, "Mat", box(Vector3(6, 0.05, 6)), Vector3(0, 0.02, 0), color(0.2, 0.3, 0.6))
			for i in 4:
				var x := -5.0 + i * 3.3
				add_part(root, "DummyBody%d" % i, cylinder(0.25, 0.25, 1.3), Vector3(x, 0.65, -5), color(0.65, 0.45, 0.25))
				add_part(root, "DummyHead%d" % i, sphere(0.22), Vector3(x, 1.5, -5), color(0.65, 0.45, 0.25))
			for i in 7:
				add_part(root, "Fence%d" % i, box(Vector3(2, 1, 0.1)), Vector3(-6 + i * 2, 0.5, 7), color(0.45, 0.3, 0.2))
			info.sky = [0.55, 0.7, 0.9]
		"city-street":
			add_part(root, "Road", box(Vector3(30, 0.2, 8)), Vector3(0, -0.1, 0), color(0.18, 0.18, 0.2))
			for side in [-1, 1]:
				add_part(root, "Sidewalk%d" % side, box(Vector3(30, 0.3, 3)), Vector3(0, 0.05, side * 5.5), color(0.6, 0.6, 0.6))
				for i in 6:
					var height := rng.randf_range(4.0, 14.0)
					var shade := rng.randf_range(0.3, 0.75)
					add_part(root, "Building%d_%d" % [side, i], box(Vector3(4.2, height, 4)),
						Vector3(-12.5 + i * 5, height / 2, side * 9.2), color(shade, shade * 0.9, shade * 0.8))
				for i in 4:
					add_part(root, "Lamp%d_%d" % [side, i], cylinder(0.06, 0.06, 3.5), Vector3(-9 + i * 6, 1.75, side * 4.3), color(0.25, 0.25, 0.25))
			for i in 8:
				add_part(root, "Lane%d" % i, box(Vector3(1.5, 0.02, 0.15)), Vector3(-13 + i * 3.7, 0.01, 0), color(0.95, 0.9, 0.4))
			info.sky = [0.65, 0.55, 0.5]
		"forest":
			add_part(root, "Ground", box(Vector3(30, 0.2, 30)), Vector3(0, -0.1, 0), color(0.25, 0.45, 0.2))
			for i in 28:
				# Around the clearing, but not between the camera (+X) and the fighters.
				var angle := rng.randf_range(deg_to_rad(40), deg_to_rad(320))
				var distance := rng.randf_range(4.5, 13.0)
				var at := Vector3(cos(angle) * distance, 0, sin(angle) * distance)
				var height := rng.randf_range(2.5, 5.0)
				add_part(root, "Trunk%d" % i, cylinder(0.15, 0.2, height * 0.45), at + Vector3(0, height * 0.225, 0), color(0.4, 0.27, 0.15))
				add_part(root, "Leaves%d" % i, cylinder(0.0, rng.randf_range(0.9, 1.5), height * 0.75),
					at + Vector3(0, height * 0.45 + height * 0.375, 0), color(0.1, rng.randf_range(0.35, 0.5), 0.15))
			for i in 8:
				var angle := rng.randf_range(deg_to_rad(40), deg_to_rad(320))
				add_part(root, "Rock%d" % i, sphere(rng.randf_range(0.25, 0.6)),
					Vector3(cos(angle) * 3.5, 0.1, sin(angle) * 3.5), color(0.45, 0.45, 0.45))
			info.sky = [0.6, 0.75, 0.65]
	write_glb(root, dir.path_join("stage.glb"))
	write_json(dir.path_join("stage.json"), info)
	stage_preview(id, info.sky).save_png(dir.path_join("preview.png"))
	write_wav(dir.path_join("select.wav"), stage_sound(id))

# A painted picture of the stage, the same size as a character's portrait: its
# sky over its ground, with the stage's landmarks along the horizon.
func stage_preview(id: String, sky: Array) -> Image:
	const SIZE := 160
	const HORIZON := 92
	var rng := RandomNumberGenerator.new()
	rng.seed = id.hash()
	var image := Image.create_empty(SIZE, SIZE, false, Image.FORMAT_RGBA8)
	var sky_color := Color(sky[0], sky[1], sky[2])
	for y in HORIZON:
		image.fill_rect(Rect2i(0, y, SIZE, 1), sky_color.lightened(0.35 * (1.0 - float(y) / HORIZON)))
	var frame: Color
	match id:
		"training":
			frame = Color(0.2, 0.3, 0.6)
			_ground(image, HORIZON, Color(0.55, 0.5, 0.42))
			for i in 9:  # the fence
				image.fill_rect(Rect2i(6 + i * 18, HORIZON - 14, 4, 16), Color(0.45, 0.3, 0.2))
			image.fill_rect(Rect2i(0, HORIZON - 11, SIZE, 3), Color(0.45, 0.3, 0.2))
			image.fill_rect(Rect2i(0, HORIZON - 5, SIZE, 3), Color(0.45, 0.3, 0.2))
			for i in 4:  # dummies
				var x := 24 + i * 37
				image.fill_rect(Rect2i(x - 5, HORIZON - 4, 10, 20), Color(0.65, 0.45, 0.25))
				_circle(image, Vector2(x, HORIZON - 9), 6.5, Color(0.7, 0.5, 0.3))
			_quad(image, [Vector2(38, 118), Vector2(122, 118), Vector2(150, 150), Vector2(10, 150)], Color(0.2, 0.3, 0.6))
		"city-street":
			frame = Color(0.95, 0.9, 0.4)
			var x := 0
			while x < SIZE:  # tower blocks, with lit windows
				var width := rng.randi_range(18, 30)
				var height := rng.randi_range(30, 80)
				var shade := rng.randf_range(0.3, 0.6)
				var block := Color(shade, shade * 0.9, shade * 0.8)
				image.fill_rect(Rect2i(x, HORIZON - height, width - 2, height), block)
				for wy in range(HORIZON - height + 5, HORIZON - 6, 9):
					for wx in range(x + 4, x + width - 6, 7):
						if rng.randf() < 0.55:
							image.fill_rect(Rect2i(wx, wy, 3, 4), Color(1.0, 0.85, 0.45))
				x += width
			_ground(image, HORIZON, Color(0.6, 0.6, 0.6))
			_quad(image, [Vector2(0, HORIZON + 10), Vector2(SIZE, HORIZON + 10), Vector2(SIZE, SIZE), Vector2(0, SIZE)], Color(0.18, 0.18, 0.2))
			for i in 4:  # lane markings, closer ones bigger
				var y := HORIZON + 18 + i * i * 4 + i * 6
				var length := 10 + i * 6
				image.fill_rect(Rect2i(80 - length / 2, y, length, 2 + i), Color(0.95, 0.9, 0.4))
			for lamp_x in [14, 146]:
				image.fill_rect(Rect2i(lamp_x - 1, HORIZON - 30, 3, 42), Color(0.25, 0.25, 0.25))
				_circle(image, Vector2(lamp_x, HORIZON - 31), 3.5, Color(1.0, 0.9, 0.6))
		"forest":
			frame = Color(0.1, 0.45, 0.15)
			_ground(image, HORIZON, Color(0.25, 0.45, 0.2))
			var trees := []
			for i in 14:
				trees.append(Vector2(rng.randf_range(0, SIZE), rng.randf_range(0, 1)))
			trees.sort_custom(func(a, b): return a.y < b.y)  # far trees first
			for tree in trees:
				var base: float = HORIZON + 4 + tree.y * 50  # nearer is lower and bigger
				var height: float = 40 + tree.y * 50
				var width: float = height * 0.45
				if tree.y > 0.35 and absf(tree.x - 80) < 34:
					tree.x += 70.0 if tree.x > 80 else -70.0  # keep the clearing open
				image.fill_rect(Rect2i(int(tree.x) - 2, int(base - height * 0.25), 5, int(height * 0.25)), Color(0.4, 0.27, 0.15))
				var leaves := Color(0.1, rng.randf_range(0.35, 0.5), 0.15).darkened(0.3 * (1.0 - tree.y))
				_quad(image, [Vector2(tree.x, base - height), Vector2(tree.x, base - height),
					Vector2(tree.x + width / 2, base - height * 0.2), Vector2(tree.x - width / 2, base - height * 0.2)], leaves)
			for i in 4:
				_circle(image, Vector2(rng.randf_range(50, 110), rng.randf_range(HORIZON + 14, 140)), rng.randf_range(3, 7), Color(0.45, 0.45, 0.45))
	# A thin frame, like the portraits'.
	for side in [Rect2i(0, 0, SIZE, 3), Rect2i(0, SIZE - 3, SIZE, 3), Rect2i(0, 0, 3, SIZE), Rect2i(SIZE - 3, 0, 3, SIZE)]:
		image.fill_rect(side, frame.lightened(0.3))
	return image

# Ground from the horizon down, a little lighter in the distance.
func _ground(image: Image, horizon: int, ground: Color) -> void:
	for y in range(horizon, image.get_height()):
		image.fill_rect(Rect2i(0, y, image.get_width(), 1), ground.lightened(0.15 * (1.0 - float(y - horizon) / (image.get_height() - horizon))))

func _circle(image: Image, center: Vector2, radius: float, fill: Color) -> void:
	for y in range(int(center.y - radius), int(center.y + radius) + 1):
		for x in range(int(center.x - radius), int(center.x + radius) + 1):
			if Vector2(x, y).distance_to(center) <= radius and x >= 0 and y >= 0 and x < image.get_width() and y < image.get_height():
				image.set_pixel(x, y, fill)

# A filled convex quad (top-left, top-right, bottom-right, bottom-left).
func _quad(image: Image, corners: Array, fill: Color) -> void:
	var polygon := PackedVector2Array(corners)
	var top := int(minf(corners[0].y, corners[1].y))
	var bottom := int(maxf(corners[2].y, corners[3].y))
	for y in range(maxi(top, 0), mini(bottom + 1, image.get_height())):
		for x in image.get_width():
			if Geometry2D.is_point_in_polygon(Vector2(x + 0.5, y + 0.5), polygon):
				image.set_pixel(x, y, fill)

# Picking a stage plays its sound: a coach's whistle, a car horn, birdsong.
func stage_sound(id: String) -> PackedFloat32Array:
	var samples := PackedFloat32Array()
	match id:
		"training":
			for blast in [0.12, 0.3]:
				var length := int(RATE * blast)
				for i in length:
					var t := float(i) / RATE
					var envelope := minf(1.0, i / 150.0) * minf(1.0, (length - i) / 300.0)
					samples.append(sin(TAU * (2600.0 + 90.0 * sin(TAU * 32.0 * t)) * t) * 0.35 * envelope)
				samples.append_array(_silence(0.06))
		"city-street":
			for honk in [0.14, 0.32]:
				var length := int(RATE * honk)
				for i in length:
					var t := float(i) / RATE
					var envelope := minf(1.0, i / 120.0) * minf(1.0, (length - i) / 250.0)
					var tone := signf(sin(TAU * 370.0 * t)) * 0.5 + signf(sin(TAU * 466.0 * t)) * 0.5
					samples.append(tone * 0.25 * envelope)
				samples.append_array(_silence(0.07))
		"forest":
			for chirp in [1.0, 1.15, 0.9]:
				var length := int(RATE * 0.09)
				var phase := 0.0
				for i in length:
					var progress := float(i) / length
					phase += TAU * 3200.0 * chirp * (1.0 - 0.35 * progress) / RATE
					samples.append(sin(phase) * 0.4 * sin(PI * progress))
				samples.append_array(_silence(0.05))
	return samples

func _silence(seconds: float) -> PackedFloat32Array:
	var samples := PackedFloat32Array()
	samples.resize(int(RATE * seconds))
	return samples

# ------------------------------------------------------------ helpers

func add_part(parent: Node3D, part_name: String, mesh: Mesh, at: Vector3, material: Material, rotation := Vector3.ZERO) -> void:
	var part := MeshInstance3D.new()
	part.name = part_name
	mesh.surface_set_material(0, material)
	part.mesh = mesh
	part.position = at
	part.rotation = rotation
	parent.add_child(part)
	part.owner = parent

func color(r: float, g: float, b: float) -> StandardMaterial3D:
	var material := StandardMaterial3D.new()
	material.albedo_color = Color(r, g, b)
	material.roughness = 0.85
	return material

func capsule(radius: float, height: float) -> Mesh:
	var mesh := CapsuleMesh.new()
	mesh.radius = radius
	mesh.height = height
	return to_array_mesh(mesh)

func sphere(radius: float) -> Mesh:
	var mesh := SphereMesh.new()
	mesh.radius = radius
	mesh.height = radius * 2
	return to_array_mesh(mesh)

func box(size: Vector3) -> Mesh:
	var mesh := BoxMesh.new()
	mesh.size = size
	return to_array_mesh(mesh)

func cylinder(top: float, bottom: float, height: float) -> Mesh:
	var mesh := CylinderMesh.new()
	mesh.top_radius = top
	mesh.bottom_radius = bottom
	mesh.height = height
	return to_array_mesh(mesh)

# Primitive meshes export as their arrays; an ArrayMesh takes a material per surface.
func to_array_mesh(primitive: PrimitiveMesh) -> ArrayMesh:
	var mesh := ArrayMesh.new()
	mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, primitive.get_mesh_arrays())
	return mesh

func write_glb(root: Node3D, path: String) -> void:
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	var error := document.append_from_scene(root, state)
	if error == OK:
		error = document.write_to_filesystem(state, path)
	if error != OK:
		push_error("couldn't write %s: %s" % [path, error_string(error)])
	root.free()

func write_json(path: String, value: Variant) -> void:
	var file := FileAccess.open(path, FileAccess.WRITE)
	file.store_string(JSON.stringify(value, "  ", false) + "\n")

# ------------------------------------------------------------ sounds

func write_wav(path: String, samples: PackedFloat32Array) -> void:
	var data := PackedByteArray()
	data.resize(samples.size() * 2)
	for i in samples.size():
		data.encode_s16(i * 2, int(clampf(samples[i], -1.0, 1.0) * 32000.0))
	var wav := AudioStreamWAV.new()
	wav.format = AudioStreamWAV.FORMAT_16_BITS
	wav.mix_rate = RATE
	wav.stereo = false
	wav.data = data
	wav.save_to_wav(path)

# A rising three-note chime in the character's voice.
func select_sound(voice: float) -> PackedFloat32Array:
	var samples := PackedFloat32Array()
	for note in [1.0, 1.25, 1.5]:
		var length := int(RATE * 0.11)
		for i in length:
			var t := float(i) / RATE
			var envelope := minf(1.0, i / 200.0) * (1.0 - float(i) / length)
			samples.append(sin(TAU * voice * note * t) * 0.6 * envelope)
	return samples

# A swoosh: filtered noise that rises, with a short grunt.
func attack_sound(voice: float, seed_value: int) -> PackedFloat32Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = seed_value
	var samples := PackedFloat32Array()
	var length := int(RATE * 0.25)
	var smooth := 0.0
	for i in length:
		var t := float(i) / RATE
		var progress := float(i) / length
		smooth = lerpf(smooth, rng.randf_range(-1, 1), 0.1 + progress * 0.4)
		var grunt := sin(TAU * voice * 0.5 * t) * 0.3 * (1.0 - progress)
		samples.append((smooth * 0.8 + grunt) * sin(PI * progress))
	return samples

# A thump: a falling low tone under a burst of noise.
func hit_sound(voice: float, seed_value: int) -> PackedFloat32Array:
	var rng := RandomNumberGenerator.new()
	rng.seed = seed_value
	var samples := PackedFloat32Array()
	var length := int(RATE * 0.2)
	for i in length:
		var t := float(i) / RATE
		var decay := pow(1.0 - float(i) / length, 2.0)
		var tone := sin(TAU * (90.0 + voice * 0.1) * t * (1.0 - t * 2.0))
		samples.append((tone * 0.7 + rng.randf_range(-1, 1) * 0.35) * decay)
	return samples

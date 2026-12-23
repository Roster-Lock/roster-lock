# Small helpers for building screens in code.
class_name UI

static func screen(title: String) -> VBoxContainer:
	var root := VBoxContainer.new()
	root.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT, Control.PRESET_MODE_MINSIZE, 32)
	root.add_theme_constant_override("separation", 14)
	root.add_child(label(title, 34))
	return root

static func label(text: String, size := 18, color := Color.WHITE) -> Label:
	var l := Label.new()
	l.text = text
	l.add_theme_font_size_override("font_size", size)
	l.add_theme_color_override("font_color", color)
	l.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	return l

static func button(text: String, on_press: Callable, size := 20) -> Button:
	var b := Button.new()
	b.text = text
	b.add_theme_font_size_override("font_size", size)
	b.pressed.connect(on_press)
	return b

static func row(children: Array = []) -> HBoxContainer:
	var box := HBoxContainer.new()
	box.add_theme_constant_override("separation", 12)
	for child in children:
		# A row gives a label no width to wrap in - it would wrap every letter.
		if child is Label and child.custom_minimum_size.x == 0:
			child.autowrap_mode = TextServer.AUTOWRAP_OFF
		box.add_child(child)
	return box

static func column(children: Array = []) -> VBoxContainer:
	var box := VBoxContainer.new()
	box.add_theme_constant_override("separation", 8)
	for child in children:
		box.add_child(child)
	return box

# A scrolling grid of piece cards that wraps to the available width, so it
# holds any number of pieces. Each card shows the piece's picture (if the
# lock has one), its name, and whether it's downloaded. on_pick(id) runs on
# a click. Returns {"view": the ScrollContainer, "cards": {id: Button}}.
static func piece_grid(pieces: Array, piece_type: String, on_pick: Callable) -> Dictionary:
	var scroll := ScrollContainer.new()
	scroll.horizontal_scroll_mode = ScrollContainer.SCROLL_MODE_DISABLED
	scroll.size_flags_vertical = Control.SIZE_EXPAND_FILL
	scroll.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	var flow := HFlowContainer.new()
	flow.size_flags_horizontal = Control.SIZE_EXPAND_FILL
	flow.add_theme_constant_override("h_separation", 12)
	flow.add_theme_constant_override("v_separation", 12)
	scroll.add_child(flow)
	var cards := {}
	for piece in pieces:
		var id: String = piece.id
		var downloaded: bool = Game.pieces.is_downloaded(Game.lock, piece_type, id)
		var card := Button.new()
		card.toggle_mode = true
		card.custom_minimum_size = Vector2(150, 176 if piece.humanInfo.has("image") else 72)
		card.text = card_text(piece, "✓ downloaded" if downloaded else "⬇ not yet")
		card.add_theme_font_size_override("font_size", 16)
		card.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
		var picture := PieceAssets.portrait(piece)
		if picture:
			card.icon = picture
			card.expand_icon = true
			card.icon_alignment = HORIZONTAL_ALIGNMENT_CENTER
			card.vertical_icon_alignment = VERTICAL_ALIGNMENT_TOP
		# The picked card gets a gold border.
		var picked := StyleBoxFlat.new()
		picked.bg_color = Color(0.16, 0.17, 0.22)
		picked.border_color = Color(1, 0.82, 0.3)
		picked.set_border_width_all(3)
		picked.set_corner_radius_all(4)
		card.add_theme_stylebox_override("pressed", picked)
		card.add_theme_stylebox_override("hover_pressed", picked)
		card.pressed.connect(on_pick.bind(id))
		cards[id] = card
		flow.add_child(card)
	return {"view": scroll, "cards": cards}

# A card's text: the piece's name over its download state.
static func card_text(piece: Dictionary, state: String) -> String:
	return "%s\n%s" % [piece.humanInfo.name, state]

# Shows one card of a grid as picked.
static func pick_card(cards: Dictionary, id: String) -> void:
	for other in cards:
		cards[other].button_pressed = other == id

static func bar(max_value := 1.0) -> ProgressBar:
	var b := ProgressBar.new()
	b.max_value = max_value
	b.custom_minimum_size = Vector2(240, 18)
	b.show_percentage = false
	return b

static func background(color: Color) -> ColorRect:
	var rect := ColorRect.new()
	rect.color = color
	rect.set_anchors_and_offsets_preset(Control.PRESET_FULL_RECT)
	return rect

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

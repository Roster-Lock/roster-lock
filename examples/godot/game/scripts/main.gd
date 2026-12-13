# Shows one screen at a time; screens call Game.go("name") to move on.
extends Node

var current: Node

func _ready() -> void:
	Game.main = self
	Game.go("boot")

func show_screen(screen: Node) -> void:
	if current:
		current.queue_free()
	current = screen
	add_child(screen)

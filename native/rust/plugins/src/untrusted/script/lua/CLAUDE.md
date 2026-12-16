# Lua script plugin (native)

This host shares its Lua runner (`native/shared/lua/runner/`) with the
TypeScript plugin in `plugins/untrusted/script/lua`. Any change to the runner,
its parts list, or the host contract here must also be made there - see
`native/shared/lua/CLAUDE.md`.

# Engine wrappers

Wrappers expose the Rust room client ([`../rust`](../rust)) to game engines.
They don't reimplement anything: each is a thin layer over the `roster-lock`
crate or `librosterlock`'s C interface, so every engine gets the same
behaviour and the same conformance results.

| Engine | Folder | Over | Status |
|---|---|---|---|
| Godot 4 (GDScript) | [`godot/`](godot/) | the `roster-lock` crate (GDExtension via gdext) | works on desktop; completes rooms on a live relay beside a Rust machine |
| C / C++ (Unreal, custom engines) | [`../rust/c`](../rust/c) | - | `librosterlock` + `roster_lock.h` |
| Unity / .NET | - | `librosterlock` (P/Invoke) | later |

**Prebuilt libraries** aren't published yet. When they are, they'll be
attached to GitHub Releases, built by CI for each platform (desktop first,
then Android and iOS).

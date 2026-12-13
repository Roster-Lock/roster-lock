//! Compiles the C programs against librosterlock and runs them: the header
//! and the library agree, and the calls behave as roster_lock.h says.
//! Skipped when there's no C compiler (`cc`, or $CC).

use std::path::{Path, PathBuf};
use std::process::Command;

fn compiler() -> Option<String> {
    let cc = std::env::var("CC").unwrap_or_else(|_| "cc".into());
    Command::new(&cc)
        .arg("--version")
        .output()
        .ok()?
        .status
        .success()
        .then_some(cc)
}

/// target/<profile>, where cargo put librosterlock: the nearest folder above
/// this test binary that holds it (cargo has put test binaries in deps/ and,
/// since, in build/<crate>/<hash>/out/).
fn library_dir() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    exe.ancestors()
        .find(|dir| {
            ["librosterlock.so", "librosterlock.dylib", "rosterlock.dll"]
                .iter()
                .any(|name| dir.join(name).exists())
        })
        .expect("librosterlock wasn't built next to the tests")
        .to_path_buf()
}

fn build(cc: &str, source: &str, out: &Path) {
    let crate_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let lib = library_dir();
    let status = Command::new(cc)
        .args(["-std=c11", "-Wall", "-Wextra", "-Werror"])
        .arg(crate_dir.join(source))
        .arg("-I")
        .arg(crate_dir.join("include"))
        .arg("-L")
        .arg(&lib)
        .arg(format!("-Wl,-rpath,{}", lib.display()))
        .arg("-lrosterlock")
        .arg("-o")
        .arg(out)
        .status()
        .unwrap();
    assert!(status.success(), "{source} didn't compile");
}

#[test]
fn the_c_api_test_passes() {
    let Some(cc) = compiler() else {
        eprintln!("no C compiler; skipped");
        return;
    };
    let dir = tempfile::tempdir().unwrap();
    let exe = dir.path().join("api_test");
    build(&cc, "tests/c/api_test.c", &exe);
    let output = Command::new(&exe)
        .arg(dir.path().join("pieces"))
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

#[test]
fn the_room_example_compiles() {
    let Some(cc) = compiler() else { return };
    let dir = tempfile::tempdir().unwrap();
    build(&cc, "examples/room.c", &dir.path().join("room"));
}

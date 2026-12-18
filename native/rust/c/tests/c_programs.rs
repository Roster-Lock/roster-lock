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

const LIBRARY_NAMES: [&str; 3] = ["librosterlock.so", "librosterlock.dylib", "rosterlock.dll"];

/// The folder holding the librosterlock this `cargo test` built: the newest
/// one under target/<profile>. Cargo has kept it in target/<profile>/ and,
/// since, in build/<crate>/<hash>/out/ - leaving an older copy in
/// target/<profile>/ when only tests are built.
fn library_dir() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let profile = exe
        .ancestors()
        .find(|dir| dir.join("build").is_dir() && dir.join("deps").is_dir())
        .expect("couldn't find target/<profile>");
    let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
    let mut folders = vec![profile.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
            let path = entry.path();
            if path.is_dir() {
                folders.push(path);
            } else if LIBRARY_NAMES
                .iter()
                .any(|name| path.file_name() == Some(name.as_ref()))
            {
                let modified = entry.metadata().and_then(|m| m.modified()).unwrap();
                if newest.as_ref().is_none_or(|(time, _)| modified > *time) {
                    newest = Some((modified, folder.clone()));
                }
            }
        }
    }
    newest.expect("librosterlock wasn't built").1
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
    // cargo test's LD_LIBRARY_PATH lists target/<profile>, which can hold an
    // older librosterlock; it outranks the program's rpath, so lead with ours.
    let lib = library_dir();
    let search = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
    let output = Command::new(&exe)
        .env("LD_LIBRARY_PATH", format!("{}:{search}", lib.display()))
        .env("DYLD_LIBRARY_PATH", lib.display().to_string())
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

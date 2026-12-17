//! Startup guard for the standalone preview. Never discover or start a CLI server.
use std::path::Path;

fn allowed(args: &[String], root: &Path, password: &str) -> bool {
    let [flag, value] = args else { return false };
    flag == "--server"
        && value.strip_prefix("http://127.0.0.1:")
            .and_then(|v| v.parse::<u16>().ok().filter(|p| *p != 0 && p.to_string() == v))
            .is_some()
        && root.is_absolute()
        && password.len() == 64
        && password.bytes().all(|c| c.is_ascii_hexdigit())
}

pub fn check() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    let root = std::env::var_os("RUNE_DIRS_ROOT").unwrap_or_default();
    let password = std::env::var("OPENCODE_SERVER_PASSWORD").unwrap_or_default();
    if !allowed(&args, Path::new(&root), &password) {
        eprintln!("Start BharatCode Rust Preview through its local launcher.");
        std::process::exit(2);
    }
}

#[test]
fn only_accept_isolated_local_server() {
    let root = std::env::temp_dir();
    let key = "a".repeat(64);
    let mut args = vec!["--server".into(), "http://127.0.0.1:49152".into()];
    assert!(allowed(&args, &root, &key));
    assert!(!allowed(&args, Path::new(""), &key));
    assert!(!allowed(&args, &root, ""));
    for target in ["http://127.0.0.1:0","http://127.0.0.1:1@evil.test","https://example.org","http://127.0.0.1:2/x"] {
        args[1] = target.into();
        assert!(!allowed(&args, &root, &key));
    }
    assert!(!allowed(&[], &root, &key));
}

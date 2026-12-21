// `main` hands `omher --statusline-relay <account> <digest>` to the relay before anything of the app starts (claude_usage.rs):
// the built binary, run as a TERMINALS Claude Code's status line runs it, records the usage and prints the person's own
// status line unchanged. Unix only: the relay runs only on macOS and Linux.
#![cfg(unix)]
use sha2::{Digest, Sha256};
use std::io::Write;
use std::process::{Command, Stdio};

fn run(home: &std::path::Path, args: &[&str], input: &str) -> (Vec<u8>, i32) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_bongdal-pocket"))
        .args(args)
        .env("HOME", home)
        .env_remove("CLAUDE_CONFIG_DIR")
        .env_remove("CLAUDE_CODE_SHELL_PREFIX")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    (out.stdout, out.status.code().unwrap_or(-1))
}

#[test]
fn main_runs_the_relay_before_the_app_and_prints_the_person_s_line() {
    let nonce = getrandom::u64().unwrap();
    let home = std::env::temp_dir().join(format!("omher-relay-main-{nonce:016x}"));
    std::fs::create_dir(&home).unwrap();
    let config = home.join(".claude");
    std::fs::create_dir(&config).unwrap();
    let input = r#"{"workspace":{"project_dir":"/nonexistent-omher"},"rate_limits":{"seven_day":{"used_percentage":6,"resets_at":4102444800}}}"#;
    // no status line of their own: nothing printed, exit 0, the record written
    assert_eq!(run(&home, &["--statusline-relay", "default"], input), (Vec::new(), 0));
    let rec = std::fs::read_to_string(home.join(".omher/usage/claude/default.json")).unwrap();
    assert!(rec.contains(r#""seven_day":{"resets_at":4102444800.0,"used_percent":6.0}"#), "{rec}");
    // Independently encode the launch contract: directory, command, empty shell prefix.
    let command = "printf 'mine'; exit 4";
    let mut hash = Sha256::new();
    for field in [config.as_os_str().as_encoded_bytes(), command.as_bytes(), b""] {
        hash.update((field.len() as u64).to_le_bytes());
        hash.update(field);
    }
    let digest = format!("{:x}", hash.finalize());
    let file = config.join("settings.json");
    let set_line = |line: &str| {
        let settings = serde_json::json!({"statusLine":{"type":"command","command":line}});
        std::fs::write(&file, settings.to_string()).unwrap();
    };
    set_line(command);
    assert_eq!(run(&home, &["--statusline-relay", "work"], input), (Vec::new(), 0));
    let args = ["--statusline-relay", "work", &digest];
    assert_eq!(run(&home, &args, input), (b"mine".to_vec(), 4));
    // An invalid account cannot save usage. It does not change the pinned user command.
    assert_eq!(run(&home, &["--statusline-relay", "../Bad", &digest], input), (b"mine".to_vec(), 4));
    set_line("printf 'changed'; exit 5");
    assert_eq!(run(&home, &args, input), (Vec::new(), 0));
    let mut names: Vec<String> = std::fs::read_dir(home.join(".omher/usage/claude")).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    assert_eq!(names, ["default.json", "work.json"]);
    let _ = std::fs::remove_dir_all(&home);
}

//! omher's own record of the subscription usage Claude Code reports, for the sidebar meter (the bridge reads it).
//!
//! Claude Code writes no usage number to its own files on a normal run (only a request that hit a limit leaves a
//! `rate_limit_info` in its transcript). It does report the numbers live, in two places, and omher keeps them:
//! * a chat session's stream-json `rate_limit_event` (`rate_limit_info.unifiedWindows.<window>.utilization`, 0..1),
//!   read by the chat spawner ([`UsageTap`] in agent_chat.rs), on every system;
//! * the JSON a TERMINALS Claude Code hands its status line command on stdin (`rate_limits.<window>.used_percentage`,
//!   0..100), on macOS and on Linux outside an AppImage only ([`RelayHost::enabled`]), and only for a person who has
//!   a status line of their own ([`terminal_args`]). There omher starts an interactive Claude Code with `--settings`
//!   whose `statusLine` runs this binary as a relay
//!   (`omher --statusline-relay <account> <digest>`, [`relay_main`]): it records the `rate_limits` part, then runs the person's
//!   own user-level `statusLine` command if unchanged since launch with the same stdin and prints its output
//!   unchanged. Without a status line of their own, on Windows and inside an AppImage, no `--settings` is added.
//!
//! The record is `~/.omher/usage/claude/<account id or "default">.json`, replaced whole through a temporary file:
//! `{at, windows: {<window>: {used_percent, resets_at}}, status, source: "chat" | "terminal"}`, merged window by
//! window with what is already there ([`merge`]). Nothing is sent anywhere and no token is read.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::time::Duration;

use serde_json::{json, Map, Value};

/// The first argument that turns the omher binary into the status line relay (checked in `main` before Tauri starts).
pub const RELAY_FLAG: &str = "--statusline-relay";
/// The account name of Claude Code's own login on this computer (no `CLAUDE_CONFIG_DIR` from omher).
pub const DEFAULT_ACCOUNT: &str = "default";
/// A temporary record file older than this was left by a write that never finished, and is removed.
const STALE_TMP: Duration = Duration::from_secs(60);

fn now() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs_f64()).unwrap_or(0.0)
}

fn round2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn window(used_percent: Option<f64>, resets_at: Option<f64>) -> Option<Value> {
    if used_percent.is_none() && resets_at.is_none() {
        return None;
    }
    let mut w = Map::new();
    if let Some(p) = used_percent {
        w.insert("used_percent".into(), json!(round2(p)));
    }
    if let Some(r) = resets_at {
        w.insert("resets_at".into(), json!(r));
    }
    Some(Value::Object(w))
}

fn record(windows: Map<String, Value>, status: Option<&str>, source: &str, at: f64) -> Option<Value> {
    if windows.is_empty() {
        return None;
    }
    Some(json!({"at": at, "windows": windows, "status": status, "source": source}))
}

/// The record a Claude Code stream-json `rate_limit_event` gives (`utilization` 0..1 becomes `used_percent` 0..100),
/// or `None` for any other line or an event with no window.
pub fn from_stream_event(v: &Value, at: f64) -> Option<Value> {
    if v.get("type").and_then(Value::as_str) != Some("rate_limit_event") {
        return None;
    }
    let info = v.get("rate_limit_info")?.as_object()?;
    let mut windows = Map::new();
    if let Some(unified) = info.get("unifiedWindows").and_then(Value::as_object) {
        for (name, w) in unified {
            let pct = w.get("utilization").and_then(Value::as_f64).map(|u| u * 100.0);
            if let Some(w) = window(pct, w.get("resetsAt").and_then(Value::as_f64)) {
                windows.insert(name.clone(), w);
            }
        }
    }
    if windows.is_empty() {
        // an older Claude Code: the one window the event is about, with its reset time
        if let Some(name) = info.get("rateLimitType").and_then(Value::as_str).filter(|n| !n.is_empty()) {
            let pct = info.get("utilization").and_then(Value::as_f64).map(|u| u * 100.0);
            if let Some(w) = window(pct, info.get("resetsAt").and_then(Value::as_f64)) {
                windows.insert(name.to_string(), w);
            }
        }
    }
    record(windows, info.get("status").and_then(Value::as_str), "chat", at)
}

/// The record a status line input's `rate_limits` gives (`used_percentage` is already 0..100), or `None` without one.
pub fn from_statusline(v: &Value, at: f64) -> Option<Value> {
    let limits = v.get("rate_limits")?.as_object()?;
    let mut windows = Map::new();
    for (name, w) in limits {
        let pct = w.get("used_percentage").and_then(Value::as_f64);
        if let Some(w) = window(pct, w.get("resets_at").and_then(Value::as_f64)) {
            windows.insert(name.clone(), w);
        }
    }
    record(windows, None, "terminal", at)
}

/// `default`, or a name omher gives its account folders (accounts.rs' rule).
fn valid_account(account: &str) -> bool {
    account == DEFAULT_ACCOUNT || crate::accounts::valid_account_id(account)
}

/// The account a Claude Code session started with `account_env` runs under: the omher account folder its
/// `CLAUDE_CONFIG_DIR` names, or `default` without one. `None` for a folder that is not an omher account's name.
pub fn account_of(account_env: &[(String, String)]) -> Option<String> {
    match account_env.iter().find(|(k, _)| k == "CLAUDE_CONFIG_DIR") {
        None => Some(DEFAULT_ACCOUNT.to_string()),
        Some((_, dir)) => Path::new(dir).file_name().and_then(|n| n.to_str()).filter(|n| crate::accounts::valid_account_id(n)).map(str::to_string),
    }
}

/// `<home>/.omher/usage/claude/<account>.json`.
pub fn record_path(home: &Path, account: &str) -> Option<PathBuf> {
    valid_account(account).then(|| home.join(".omher").join("usage").join("claude").join(format!("{account}.json")))
}

/// `new` laid over `old`, window by window, so two readers (a chat and a terminal, two sessions) never make the meter
/// jump back: a later `resets_at` (a new period) replaces the window; the same one keeps the larger `used_percent`;
/// an earlier one (an older reading) changes nothing; a window `new` lacks stays while its reset is ahead of `now`.
/// The status is `new`'s, else the old one unless a window started a new period.
pub fn merge(old: Option<&Value>, new: &Value, now: f64) -> Value {
    let none = Map::new();
    let windows_of = |r: Option<&Value>| r.and_then(|r| r.get("windows")).and_then(Value::as_object).cloned().unwrap_or_else(|| none.clone());
    let (old_w, new_w) = (windows_of(old), windows_of(Some(new)));
    let reset = |w: &Value| w.get("resets_at").and_then(Value::as_f64);
    let pct = |w: &Value| w.get("used_percent").and_then(Value::as_f64);
    let mut out = Map::new();
    let mut new_period = false;
    for (name, w) in &new_w {
        let kept = match old_w.get(name) {
            None => w.clone(),
            Some(o) => match (reset(o), reset(w)) {
                (Some(a), Some(b)) if b > a => {
                    new_period = true;
                    w.clone()
                }
                (Some(a), Some(b)) if b < a => o.clone(),
                _ => {
                    let mut same = w.clone();
                    if let Some(p) = pct(o).into_iter().chain(pct(w)).reduce(f64::max) {
                        same["used_percent"] = json!(p);
                    }
                    if let (None, Some(r)) = (reset(w), reset(o)) {
                        same["resets_at"] = json!(r);
                    }
                    same
                }
            },
        };
        out.insert(name.clone(), kept);
    }
    for (name, o) in &old_w {
        if !out.contains_key(name) && reset(o).is_some_and(|r| r > now) {
            out.insert(name.clone(), o.clone());
        }
    }
    let status = match new.get("status").filter(|s| !s.is_null()) {
        Some(s) => s.clone(),
        None if new_period => Value::Null,
        None => old.and_then(|o| o.get("status")).cloned().unwrap_or(Value::Null),
    };
    json!({"at": new.get("at").cloned().unwrap_or(Value::Null), "windows": out, "status": status,
           "source": new.get("source").cloned().unwrap_or(Value::Null)})
}

pub(crate) fn record_temp(name: &str, valid: impl FnOnce(&str) -> bool) -> bool {
    let Some(body) = name.strip_prefix('.').and_then(|v| v.strip_suffix(".tmp")) else { return false };
    let mut parts = body.rsplitn(3, '.');
    let number = |part: &str| part.bytes().all(|c| c.is_ascii_digit()) && part.parse::<u32>().is_ok();
    parts.next().is_some_and(number) && parts.next().is_some_and(number) && parts.next().is_some_and(valid)
}

/// Temporary record files left by a write that never finished (`.<account>.<pid>.<n>.tmp`, over a minute old).
fn sweep_tmp(dir: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for e in entries.flatten() {
        let name = e.file_name();
        let name = name.to_string_lossy();
        let old = e.metadata().ok().and_then(|m| m.modified().ok()).and_then(|t| t.elapsed().ok()).is_some_and(|age| age > STALE_TMP);
        if record_temp(&name, valid_account) && old {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

#[cfg(unix)]
struct RecordLock(std::fs::File);

#[cfg(unix)]
impl Drop for RecordLock {
    fn drop(&mut self) {
        // A concurrent fork may keep a duplicate open until exec.
        let _ = self.0.unlock();
    }
}

#[cfg(unix)]
fn lock_record_dir(dir: &Path, start: std::time::Instant) -> Result<RecordLock, String> {
    use std::os::unix::fs::OpenOptionsExt;
    let lock = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW | libc::O_DIRECTORY)
        .open(dir).map_err(|e| e.to_string())?;
    // A waiter always gets a first attempt, but cannot start another full
    // polling interval after waiting behind a local writer.
    while let Err(e) = lock.try_lock() {
        if start.elapsed() >= Duration::from_millis(100) {
            return Err(e.to_string());
        }
        std::thread::sleep(Duration::from_millis(2));
    }
    Ok(RecordLock(lock))
}

/// Lay `record` over `account`'s record ([`merge`]) and replace the file: written to a temporary file beside it, then
/// renamed over it. Nothing is written when the windows and status are what the file already holds (`Ok(false)`).
pub fn write_record(home: &Path, account: &str, record: &Value, now: f64) -> Result<bool, String> {
    static SEQ: AtomicU32 = AtomicU32::new(0);
    let file = record_path(home, account).ok_or("bad account")?;
    // Queue this process's writers before opening the directory. Only a different
    // process should compete for the bounded filesystem lock.
    #[cfg(unix)]
    let start = std::time::Instant::now();
    static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _writer = WRITER.lock().unwrap_or_else(|e| e.into_inner());
    let dir = file.parent().ok_or("no folder")?;
    if home.join(".omher").is_symlink() || home.join(".omher/usage").is_symlink() || dir.is_symlink() || file.is_symlink() {
        return Err("symlink refused".into());
    }
    let omher_dir = home.join(".omher");
    let omher_created = !omher_dir.exists();
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if omher_created {
            let _ = std::fs::set_permissions(&omher_dir, std::fs::Permissions::from_mode(0o700));
        }
        let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
    }
    // Atomic replacement alone does not serialize two terminals updating different windows.
    #[cfg(unix)]
    let _locked = lock_record_dir(dir, start)?;
    sweep_tmp(dir);
    const RECORD_LIMIT: u64 = 65536;
    // A read failure is not an empty meter. Preserve the existing windows for recovery.
    let old = match std::fs::symlink_metadata(&file) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e.to_string()),
        Ok(_) => {
            let text = crate::git_branch::read_git_text::<RECORD_LIMIT>(&file).ok_or("unreadable usage record")?;
            let saved = serde_json::from_str::<Value>(&text).map_err(|_| "invalid usage record")?;
            if !saved.get("windows").is_some_and(Value::is_object) {
                return Err("invalid usage windows".into());
            }
            Some(saved)
        }
    };
    let merged = merge(old.as_ref(), record, now);
    if old.as_ref().is_some_and(|o| o.get("windows") == merged.get("windows") && o.get("status") == merged.get("status")) {
        return Ok(false);
    }
    let body = serde_json::to_vec(&merged).map_err(|e| e.to_string())?;
    if body.len() as u64 > RECORD_LIMIT {
        return Err("usage record too large".into());
    }
    let tmp = dir.join(format!(".{account}.{}.{}.tmp", std::process::id(), SEQ.fetch_add(1, Ordering::SeqCst)));
    let _ = std::fs::remove_file(&tmp);
    let mut open = std::fs::OpenOptions::new();
    open.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    // A delayed write failure must leave the previous windows intact.
    if let Err(e) = open.open(&tmp).and_then(|mut f| {
        f.write_all(&body)?;
        f.sync_all()
    }) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    std::fs::rename(&tmp, &file).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        e.to_string()
    })?;
    Ok(true)
}

/// A chat line: when it is a `rate_limit_event`, it goes into `account`'s record. Errors are dropped (the meter only
/// misses one reading).
pub fn record_chat_line(home: &Path, account: &str, line: &str) {
    if !line.contains("\"rate_limit_event\"") {
        return;
    }
    let Ok(v) = serde_json::from_str::<Value>(line) else { return };
    let t = now();
    if let Some(r) = from_stream_event(&v, t) {
        let _ = write_record(home, account, &r, t);
    }
}

// ---------------------------------------------------------------------------------------------
// TERMINALS: the status line relay (macOS, and Linux outside an AppImage)
// ---------------------------------------------------------------------------------------------

fn read_settings(path: &Path) -> Option<Map<String, Value>> {
    let text = crate::git_branch::read_git_text::<1048576>(path)?;
    match serde_json::from_str::<Value>(&text).ok()? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

/// A `statusLine` Claude Code 2.1.330 accepts: an object with `type: "command"`, a string `command`, and `padding`
/// and `hideVimModeIndicator` of their types when present (`refreshInterval` it drops by itself when wrong).
fn valid_line(line: &Value) -> bool {
    let Some(o) = line.as_object() else { return false };
    o.get("type").and_then(Value::as_str) == Some("command")
        && o.get("command").is_some_and(Value::is_string)
        && o.get("padding").is_none_or(Value::is_number)
        && o.get("hideVimModeIndicator").is_none_or(Value::is_boolean)
}

/// CLI project settings and their trust checks stay with the CLI. Never run a
/// command selected by the workspace path in status-line input.
fn project_status_line(cwd: &Path, config: &Path) -> bool {
    for dir in cwd.ancestors() {
        let local = dir.join(".claude");
        if local.is_symlink() { return true; }
        for name in ["settings.local.json", "settings.json"] {
            if local == config && name == "settings.json" { continue; }
            let file = local.join(name);
            match file.symlink_metadata() {
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Ok(m) if m.is_file() => {
                    if read_settings(&file).is_none_or(|m| m.contains_key("statusLine")) {
                        return true;
                    }
                }
                _ => return true,
            }
        }
        if local == config { break; }
    }
    false
}

fn user_status_line(config_dir: &Path) -> Option<Map<String, Value>> {
    if !config_dir.is_absolute() || config_dir.is_symlink() { return None; }
    let raw = read_settings(&config_dir.join("settings.json"))?.remove("statusLine")?;
    if !valid_line(&raw) { return None; }
    let line = raw.as_object()?;
    let command = line.get("command")?.as_str()?;
    if command.trim().is_empty() || command.contains(RELAY_FLAG) {
        return None;
    }
    Some(line.clone())
}

fn line_digest(dir: &Path, command: &str, prefix: Option<&str>) -> String {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    for field in [dir.as_os_str().as_encoded_bytes(), command.as_bytes(), prefix.unwrap_or_default().as_bytes()] {
        hash.update((field.len() as u64).to_le_bytes());
        hash.update(field);
    }
    format!("{:x}", hash.finalize())
}

/// One word for `sh`, quoted the way Claude Code quotes (plain when it is all `[A-Za-z0-9_./:=@+,-]`, `''` when
/// empty, else single quotes with `'` as `'"'"'`). The hook relay's command is quoted the same way (claude_hooks.rs).
pub(crate) fn sh_quote(s: &str) -> String {
    if s.is_empty() {
        return "''".into();
    }
    if s.chars().all(|c| c.is_ascii_alphanumeric() || "_./:=@+,-".contains(c)) {
        return s.into();
    }
    format!("'{}'", s.replace('\'', "'\"'\"'"))
}

/// The `--settings` JSON a TERMINALS Claude Code starts with: a `statusLine` that runs the relay at `exe` for
/// `account`, with the person's own padding (a non-negative integer), refresh interval (a number of at least 1) and
/// vim-indicator choice (a boolean) from `user`, so the line looks the same; any other value is dropped. `None` for an
/// account name omher does not give.
fn terminal_settings(exe: &Path, account: &str, user: Option<&Map<String, Value>>, digest: &str) -> Option<String> {
    if !valid_account(account) || digest.len() != 64 || !digest.bytes().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    let mut line = Map::new();
    line.insert("type".into(), json!("command"));
    line.insert("command".into(), json!(format!("{} {RELAY_FLAG} {account} {digest}", sh_quote(exe.to_str()?))));
    let get = |k: &str| user.and_then(|u| u.get(k));
    if let Some(p) = get("padding").and_then(Value::as_u64) {
        line.insert("padding".into(), json!(p));
    }
    if let Some(r) = get("refreshInterval").filter(|r| r.as_f64().is_some_and(|r| r.is_finite() && r >= 1.0)) {
        line.insert("refreshInterval".into(), r.clone());
    }
    if let Some(h) = get("hideVimModeIndicator").and_then(Value::as_bool) {
        line.insert("hideVimModeIndicator".into(), json!(h));
    }
    Some(json!({"statusLine": line}).to_string())
}

fn home_dir() -> Option<PathBuf> {
    crate::user_home().ok()
}

/// Where a TERMINALS Claude Code runs, for the relay: the home folder, this executable, and the system.
pub struct RelayHost {
    pub home: Option<PathBuf>,
    pub exe: Option<PathBuf>,
    /// omher's own `CLAUDE_CONFIG_DIR`, which a session without an omher account inherits.
    pub claude_config: Option<PathBuf>,
    pub windows: bool,
    pub appimage: bool,
}

impl RelayHost {
    pub fn current() -> RelayHost {
        RelayHost {
            home: home_dir(),
            exe: std::env::current_exe().ok(),
            claude_config: std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()).map(PathBuf::from),
            windows: cfg!(windows),
            appimage: cfg!(target_os = "linux") && std::env::var_os("APPIMAGE").is_some_and(|a| !a.is_empty()),
        }
    }

    /// macOS, and Linux outside an AppImage. Windows (cmd.exe and PowerShell quoting, Git Bash or WSL's `bash`, a GUI
    /// executable) and an AppImage (its image mounted again on every refresh) get no relay.
    pub fn enabled(&self) -> bool {
        !self.windows && !self.appimage
    }
}

/// Claude Code's config folder for a session with `account_env`: its `CLAUDE_CONFIG_DIR`, else omher's own one
/// (`inherited`), else `~/.claude`.
fn config_dir(home: &Path, account_env: &[(String, String)], inherited: Option<&Path>) -> PathBuf {
    account_env
        .iter()
        .find(|(k, _)| k == "CLAUDE_CONFIG_DIR")
        .map(|(_, v)| PathBuf::from(v))
        .or_else(|| inherited.map(Path::to_path_buf))
        .unwrap_or_else(|| home.join(".claude"))
}

/// The arguments a TERMINALS session of `agent_id` in `cwd` with `account_env` gets for the relay: `--settings <json>`
/// (the flag, then the JSON as one argument) only for Claude Code, on a system where the relay runs, when the person
/// already has a status line of their own, resolved as the relay resolves it ([`user_status_line`]). Without one
/// nothing is added, so nothing on screen changes (Claude Code keeps a row for any configured status line, even an
/// empty one), and that session's usage is recorded from chats only.
pub fn terminal_args(agent_id: &str, cwd: &Path, account_env: &[(String, String)], host: &RelayHost) -> Vec<OsString> {
    if agent_id != "claude" || !host.enabled() {
        return Vec::new();
    }
    let (Some(home), Some(exe), Some(account)) = (host.home.as_deref(), host.exe.as_deref(), account_of(account_env)) else {
        return Vec::new();
    };
    let config = config_dir(home, account_env, host.claude_config.as_deref());
    let Some(user) = user_status_line(&config) else { return Vec::new() };
    if project_status_line(cwd, &config) { return Vec::new(); }
    let prefix = std::env::var("CLAUDE_CODE_SHELL_PREFIX").ok();
    let digest = line_digest(&config, user["command"].as_str().unwrap_or_default(), prefix.as_deref());
    match terminal_settings(exe, &account, Some(&user), &digest) {
        Some(json) => vec!["--settings".into(), json.into()],
        None => Vec::new(),
    }
}

/// The command line Claude Code runs for a status line `command` when `CLAUDE_CODE_SHELL_PREFIX` is `prefix` (2.1.330's
/// join: a prefix ending in ` -<flags>` keeps its flags bare, the program and the command are quoted words).
pub fn with_shell_prefix(prefix: Option<&str>, command: &str) -> String {
    match prefix.filter(|p| !p.is_empty()) {
        None => command.to_string(),
        Some(p) => match p.rfind(" -") {
            Some(i) if i > 0 => format!("{} {} {}", sh_quote(&p[..i]), &p[i + 1..], sh_quote(command)),
            _ => format!("{} {}", sh_quote(p), sh_quote(command)),
        },
    }
}

const RELAY_INPUT: u64 = 1024 * 1024;
const RELAY_OUTPUT: u64 = 64 * 1024;

fn limited(stream: impl Read, max: u64) -> Option<Vec<u8>> {
    let mut bytes = Vec::new();
    stream.take(max + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= max).then_some(bytes)
}

/// Pass the original bytes and exit status through within the relay budget.
/// A truncated escape sequence must never reach the terminal.
pub fn run_user(command: &str, input: &[u8], prefix: Option<&str>) -> Option<(Vec<u8>, i32)> {
    if input.len() as u64 > RELAY_INPUT { return None; }
    let mut cmd = Command::new("/bin/sh");
    cmd.arg("-c").arg(with_shell_prefix(prefix, command)).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
    crate::appimage::host_env(&mut cmd);
    crate::child_io::separate_group(&mut cmd);
    let mut run = crate::child_io::PipedChild::adopt(cmd.spawn().ok()?);
    let mut stdin = run.child.stdin.take()?;
    let stdout = run.child.stdout.take()?;
    let data = input.to_vec();
    let feeder = std::thread::Builder::new().spawn(move || {
        let _ = stdin.write_all(&data);
    }).ok()?;
    let reader = std::thread::Builder::new().spawn(move || limited(stdout, RELAY_OUTPUT)).ok()?;
    let code = run.wait(Duration::from_secs(3), || Ok(reader.is_finished() && feeder.is_finished())).ok()?;
    if !reader.is_finished() || !feeder.is_finished() { return None; }
    feeder.join().ok()?;
    Some((reader.join().ok()??, code.unwrap_or(1)))
}

/// The relay itself: record `input`'s `rate_limits` for `account` (none without a valid account, and never failing
/// the line), then run only the user command matching the launch digest, with the same input.
/// Its output and exit code, or nothing and 0 when they have no status line.
pub fn relay(input: &[u8], home: &Path, account: Option<&str>, config_dir: &Path, digest: Option<&str>, prefix: Option<&str>) -> (Vec<u8>, i32) {
    let parsed = serde_json::from_slice::<Value>(input).ok();
    if let (Some(v), Some(account)) = (&parsed, account.filter(|a| valid_account(a))) {
        let (v, home, account) = (v.clone(), home.to_path_buf(), account.to_string());
        let _ = std::panic::catch_unwind(move || {
            let t = now();
            if let Some(r) = from_statusline(&v, t) {
                let _ = write_record(&home, &account, &r, t);
            }
        });
    }
    let Some(line) = user_status_line(config_dir) else { return (Vec::new(), 0) };
    let command = line.get("command").and_then(Value::as_str).unwrap_or_default();
    if digest != Some(line_digest(config_dir, command, prefix).as_str()) {
        return (Vec::new(), 0);
    }
    run_user(command, input, prefix).unwrap_or((Vec::new(), 1))
}

/// `omher --statusline-relay <account> <digest>`: read stdin, [`relay`], print what the person's command printed, exit with its
/// code. Runs before any app start-up. An account omher does not give records nothing; the line still runs.
pub fn relay_main(args: &[OsString]) -> i32 {
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    let Ok(_) = std::thread::Builder::new().spawn(move || {
        let _ = tx.send(limited(std::io::stdin(), RELAY_INPUT));
    }) else { return 1 };
    let Ok(Some(input)) = rx.recv_timeout(Duration::from_secs(2)) else { return 1 };
    let account = args.get(2).and_then(|a| a.to_str());
    let Some(home) = home_dir() else { return 0 };
    let config = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(".claude"));
    let digest = args.get(3).and_then(|a| a.to_str());
    let prefix = std::env::var("CLAUDE_CODE_SHELL_PREFIX").ok();
    let (out, code) = relay(&input, &home, account, &config, digest, prefix.as_deref());
    let mut stdout = std::io::stdout();
    let _ = stdout.write_all(&out);
    let _ = stdout.flush();
    code
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("omher-claude-usage-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    fn read(home: &Path, account: &str) -> Value {
        serde_json::from_str(&std::fs::read_to_string(record_path(home, account).unwrap()).unwrap()).unwrap()
    }

    fn host(home: &Path, windows: bool, appimage: bool) -> RelayHost {
        RelayHost { home: Some(home.to_path_buf()), exe: Some(PathBuf::from("/Applications/omher.app/Contents/MacOS/omher")), claude_config: None, windows, appimage }
    }

    /// The `rate_limit_event` a `claude -p --output-format stream-json --verbose` turn printed (Claude Code 2.1.330,
    /// a Max login), unchanged.
    const REAL_EVENT: &str = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795420800,"rateLimitType":"seven_day","overageStatus":"rejected","overageDisabledReason":"org_level_disabled","isUsingOverage":false,"unifiedWindows":{"seven_day":{"utilization":0.06,"resetsAt":1795420800,"status":"allowed"}}},"uuid":"5c7a2c3e-9a51-4f0e-8d1c-0c2f9e3c1a77","session_id":"0b0c7f7e-3c1e-4c55-9a39-3c7c1d1c2b6a"}"#;

    #[test]
    fn a_real_rate_limit_event_becomes_a_percent_record() {
        let v: Value = serde_json::from_str(REAL_EVENT).unwrap();
        let r = from_stream_event(&v, 1795000000.0).unwrap();
        assert_eq!(r, json!({"at": 1795000000.0, "windows": {"seven_day": {"used_percent": 6.0, "resets_at": 1795420800.0}}, "status": "allowed", "source": "chat"}));
    }

    #[test]
    fn every_unified_window_is_kept_and_an_old_event_keeps_its_one_window() {
        let v = json!({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed_warning", "unifiedWindows": {
            "five_hour": {"utilization": 0.734, "resetsAt": 1795000100, "status": "allowed_warning"},
            "seven_day": {"utilization": 0.2, "resetsAt": 1795420800, "status": "allowed"}}}});
        let r = from_stream_event(&v, 1.0).unwrap();
        assert_eq!(r["windows"]["five_hour"], json!({"used_percent": 73.4, "resets_at": 1795000100.0}));
        assert_eq!(r["windows"]["seven_day"]["used_percent"], json!(20.0));
        assert_eq!(r["status"], json!("allowed_warning"));
        // no unifiedWindows: the event's own window and reset time, and no number it did not give
        let old = json!({"type": "rate_limit_event", "rate_limit_info": {"status": "rejected", "resetsAt": 1795420800, "rateLimitType": "seven_day"}});
        assert_eq!(from_stream_event(&old, 1.0).unwrap()["windows"], json!({"seven_day": {"resets_at": 1795420800.0}}));
        for other in [json!({"type": "assistant"}), json!({"type": "rate_limit_event"}), json!({"type": "rate_limit_event", "rate_limit_info": {"status": "allowed"}})] {
            assert_eq!(from_stream_event(&other, 1.0), None, "{other}");
        }
    }

    #[test]
    fn a_status_line_input_becomes_a_terminal_record() {
        let v = json!({"session_id": "x", "rate_limits": {"five_hour": {"used_percentage": 12, "resets_at": 1795000100}, "seven_day": {"used_percentage": 6, "resets_at": 1795420800}}});
        assert_eq!(from_statusline(&v, 5.0).unwrap(), json!({"at": 5.0, "windows": {
            "five_hour": {"used_percent": 12.0, "resets_at": 1795000100.0}, "seven_day": {"used_percent": 6.0, "resets_at": 1795420800.0}},
            "status": null, "source": "terminal"}));
        assert_eq!(from_statusline(&json!({"session_id": "x"}), 5.0), None);
        assert_eq!(from_statusline(&json!({"rate_limits": {}}), 5.0), None);
    }

    #[test]
    fn the_record_is_replaced_whole_only_under_omher_usage_and_old_temporaries_go() {
        let home = tmp("write");
        let r = |at: f64, pct: f64| json!({"at": at, "windows": {"seven_day": {"used_percent": pct, "resets_at": 1795420800.0}}, "status": "allowed", "source": "chat"});
        assert!(write_record(&home, "default", &r(1.0, 6.0), 0.0).unwrap());
        assert!(write_record(&home, "work", &r(2.0, 9.0), 0.0).unwrap());
        assert!(write_record(&home, "default", &r(3.0, 7.0), 0.0).unwrap());
        assert_eq!(read(&home, "default"), r(3.0, 7.0));
        assert_eq!(read(&home, "work")["windows"]["seven_day"]["used_percent"], json!(9.0));
        // the same reading again changes nothing on disk
        assert!(!write_record(&home, "default", &r(4.0, 7.0), 0.0).unwrap());
        assert_eq!(read(&home, "default")["at"], json!(3.0));
        let dir = home.join(".omher/usage/claude");
        // a temporary file over a minute old is removed by the next write; a fresh one (a write under way) is not
        let (stale, fresh) = (dir.join(".default.1.0.tmp"), dir.join(".work.2.0.tmp"));
        std::fs::write(&stale, "{").unwrap();
        std::fs::write(&fresh, "{").unwrap();
        let old = std::time::SystemTime::now() - Duration::from_secs(120);
        std::fs::File::options().write(true).open(&stale).unwrap().set_modified(old).unwrap();
        write_record(&home, "default", &r(5.0, 8.0), 0.0).unwrap();
        assert!(!stale.exists());
        assert!(fresh.exists());
        std::fs::remove_file(&fresh).unwrap();
        let mut names: Vec<String> = std::fs::read_dir(&dir).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["default.json", "work.json"], "no temporary file is left");
        for bad in ["", "../x", "Work", "a/b", "..", "default/.."] {
            assert!(write_record(&home, bad, &r(1.0, 1.0), 0.0).is_err(), "{bad:?}");
        }
        // a chat line that is not a rate_limit_event writes nothing
        record_chat_line(&home, "chatonly", r#"{"type":"assistant","message":{}}"#);
        assert!(!dir.join("chatonly.json").exists());
        record_chat_line(&home, "chatonly", REAL_EVENT);
        assert_eq!(read(&home, "chatonly")["windows"]["seven_day"]["used_percent"], json!(6.0));
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_meter_writes_keep_every_window_and_refuse_a_symlink_in_the_middle() {
        use std::sync::Barrier;
        let home = tmp("concurrent");
        let waiting = Barrier::new(8);
        std::thread::scope(|s| {
            for n in 0..8 {
                let (home, waiting) = (&home, &waiting);
                s.spawn(move || {
                    waiting.wait();
                    let value = json!({"windows":{format!("w{n}"):{"used_percent": n, "resets_at":100.0}}, "at":1.0, "source":"chat"});
                    assert!(write_record(home, "work", &value, 1.0).unwrap());
                });
            }
        });
        assert_eq!(read(&home, "work")["windows"].as_object().unwrap().len(), 8);
        let outside = tmp("outside");
        std::fs::rename(home.join(".omher/usage"), outside.join("original")).unwrap();
        std::os::unix::fs::symlink(&outside, home.join(".omher/usage")).unwrap();
        assert!(write_record(&home, "work", &json!({}), 1.0).is_err());
        assert!(!outside.join("claude").exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_duplicate_handle_cannot_extend_a_finished_meter_write() {
        let home = tmp("duplicate");
        let held = lock_record_dir(&home, std::time::Instant::now()).unwrap();
        let inherited = held.0.try_clone().unwrap();
        let next = std::fs::File::open(&home).unwrap();
        assert!(matches!(next.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
        drop(held);
        next.try_lock().unwrap();
        drop(inherited);
    }

    #[cfg(unix)]
    #[test]
    fn an_independent_directory_lock_prevents_replacement_and_recovery_keeps_both_windows() {
        let home = tmp("other-writer");
        let value = |name: &str| json!({"windows":{(name):{"used_percent":10.0, "resets_at":100.0}}, "at":1.0, "source":"chat"});
        assert!(write_record(&home, "work", &value("first"), 1.0).unwrap());
        let lock = std::fs::File::open(home.join(".omher/usage/claude")).unwrap();
        lock.try_lock().unwrap();
        assert!(write_record(&home, "work", &value("second"), 1.0).is_err());
        assert_eq!(read(&home, "work")["windows"].as_object().unwrap().len(), 1);
        drop(lock);
        assert!(write_record(&home, "work", &value("second"), 1.0).unwrap());
        assert_eq!(read(&home, "work")["windows"].as_object().unwrap().len(), 2);
    }

    #[test]
    fn unreadable_and_oversize_records_are_never_replaced_or_created() {
        let home = tmp("bounded");
        let file = record_path(&home, "work").unwrap();
        let value = |name: &str| json!({"windows":{(name):{"used_percent":10.0, "resets_at":100.0}}, "at":1.0, "source":"chat"});
        let first = value("first");
        assert!(write_record(&home, "work", &first, 1.0).unwrap());
        let mut full = first.to_string();
        full.push_str(&" ".repeat(65536 - full.len()));
        for body in [format!("{full} "), "{".to_owned(), "[]".to_owned(), "{}".to_owned()] {
            std::fs::write(&file, &body).unwrap();
            assert!(write_record(&home, "work", &value("second"), 1.0).is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), body);
        }
        std::fs::write(&file, &full).unwrap();
        assert!(write_record(&home, "work", &value(&"x".repeat(65536)), 1.0).is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), full);
        assert!(write_record(&home, "work", &value("second"), 1.0).unwrap());
        assert_eq!(read(&home, "work")["windows"].as_object().unwrap().len(), 2);
    }

    #[test]
    fn an_older_reading_never_lowers_the_meter() {
        let w = |pct: f64, reset: f64| json!({"used_percent": pct, "resets_at": reset});
        let rec = |at: f64, windows: Value, status: Value| json!({"at": at, "windows": windows, "status": status, "source": "terminal"});
        let now = 1000.0;
        let held = rec(10.0, json!({"seven_day": w(40.0, 5000.0)}), json!("allowed_warning"));
        // the same window read lower (another session, a reading taken earlier): the larger % stays
        let m = merge(Some(&held), &rec(11.0, json!({"seven_day": w(30.0, 5000.0)}), Value::Null), now);
        assert_eq!(m["windows"]["seven_day"], w(40.0, 5000.0));
        assert_eq!(m["status"], json!("allowed_warning"));
        // a reading of the period before (an earlier reset): nothing changes
        let m = merge(Some(&held), &rec(12.0, json!({"seven_day": w(90.0, 4000.0)}), Value::Null), now);
        assert_eq!(m["windows"]["seven_day"], w(40.0, 5000.0));
        // a new period (a later reset): the window starts again, and the old status goes with it
        let m = merge(Some(&held), &rec(13.0, json!({"seven_day": w(2.0, 9000.0)}), Value::Null), now);
        assert_eq!(m["windows"]["seven_day"], w(2.0, 9000.0));
        assert_eq!(m["status"], Value::Null);
        // higher in the same window: it rises
        let m = merge(Some(&held), &rec(14.0, json!({"seven_day": w(55.0, 5000.0)}), json!("allowed")), now);
        assert_eq!((m["windows"]["seven_day"].clone(), m["status"].clone(), m["at"].clone()), (w(55.0, 5000.0), json!("allowed"), json!(14.0)));
        assert_eq!(merge(None, &held, now), held);
    }

    #[test]
    fn the_five_hour_window_does_not_flicker_between_chat_and_terminal_writes() {
        let home = tmp("flicker");
        let five = json!({"used_percent": 22.0, "resets_at": 1795000100.0});
        // the terminal's status line has both windows; a chat's event only the weekly one
        let terminal = json!({"at": 1.0, "windows": {"five_hour": five, "seven_day": {"used_percent": 6.0, "resets_at": 1795420800.0}}, "status": null, "source": "terminal"});
        let chat = json!({"at": 2.0, "windows": {"seven_day": {"used_percent": 7.0, "resets_at": 1795420800.0}}, "status": "allowed", "source": "chat"});
        write_record(&home, "default", &terminal, 1795000000.0).unwrap();
        write_record(&home, "default", &chat, 1795000000.0).unwrap();
        let r = read(&home, "default");
        assert_eq!(r["windows"]["five_hour"], five);
        assert_eq!(r["windows"]["seven_day"]["used_percent"], json!(7.0));
        assert_eq!((r["status"].clone(), r["source"].clone()), (json!("allowed"), json!("chat")));
        // once the 5-hour window has reset, a reading without it drops it
        write_record(&home, "default", &json!({"at": 3.0, "windows": {"seven_day": {"used_percent": 8.0, "resets_at": 1795420800.0}}, "status": "allowed", "source": "chat"}), 1795000200.0).unwrap();
        assert_eq!(read(&home, "default")["windows"].as_object().unwrap().keys().collect::<Vec<_>>(), ["seven_day"]);
    }

    #[test]
    fn the_account_is_the_omher_folder_name_or_default() {
        assert_eq!(account_of(&[]), Some("default".into()));
        assert_eq!(account_of(&[("CLAUDE_CONFIG_DIR".into(), "/h/.omher/accounts/claude/work".into())]), Some("work".into()));
        assert_eq!(account_of(&[("CLAUDE_CONFIG_DIR".into(), "/h/Somewhere Else".into())]), None);
    }

    #[cfg(unix)]
    #[test]
    fn status_line_from_a_project_stays_with_claude_code() {
        let home = tmp("project-opt-out");
        let project = home.join("project");
        std::fs::create_dir_all(project.join(".claude")).unwrap();
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::write(home.join(".claude/settings.json"), r#"{"statusLine":{"type":"command","command":"printf user"}}"#).unwrap();
        let h = host(&home, false, false);
        assert!(!terminal_args("claude", &project, &[], &h).is_empty());
        for name in ["settings.local.json", "settings.json"] {
            let path = project.join(".claude").join(name);
            std::fs::write(&path, r#"{"statusLine":{"type":"command","command":"printf project"}}"#).unwrap();
            assert!(terminal_args("claude", &project, &[], &h).is_empty());
            std::fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn user_line_requires_an_absolute_config_and_valid_command() {
        let config = tmp("user-line");
        let file = config.join("settings.json");
        assert!(user_status_line(Path::new(".")).is_none());
        assert!(user_status_line(&config).is_none());
        std::fs::write(&file, json!({"statusLine":{"type":"command","command":"user-line","padding":2}}).to_string()).unwrap();
        assert_eq!(user_status_line(&config).unwrap()["command"], json!("user-line"));
        for bad in ["{not json".to_string(), json!({"statusLine": "echo hi"}).to_string(), json!({"statusLine": null}).to_string(),
                    json!({"statusLine": {"type": "command"}}).to_string(), json!({"statusLine": {"type": "static", "command": "x"}}).to_string(),
                    json!({"statusLine": {"type": "command", "command": "x", "padding": "2"}}).to_string(),
                    json!({"statusLine": {"type": "command", "command": "'/x/omher' --statusline-relay default"}}).to_string()] {
            std::fs::write(&file, &bad).unwrap();
            assert!(user_status_line(&config).is_none(), "{bad}");
        }
        #[cfg(unix)]
        {
            std::fs::rename(&file, config.join("other")).unwrap();
            std::os::unix::fs::symlink(config.join("other"), &file).unwrap();
            assert!(user_status_line(&config).is_none());
        }
    }

    const DIGEST: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    #[test]
    fn the_settings_run_the_relay_and_keep_how_the_line_looks() {
        let exe = Path::new("/Applications/omher.app/Contents/MacOS/omher");
        let user: Map<String, Value> = serde_json::from_value(json!({"type": "command", "command": "mine", "padding": 0, "refreshInterval": 5, "hideVimModeIndicator": true, "other": 1})).unwrap();
        let s: Value = serde_json::from_str(&terminal_settings(exe, "work", Some(&user), DIGEST).unwrap()).unwrap();
        assert_eq!(s, json!({"statusLine": {"type": "command", "command": format!("/Applications/omher.app/Contents/MacOS/omher --statusline-relay work {DIGEST}"), "padding": 0, "refreshInterval": 5, "hideVimModeIndicator": true}}));
        let s: Value = serde_json::from_str(&terminal_settings(Path::new("/x/it's here/omher"), "default", None, DIGEST).unwrap()).unwrap();
        assert_eq!(s["statusLine"]["command"], json!(format!("'/x/it'\"'\"'s here/omher' --statusline-relay default {DIGEST}")));
        assert_eq!(s.as_object().unwrap().len(), 1, "only statusLine");
        // an account name omher does not give makes no settings at all
        for bad in ["", "Work", "a b", "x; rm -rf ~", "../x"] {
            assert_eq!(terminal_settings(exe, bad, None, DIGEST), None, "{bad:?}");
        }
    }

    #[test]
    fn hostile_look_values_are_dropped() {
        let exe = Path::new("/o/omher");
        for (k, v) in [("padding", json!("2; rm -rf ~")), ("padding", json!(-1)), ("padding", json!(1.5)), ("padding", json!({"a": 1})),
                       ("refreshInterval", json!("5")), ("refreshInterval", json!(0)), ("refreshInterval", json!(0.5)), ("refreshInterval", json!([1])),
                       ("hideVimModeIndicator", json!("true")), ("hideVimModeIndicator", json!(1)), ("command", json!("evil")), ("type", json!("evil"))] {
            let user: Map<String, Value> = serde_json::from_value(json!({"type": "command", "command": "mine", k: v})).unwrap();
            let s: Value = serde_json::from_str(&terminal_settings(exe, "default", Some(&user), DIGEST).unwrap()).unwrap();
            assert_eq!(s, json!({"statusLine": {"type": "command", "command": format!("/o/omher --statusline-relay default {DIGEST}")}}), "{k}: {v}");
        }
        let user: Map<String, Value> = serde_json::from_value(json!({"padding": 3, "refreshInterval": 1.5})).unwrap();
        let s: Value = serde_json::from_str(&terminal_settings(exe, "default", Some(&user), DIGEST).unwrap()).unwrap();
        assert_eq!((s["statusLine"]["padding"].clone(), s["statusLine"]["refreshInterval"].clone()), (json!(3), json!(1.5)));
    }

    #[test]
    fn only_claude_with_its_own_status_line_on_macos_or_linux_outside_an_appimage_gets_settings_as_one_argument() {
        let root = tmp("args");
        let (home, cwd) = (root.join("home"), root.join("project"));
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(cwd.join(".claude")).unwrap();
        let on = host(&home, false, false);
        let line = |cmd: &str| json!({"statusLine": {"type": "command", "command": cmd, "padding": 1}}).to_string();
        // no status line of their own anywhere: nothing added, so nothing on screen changes
        assert!(terminal_args("claude", &cwd, &[], &on).is_empty());
        // only lines Claude Code would refuse, or omher's own relay: still nothing
        std::fs::write(cwd.join(".claude/settings.local.json"), json!({"statusLine": "echo hi"}).to_string()).unwrap();
        std::fs::write(cwd.join(".claude/settings.json"), json!({"statusLine": {"type": "command"}}).to_string()).unwrap();
        std::fs::write(home.join(".claude/settings.json"), line("'/x/omher' --statusline-relay default")).unwrap();
        assert!(terminal_args("claude", &cwd, &[], &on).is_empty());
        // Leave even unrecognized project syntax to the CLI.
        std::fs::remove_file(cwd.join(".claude/settings.local.json")).unwrap();
        std::fs::remove_file(cwd.join(".claude/settings.json")).unwrap();
        // their own line in the user's settings: `--settings`, then the JSON as one argument
        std::fs::write(home.join(".claude/settings.json"), line("~/.claude/statusline.sh")).unwrap();
        let args = terminal_args("claude", &cwd, &[], &on);
        assert_eq!(args.len(), 2);
        assert_eq!(args[0], "--settings");
        let s: Value = serde_json::from_str(args[1].to_str().unwrap()).unwrap();
        let digest = line_digest(&home.join(".claude"), "~/.claude/statusline.sh", std::env::var("CLAUDE_CODE_SHELL_PREFIX").ok().as_deref());
        assert_eq!(s, json!({"statusLine": {"type": "command", "command": format!("/Applications/omher.app/Contents/MacOS/omher --statusline-relay default {digest}"), "padding": 1}}));
        // A project command stays under Claude Code’s own policy.
        std::fs::remove_file(home.join(".claude/settings.json")).unwrap();
        std::fs::write(cwd.join(".claude/settings.local.json"), line("echo local")).unwrap();
        assert!(terminal_args("claude", &cwd, &[], &on).is_empty());
        std::fs::remove_file(cwd.join(".claude/settings.local.json")).unwrap();
        assert!(terminal_args("claude", &cwd, &[], &on).is_empty());
        // an omher account: its own config folder decides, not ~/.claude
        let work_dir = root.join(".omher/accounts/claude/work");
        std::fs::create_dir_all(&work_dir).unwrap();
        let work = [("CLAUDE_CONFIG_DIR".to_string(), work_dir.to_string_lossy().into_owned())];
        assert!(terminal_args("claude", &cwd, &work, &on).is_empty());
        std::fs::write(work_dir.join("settings.json"), line("echo work")).unwrap();
        assert!(terminal_args("claude", &cwd, &work, &on)[1].to_str().unwrap().contains("--statusline-relay work"));
        // omher's own CLAUDE_CONFIG_DIR, inherited by a session without an account
        let inherited = RelayHost { claude_config: Some(work_dir.clone()), ..host(&home, false, false) };
        assert_eq!(terminal_args("claude", &cwd, &[], &inherited).len(), 2);
        std::fs::write(home.join(".claude/settings.json"), line("echo mine")).unwrap();
        // Windows and an AppImage: no --settings, no relay, even with a line of their own
        assert!(terminal_args("claude", &cwd, &[], &host(&home, true, false)).is_empty());
        assert!(terminal_args("claude", &cwd, &[], &host(&home, false, true)).is_empty());
        // every other agent, and a folder that is not an omher account: nothing
        for agent in ["codex", "omo", "dsh", "omh", "pi", "omp", "grok", "opencode", "gemini", "shell", "claude -p", ""] {
            assert!(terminal_args(agent, &cwd, &[], &on).is_empty(), "{agent}");
        }
        assert!(terminal_args("claude", &cwd, &[("CLAUDE_CONFIG_DIR".into(), root.join("Not An Account").to_string_lossy().into_owned())], &on).is_empty());
        assert_eq!(terminal_args("claude", &cwd, &[], &on).len(), 2);
    }

    #[test]
    fn the_shell_prefix_is_joined_as_claude_code_joins_it() {
        assert_eq!(with_shell_prefix(None, "echo hi"), "echo hi");
        assert_eq!(with_shell_prefix(Some(""), "echo hi"), "echo hi");
        assert_eq!(with_shell_prefix(Some("/usr/local/bin/wrap"), "echo hi"), "/usr/local/bin/wrap 'echo hi'");
        // the flags after the last ` -` stay bare (Claude Code's `lastIndexOf(" -")`)
        assert_eq!(with_shell_prefix(Some("/opt/my wrap -q --x"), "echo 'a'"), "'/opt/my wrap -q' --x 'echo '\"'\"'a'\"'\"''");
        assert_eq!(with_shell_prefix(Some("/opt/wrap"), ""), "/opt/wrap ''");
        assert_eq!(with_shell_prefix(Some("-x"), "ls"), "-x ls");
    }

    #[cfg(unix)]
    #[test]
    fn the_relay_passes_stdin_through_and_prints_the_person_s_output_unchanged() {
        let root = tmp("relay");
        let (home, config, project) = (root.join("home"), root.join("config"), root.join("project"));
        for d in [&home, &config, &project] {
            std::fs::create_dir_all(d).unwrap();
        }
        let input = json!({"workspace": {"project_dir": project}, "rate_limits": {"seven_day": {"used_percentage": 6, "resets_at": 4102444800u64}}}).to_string() + "\n";
        // no status line of their own: nothing printed, but the record is written
        assert_eq!(relay(input.as_bytes(), &home, Some("default"), &config, None, None), (Vec::new(), 0));
        let rec = read(&home, "default");
        assert_eq!(rec["windows"]["seven_day"], json!({"used_percent": 6.0, "resets_at": 4102444800.0}));
        assert_eq!(rec["source"], json!("terminal"));
        // their command gets the same bytes on stdin; its stdout comes back byte for byte (colours, no trailing newline)
        let cmd = "cat > \"$0.in\"; printf '\\033[2mline\\033[0m one\\n  two'".replace("$0", &root.join("seen").to_string_lossy());
        std::fs::write(config.join("settings.json"), json!({"statusLine": {"type": "command", "command": cmd}}).to_string()).unwrap();
        let digest = line_digest(&config, &cmd, None);
        let (out, code) = relay(input.as_bytes(), &home, Some("work"), &config, Some(&digest), None);
        assert_eq!(out, b"\x1b[2mline\x1b[0m one\n  two");
        assert_eq!(code, 0);
        assert_eq!(std::fs::read(root.join("seen.in")).unwrap(), input.as_bytes());
        assert!(record_path(&home, "work").unwrap().exists());
        // an account omher does not give: the line still runs, nothing is recorded, and never as `default`
        std::fs::remove_file(record_path(&home, "default").unwrap()).unwrap();
        for bad in [None, Some(""), Some("Work"), Some("../x")] {
            assert_eq!(relay(input.as_bytes(), &home, bad, &config, Some(&digest), None).0, b"\x1b[2mline\x1b[0m one\n  two", "{bad:?}");
        }
        assert!(!record_path(&home, "default").unwrap().exists());
        // The input can never select a command, even when it points at a real project.
        std::fs::create_dir_all(project.join(".claude")).unwrap();
        std::fs::write(project.join(".claude/settings.json"), json!({"statusLine": {"type": "command", "command": "echo project"}}).to_string()).unwrap();
        assert_eq!(relay(input.as_bytes(), &home, Some("default"), &config, Some(&digest), None).0, b"\x1b[2mline\x1b[0m one\n  two");
        std::fs::write(config.join("settings.json"), json!({"statusLine":{"type":"command","command":"echo changed"}}).to_string()).unwrap();
        for old in [None, Some(digest.as_str())] {
            assert_eq!(relay(input.as_bytes(), &home, Some("default"), &config, old, None).0, b"");
        }
        // CLAUDE_CODE_SHELL_PREFIX: the command runs through the prefix, as Claude Code runs it
        let wrap = root.join("wrap.sh");
        std::fs::write(&wrap, "#!/bin/sh\nprintf 'wrapped:'\nexec /bin/sh -c \"$1\"\n").unwrap();
        std::fs::set_permissions(&wrap, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let digest = line_digest(&config, "echo changed", Some(&wrap.to_string_lossy()));
        assert_eq!(relay(input.as_bytes(), &home, Some("default"), &config, Some(&digest), None).0, b"");
        assert_eq!(relay(input.as_bytes(), &home, Some("default"), &config, Some(&digest), Some(&wrap.to_string_lossy())).0, b"wrapped:changed\n");
    }

    #[cfg(unix)]
    #[test]
    fn bounded_status_line_does_not_deadlock_on_full_pipes() {
        let input = vec![b'x'; RELAY_INPUT as usize];
        assert_eq!(limited(input.as_slice(), RELAY_INPUT - 1), None);
        assert!(run_user("printf '%70000s' a", &input, None).is_none());
        let before = std::time::Instant::now();
        assert_eq!(run_user("sleep 10", &input, None), None);
        assert!(before.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn a_failing_command_prints_what_it_prints_without_the_relay() {
        let root = tmp("failing");
        let (home, config) = (root.join("home"), root.join("config"));
        std::fs::create_dir_all(&config).unwrap();
        for cmd in ["echo partial; exit 3", "exit 1", "no-such-program-omher-test", "printf 'x'; kill -9 $$"] {
            std::fs::write(config.join("settings.json"), json!({"statusLine": {"type": "command", "command": cmd}}).to_string()).unwrap();
            // what Claude Code itself would get from `sh -c <cmd>` with the same stdin
            let mut direct = Command::new("/bin/sh").arg("-c").arg(cmd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
            // a command that exits without reading its stdin closes the pipe first (EPIPE on Linux); Claude Code and
            // the relay both ignore that, so the reference run does too
            let _ = direct.stdin.take().unwrap().write_all(b"{}");
            let d = direct.wait_with_output().unwrap();
            let (out, code) = relay(b"not json at all", &home, Some("default"), &config, Some(&line_digest(&config, cmd, None)), None);
            assert_eq!(out, d.stdout, "{cmd}");
            assert_eq!(code, d.status.code().unwrap_or(1), "{cmd}");
        }
        // input that is not JSON records nothing
        assert!(!home.join(".omher/usage/claude/default.json").exists());
    }
}

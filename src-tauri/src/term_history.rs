//! What a terminal showed, kept across an omher restart. The page serializes each TERMINALS session's and each
//! bottom-panel tab's buffer (`@xterm/addon-serialize`) and hands the text here; it is written only under omher's own
//! folder, one file per terminal: `<home>/.omher/term-history/<key>.txt`, where the key is a SESSIONS id (`s` and
//! digits) or a panel tab (`panel-` and digits), never a path from the page. A file is readable by its owner only
//! (0600), holds at most the last [`MAX_LINES`] lines and [`MAX_BYTES`] bytes, and is never followed through a link.
//! It is removed when its terminal is closed, the files of terminals no longer listed are removed when omher starts,
//! and Settings › Terminal clears the current browser or desktop. Each browser also has a private clear revision.

use crate::remote_web::{row_key, storage_key, storage_scope};
use crate::session_files::directory;
use std::collections::BTreeMap;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

// Serialize a clear with saves, and compare timestamps only within the same
// browser clock. The empty key belongs to the desktop.
static CLEARED_AT: Mutex<BTreeMap<String, f64>> = Mutex::new(BTreeMap::new());

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Lines kept of one terminal (its newest).
pub const MAX_LINES: usize = 2000;
/// Bytes kept of one terminal (its newest, cut at a line).
pub const MAX_BYTES: usize = 1024 * 1024;

/// `<home>/.omher/term-history`.
pub fn root(home: &Path) -> PathBuf {
    home.join(".omher").join("term-history")
}

/// A key as the page makes it: a SESSIONS id (`s` and 1 to 9 digits) or a panel tab (`panel-` and 1 to 9 digits).
pub fn valid_key(key: &str) -> bool {
    if let Some((_, name)) = storage_key(key) {
        return row_key(name) || crate::remote_web::panel_file_key(name);
    }
    let digits = |d: &str| (1..=9).contains(&d.len()) && d.bytes().all(|b| b.is_ascii_digit());
    key.strip_prefix("panel-").map_or_else(|| key.strip_prefix('s').is_some_and(digits), digits)
}

fn file_of(home: &Path, key: &str) -> Result<PathBuf, String> {
    if !valid_key(key) {
        return Err("bad terminal key".into());
    }
    Ok(root(home).join(format!("{key}.txt")))
}

/// The newest part of `text`: at most [`MAX_LINES`] lines and [`MAX_BYTES`] bytes, starting at a line.
pub fn tail(text: &str) -> &str {
    let mut start = 0;
    if text.len() > MAX_BYTES {
        let mut cut = text.len() - MAX_BYTES;
        while !text.is_char_boundary(cut) {
            cut += 1;
        }
        start = text[cut..].find('\n').map_or(text.len(), |i| cut + i + 1);
    }
    let kept = &text[start..];
    let lines = kept.matches('\n').count() + 1;
    if lines <= MAX_LINES {
        return kept;
    }
    let mut skip = lines - MAX_LINES;
    for (i, b) in kept.bytes().enumerate() {
        if b == b'\n' {
            skip -= 1;
            if skip == 0 {
                return &kept[i + 1..];
            }
        }
    }
    kept
}

fn checked_root(home: &Path, create: bool) -> Result<bool, String> {
    if !home.is_absolute() {
        return Err("expected an absolute home folder".into());
    }
    Ok(directory(&home.join(".omher"), create)? && directory(&root(home), create)?)
}

fn scope(key: &str) -> &str {
    storage_key(key).map(|(owner, _)| owner).unwrap_or("")
}

fn check_file(meta: &fs::Metadata) -> Result<(), String> {
    if !meta.is_file() {
        return Err("not a terminal history file".into());
    }
    #[cfg(unix)]
    if meta.uid() != unsafe { libc::geteuid() } || meta.mode() & 0o077 != 0 || meta.nlink() != 1 {
        return Err("untrusted terminal history file".into());
    }
    Ok(())
}

fn existing(file: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(file) {
        Ok(meta) => check_file(&meta).map(|_| true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

pub fn save(home: &Path, key: &str, text: &str, since: f64) -> Result<(), String> {
    let file = file_of(home, key)?;
    let cleared = CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner());
    if !since.is_finite() || since <= cleared.get(scope(key)).copied().unwrap_or(0.0) {
        return Ok(());
    }
    checked_root(home, true)?;
    let owner = scope(key);
    if !owner.is_empty() {
        let last = revision(home, owner)?;
        if since <= last.unsigned_abs() as f64 {
            return Ok(());
        }
        if last < 0 || cleared.contains_key(owner) || since != last as f64 + 1.0 {
            return Err("terminal history changed in another tab".into());
        }
    }
    existing(&file)?;
    replace(home, key, &file, tail(text).as_bytes())
}

fn replace(home: &Path, key: &str, file: &Path, bytes: &[u8]) -> Result<(), String> {
    let suffix = getrandom::u64().map_err(|e| e.to_string())?;
    let tmp = root(home).join(format!(".{key}.{suffix:x}.tmp"));
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    o.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    let mut f = o.open(&tmp).map_err(|e| e.to_string())?;
    let written = f.write_all(bytes).and_then(|_| f.sync_all());
    drop(f);
    written.and_then(|_| fs::rename(&tmp, file)).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

pub fn read(home: &Path, key: &str, since: Option<f64>) -> Result<Option<(String, f64)>, String> {
    let file = file_of(home, key)?;
    let cleared = CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner());
    if !checked_root(home, false)? || !existing(&file)? {
        return Ok(None);
    }
    let owner = scope(key);
    if !owner.is_empty() && (cleared.contains_key(owner) || !current(home, owner, since)?) {
        return Ok(None);
    }
    let mut o = fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    o.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let f = o.open(file).map_err(|e| e.to_string())?;
    let meta = f.metadata().map_err(|e| e.to_string())?;
    check_file(&meta)?;
    let at = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_secs_f64()).unwrap_or(0.0);
    let mut buf = Vec::new();
    f.take(MAX_BYTES as u64).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    Ok(Some((tail(&text).to_string(), at)))
}

fn remove_file(home: &Path, key: &str) -> Result<(), String> {
    let file = file_of(home, key)?;
    if !checked_root(home, false)? || !existing(&file)? {
        return Ok(());
    }
    match fs::remove_file(&file) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

fn current(home: &Path, owner: &str, since: Option<f64>) -> Result<bool, String> {
    let last = revision(home, owner)?;
    Ok(last >= 0 && since == Some(last as f64 + 1.0))
}

pub fn remove(home: &Path, key: &str, since: Option<f64>) -> Result<(), String> {
    let cleared = CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner());
    let owner = scope(key);
    if !owner.is_empty() && checked_root(home, false)? && (cleared.contains_key(owner) || !current(home, owner, since)?) {
        return Err("terminal history changed in another tab".into());
    }
    remove_file(home, key)
}

fn prune_scope(home: &Path, owner: &str, keep: &[String]) -> Result<(), String> {
    if !checked_root(home, false)? {
        return Ok(());
    }
    let mut failure = None;
    for entry in fs::read_dir(root(home)).map_err(|e| e.to_string())? {
        let name = entry.map_err(|e| e.to_string())?.file_name();
        if let Some(key) = name.to_str().and_then(|s| s.strip_suffix(".txt")) {
            if valid_key(key) && scope(key) == owner && !keep.iter().any(|k| k == key) {
                if let Err(e) = remove_file(home, key) {
                    failure = Some(e);
                }
            }
        }
    }
    failure.map_or(Ok(()), Err)
}

pub fn prune(home: &Path, keep: &[String]) -> Result<(), String> {
    let _guard = CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner());
    prune_scope(home, "", keep)
}

fn clear_scope(home: &Path, owner: &str, through: f64) -> Result<(), String> {
    let mut cleared = CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner());
    let last = cleared.entry(owner.to_string()).or_default();
    *last = through.max(*last);
    prune_scope(home, owner, &[])
}

pub fn clear(home: &Path) -> Result<(), String> {
    clear_scope(home, "", now_ms())
}

// A web clear can be retried from another tab, or after the relay and the host
// restart. A negative revision means the deletion has not finished yet.
fn revision_file(home: &Path, owner: &str) -> PathBuf {
    root(home).join(format!(".{owner}.clear"))
}

fn revision(home: &Path, owner: &str) -> Result<i64, String> {
    let file = revision_file(home, owner);
    if !existing(&file)? {
        return Ok(0);
    }
    let mut o = fs::OpenOptions::new();
    o.read(true);
    #[cfg(unix)]
    o.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let f = o.open(file).map_err(|e| e.to_string())?;
    check_file(&f.metadata().map_err(|e| e.to_string())?)?;
    let mut s = String::new();
    f.take(32).read_to_string(&mut s).map_err(|e| e.to_string())?;
    s.parse::<i64>().ok().filter(|n| *n != 0 && n.unsigned_abs() < (1 << 53) - 1)
        .ok_or_else(|| "invalid terminal history revision".into())
}

fn mark(home: &Path, owner: &str, value: i64) -> Result<(), String> {
    replace(home, owner, &revision_file(home, owner), value.to_string().as_bytes())?;
    #[cfg(unix)]
    sync_revision_dir(home)?;
    Ok(())
}

#[cfg(unix)]
fn sync_revision_dir(home: &Path) -> Result<(), String> {
    #[cfg(all(test, unix))]
    if tests::FAIL_SYNC_ON.with(|n| n.replace(n.get().saturating_sub(1)) == 1) {
        return Err("directory sync failed".into());
    }
    fs::File::open(root(home)).and_then(|d| d.sync_all()).map_err(|e| e.to_string())
}

pub fn clear_web(home: &Path, owner: &str, through: f64) -> Result<(), String> {
    if !storage_scope(owner) || through.fract() != 0.0 || through <= 0.0 || through >= 9_007_199_254_740_991.0 {
        return Err("missing browser history boundary".into());
    }
    let mut cleared = CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner());
    checked_root(home, true)?;
    let last = revision(home, owner)?;
    let cutoff = last.unsigned_abs() as f64;
    if through < cutoff.max(cleared.get(owner).copied().unwrap_or_default()) {
        return Err("terminal history changed in another tab".into());
    }
    if last > 0 && through == cutoff {
        // The rename may have succeeded before directory sync failed. Never prune newer output on retry.
        if cleared.contains_key(owner) {
            #[cfg(unix)]
            sync_revision_dir(home)?;
            cleared.remove(owner);
        }
        return Ok(());
    }
    // Even if the disk is full, block old in-flight writes until a retry.
    cleared.insert(owner.to_owned(), through);
    mark(home, owner, -(through as i64))?;
    prune_scope(home, owner, &[])?;
    mark(home, owner, through as i64)?;
    cleared.remove(owner);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A page that turned history on long after any clear a test makes (the clear time is process-wide).
    const ON: f64 = f64::MAX;

    fn home(tag: &str) -> PathBuf {
        let h = std::env::temp_dir().join(format!("omher-term-history-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&h);
        fs::create_dir_all(&h).unwrap();
        h.canonicalize().unwrap()
    }

    #[test]
    fn keys_are_session_ids_or_panel_tabs_only() {
        for ok in ["s1", "s123456789", "panel-1", "panel-42"] {
            assert!(valid_key(ok), "{ok}");
        }
        for bad in ["", "s", "s1234567890", "panel-", "panel-x", "x1", "../s1", "s1/..", "s1.txt", "panel-1/../../a", "S1", " s1", "panel-1 "] {
            assert!(valid_key(bad) == false, "{bad}");
        }
    }

    #[test]
    fn saves_owner_only_inside_its_folder_and_reads_back() {
        let h = home("save");
        save(&h, "s3", "one\r\ntwo\r\n", ON).unwrap();
        let f = h.join(".omher/term-history/s3.txt");
        assert_eq!(fs::read_to_string(&f).unwrap(), "one\r\ntwo\r\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
        }
        save(&h, "s3", "three", ON).unwrap();
        assert_eq!(read(&h, "s3", None).unwrap().unwrap().0, "three");
        assert!(read(&h, "s4", None).unwrap().is_none());
        save(&h, "panel-2", "p", ON).unwrap();
        // only <key>.txt files sit in the folder: no temp file is left behind
        let mut names: Vec<String> = fs::read_dir(root(&h)).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        assert_eq!(names, ["panel-2.txt", "s3.txt"]);
        for bad in ["../s1", "s1/../../x", "/etc/passwd", "panel-../x"] {
            assert!(save(&h, bad, "x", ON).is_err(), "{bad}");
            assert!(read(&h, bad, None).is_err(), "{bad}");
            assert!(remove(&h, bad, None).is_err(), "{bad}");
        }
        assert!(!h.join("x.txt").exists() && !h.join(".omher/x.txt").exists());
        let _ = fs::remove_dir_all(&h);
    }

    #[test]
    fn keeps_only_the_newest_lines_and_bytes_cut_at_a_line() {
        let many: String = (0..MAX_LINES + 500).map(|i| format!("line {i}\r\n")).collect();
        let t = tail(&many);
        assert!(t.starts_with("line 501\r\n"), "{}", &t[..20]);
        assert_eq!(t.matches('\n').count() + 1, MAX_LINES);
        let wide = format!("{}\n", "가".repeat(400));
        let big: String = wide.repeat(1000); // 1.2 MB of multi-byte text, 1000 lines
        let t = tail(&big);
        assert!(t.len() <= MAX_BYTES);
        assert!(t.starts_with('가') && t.ends_with('\n'));
        let h = home("cap");
        save(&h, "s1", &big, ON).unwrap();
        assert!(fs::metadata(h.join(".omher/term-history/s1.txt")).unwrap().len() as usize <= MAX_BYTES);
        let _ = fs::remove_dir_all(&h);
    }

    #[test]
    fn close_prune_and_clear_remove_only_terminal_files() {
        let h = home("prune");
        for k in ["s1", "s2", "panel-1", "panel-2"] {
            save(&h, k, "x", ON).unwrap();
        }
        fs::write(root(&h).join("notes.md"), "keep").unwrap();
        remove(&h, "s1", None).unwrap();
        remove(&h, "s1", None).unwrap();
        prune(&h, &["s2".into(), "panel-2".into()]).unwrap();
        assert!(!root(&h).join("panel-1.txt").exists());
        assert!(root(&h).join("s2.txt").exists() && root(&h).join("panel-2.txt").exists());
        clear(&h).unwrap();
        assert!(!root(&h).join("s2.txt").exists() && !root(&h).join("panel-2.txt").exists());
        assert!(root(&h).join("notes.md").exists(), "only terminal files are touched");
        let _ = fs::remove_dir_all(&h);
    }

    #[test]
    fn a_write_sent_before_history_was_turned_off_never_makes_the_file_again() {
        let h = home("off");
        let before = now_ms();
        save(&h, "s7", "kept", before).unwrap();
        // the page sent a write while history was on; the person turns it off before it arrives
        std::thread::sleep(std::time::Duration::from_millis(5));
        clear(&h).unwrap();
        save(&h, "s7", "late", before).unwrap();
        assert!(!root(&h).join("s7.txt").exists());
        // A parallel test can clear a different home after now_ms() but before save().
        // ON is later than every test's process-wide cutoff.
        save(&h, "s7", "again", ON).unwrap();
        assert_eq!(read(&h, "s7", None).unwrap().unwrap().0, "again");
        let _ = fs::remove_dir_all(&h);
    }

    #[cfg(unix)]
    #[test]
    fn history_cleanup_refuses_redirected_parents_and_unrelated_temporary_files() {
        let home = home("ancestor");
        let elsewhere = home.join("elsewhere");
        fs::create_dir_all(elsewhere.join("term-history")).unwrap();
        let other = elsewhere.join("term-history/s1.txt");
        fs::write(&other, "keep").unwrap();
        std::os::unix::fs::symlink(&elsewhere, home.join(".omher")).unwrap();
        assert!(remove(&home, "s1", None).is_err());
        assert!(prune(&home, &[]).is_err());
        assert_eq!(fs::read_to_string(other).unwrap(), "keep");
        fs::remove_file(home.join(".omher")).unwrap();
        fs::create_dir_all(root(&home)).unwrap();
        let old_tmp = root(&home).join(".s1.tmp");
        fs::write(&old_tmp, "keep").unwrap();
        save(&home, "s1", "new", ON).unwrap();
        assert_eq!(fs::read_to_string(old_tmp).unwrap(), "keep");
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn phone_clear_uses_its_own_clock_and_does_not_clear_other_viewers() {
        let h = home("two-phones");
        let owner = "w2123456789abcdef0123456789abcdef";
        let a = format!("{owner}-rabcdefgh23");
        let b = "w3123456789abcdef0123456789abcdef-rabcdefgh23";
        save(&h, &a, "a", 1.0).unwrap();
        save(&h, b, "b", 1.0).unwrap();
        save(&h, "s1", "c", ON).unwrap();
        assert!(clear_web(&h, "", 10.0).is_err());
        clear_web(&h, owner, 9001.0).unwrap();
        save(&h, &a, "too late", 9000.0).unwrap();
        assert!(read(&h, &a, Some(9002.0)).unwrap().is_none());
        assert_eq!(read(&h, b, Some(1.0)).unwrap().unwrap().0, "b");
        assert_eq!(read(&h, "s1", None).unwrap().unwrap().0, "c");
        save(&h, &a, "back", 9002.0).unwrap();
        assert_eq!(read(&h, &a, Some(9002.0)).unwrap().unwrap().0, "back");
        fs::remove_dir_all(h).unwrap();
    }

    #[test]
    fn delayed_clear_from_a_second_tab_does_not_remove_new_output() {
        let home = home("another-tab");
        let owner = "w4123456789abcdef0123456789abcdef";
        let key = format!("{owner}-rabcdefgh23");
        clear_web(&home, owner, 103.0).unwrap();
        save(&home, &key, "kept", 104.0).unwrap();
        clear_web(&home, owner, 103.0).unwrap();
        assert_eq!(read(&home, &key, Some(104.0)).unwrap().unwrap().0, "kept");
        assert!(clear_web(&home, owner, 102.0).is_err());
        assert!(remove(&home, &key, Some(1.0)).is_err());
        assert!(read(&home, &key, Some(1.0)).unwrap().is_none());
        assert!(save(&home, &key, "premature", 105.0).is_err());
        assert_eq!(read(&home, &key, Some(104.0)).unwrap().unwrap().0, "kept");
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn a_restarted_server_rejects_saves_from_before_clear() {
        let home = home("restart");
        let owner = "w5123456789abcdef0123456789abcdef";
        let key = format!("{owner}-rabcdefgh23");
        clear_web(&home, owner, 500.0).unwrap();
        CLEARED_AT.lock().unwrap_or_else(|e| e.into_inner()).remove(owner);
        save(&home, &key, "old", 499.0).unwrap();
        assert!(read(&home, &key, Some(501.0)).unwrap().is_none());
        save(&home, &key, "new", 501.0).unwrap();
        assert_eq!(read(&home, &key, Some(501.0)).unwrap().unwrap().0, "new");
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn an_interrupted_clear_blocks_restore_until_removal_finishes() {
        let home = home("pending");
        let owner = "w6123456789abcdef0123456789abcdef";
        let key = format!("{owner}-rabcdefgh23");
        save(&home, &key, "private", 1.0).unwrap();
        mark(&home, owner, -41).unwrap();
        assert!(read(&home, &key, Some(1.0)).unwrap().is_none());
        assert!(read(&home, &key, Some(42.0)).unwrap().is_none());
        assert!(save(&home, &key, "early", 42.0).is_err());
        clear_web(&home, owner, 41.0).unwrap();
        assert!(!file_of(&home, &key).unwrap().exists());
        save(&home, &key, "new", 42.0).unwrap();
        assert_eq!(read(&home, &key, Some(42.0)).unwrap().unwrap().0, "new");
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    thread_local! {
        pub(super) static FAIL_SYNC_ON: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
    }

    #[cfg(unix)]
    #[test]
    fn retry_after_the_final_directory_sync_fails_unblocks_the_next_revision() {
        let home = home("sync-retry");
        let owner = "w7123456789abcdef0123456789abcdef";
        let key = format!("{owner}-rabcdefgh23");
        save(&home, &key, "old", 1.0).unwrap();
        FAIL_SYNC_ON.set(2);
        assert_eq!(clear_web(&home, owner, 41.0), Err("directory sync failed".into()));
        assert_eq!(revision(&home, owner).unwrap(), 41);
        assert!(!file_of(&home, &key).unwrap().exists());
        assert!(save(&home, &key, "early", 42.0).is_err());
        FAIL_SYNC_ON.set(1);
        assert_eq!(clear_web(&home, owner, 41.0), Err("directory sync failed".into()));
        assert!(save(&home, &key, "still early", 42.0).is_err());
        assert_eq!(revision(&home, owner).unwrap(), 41);
        // A second host saw the positive revision and saved output while this one was retrying.
        replace(&home, &key, &file_of(&home, &key).unwrap(), b"other host").unwrap();
        assert!(read(&home, &key, Some(42.0)).unwrap().is_none());
        clear_web(&home, owner, 41.0).unwrap();
        assert_eq!(read(&home, &key, Some(42.0)).unwrap().unwrap().0, "other host");
        save(&home, &key, "new", 42.0).unwrap();
        clear_web(&home, owner, 41.0).unwrap();
        assert_eq!(read(&home, &key, Some(42.0)).unwrap().unwrap().0, "new");
        remove(&home, &key, Some(42.0)).unwrap();
        assert!(read(&home, &key, Some(42.0)).unwrap().is_none());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn desktop_prune_and_clear_leave_a_phones_history_untouched() {
        let h = home("web");
        assert!(!valid_key("w0123456789abcdef0123456789abcdef-panel-1"));
        assert!(valid_key("w0123456789abcdef0123456789abcdef-p0123456789abcdef0123456789abcdef"));
        let a = "w0123456789abcdef0123456789abcdef-rabcdefgh23";
        save(&h, a, "phone", 1.0).unwrap();
        save(&h, "s1", "desktop", ON).unwrap();
        clear(&h).unwrap();
        assert!(read(&h, "s1", None).unwrap().is_none());
        assert_eq!(read(&h, a, Some(1.0)).unwrap().unwrap().0, "phone");
        fs::remove_dir_all(h).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn refuses_links() {
        let h = home("links");
        let away = h.join("away");
        fs::create_dir_all(&away).unwrap();
        fs::create_dir_all(h.join(".omher")).unwrap();
        std::os::unix::fs::symlink(&away, root(&h)).unwrap();
        assert!(save(&h, "s1", "x", ON).is_err());
        assert!(read(&h, "s1", None).is_err());
        assert!(!away.join("s1.txt").exists());
        fs::remove_file(root(&h)).unwrap();
        fs::create_dir_all(root(&h)).unwrap();
        let target = away.join("t.txt");
        fs::write(&target, "secret").unwrap();
        std::os::unix::fs::symlink(&target, root(&h).join("s2.txt")).unwrap();
        assert!(save(&h, "s2", "x", ON).is_err());
        assert!(read(&h, "s2", None).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), "secret");
        let _ = fs::remove_dir_all(&h);
    }
}

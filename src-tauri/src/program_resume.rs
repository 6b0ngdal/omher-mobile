//! Program Resume Protocol, OSC 7577 revision 0.5: a program in an omher terminal can tell omher how to start it
//! again after omher restarts.
//!
//! - Every terminal start (Settings › Terminal "Programs may ask to restart", on by default) gets its own
//!   `OSC7577_TOKEN`: 32 characters of `[A-Za-z0-9_-]` from 192 random bits ([`new_token`]). A token omher itself
//!   inherited is never passed on (`sessions::command_for` removes it). The token lives in Rust only: it is in the
//!   program's environment and in this module's memory, never in a message to the page and never in a log.
//! - The session's reader hands every PTY read to [`Tap::feed`], which picks out `ESC ] 7577 ; body (ST | BEL)` and
//!   nothing else ([`Scanner`]). A report is checked in the spec's order: the mac (SHA-256 of the body before `:mac=`,
//!   then `:`, then the token) and the time (within [`TIME_WINDOW`] of the clock and never earlier than the last
//!   accepted report of the same pid) first, and a report cut short or longer than [`MAX_BODY`] bytes is **ignored**
//!   ([`verify`]). So is a replay: a body already accepted for that pid at its last time (the spec's own example sends
//!   `argv` then `clear=1` at one time, so a copy of the first must not undo the second); a different body at that same
//!   time still applies, in order. Then the strict parse ([`parse`]) and the pid check (alive, this user, the terminal's first process
//!   or one of its descendants); a failure **rejects** the report and removes its owner's record.
//! - An accepted report is the terminal's one record ([`Record`]: argv, cwd, pid, its start time, the user), keyed by
//!   the TERMINALS row's link id, written at once to `~/.omher/resume/resume.json` (dir 0700, file 0600). It goes on
//!   `clear=1`, on a rejection, when its owner exits while the terminal lives on ([`OWNER_GRACE`]), and when the
//!   terminal ends for good or its row is closed. It stays when omher quits or crashes.
//! - Restoring ([`Store::take`], [`Launch`]): the record leaves the store before anything starts (one-shot; a failed
//!   resume is not retried). omher starts the person's shell in the record's cwd and, once it is at its first prompt,
//!   types one fixed line: `'<omher>' --resume-exec '<launch file>'`. The argv is in that one-use 0600 launch file;
//!   [`resume_exec`] checks it is this user's private file, deletes it, and starts the program with each element as
//!   one argument (`exec`, never shell source: `$(…)` and `a; b` stay text). No resume as root; not on Windows.
#![cfg_attr(not(unix), allow(dead_code))]

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// The environment variable a program finds its token in.
pub const TOKEN_ENV: &str = "OSC7577_TOKEN";
/// Longest report body read; a longer one is ignored.
pub const MAX_BODY: usize = 4096;
/// A report's `time` may differ from the clock by at most this many seconds.
pub const TIME_WINDOW: u64 = 60;
/// At most this many different reports of one pid are accepted at one time; more are ignored.
pub const MAX_SAME_TIME: usize = 64;
/// At most this many argv elements.
pub const MAX_ARGV: usize = 128;
/// At most this many records are kept.
pub const MAX_RECORDS: usize = 256;
/// A record's owner that exits while its terminal lives on loses its record after this long.
pub const OWNER_GRACE: Duration = Duration::from_secs(2);
/// The flag `main.rs` hands to [`resume_exec`].
pub const EXEC_FLAG: &str = "--resume-exec";

// ---------------------------------------------------------------------------------------------
// Token and encodings
// ---------------------------------------------------------------------------------------------

const B64URL: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64STD: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// A new token: 24 random bytes (192 bits) as 32 characters of `[A-Za-z0-9_-]`. `None` when the system has no
/// randomness to give (the terminal then gets no token).
pub fn new_token() -> Option<String> {
    let mut b = [0u8; 24];
    getrandom::fill(&mut b).ok()?;
    let mut s = String::with_capacity(32);
    for c in b.chunks(3) {
        let n = (c[0] as u32) << 16 | (c[1] as u32) << 8 | c[2] as u32;
        for k in (0..4).rev() {
            s.push(B64URL[((n >> (6 * k)) & 63) as usize] as char);
        }
    }
    Some(s)
}

/// Standard base64 with optional padding; padding that is present must be the right amount, and the unused bits of
/// the last character must be zero.
pub fn b64_decode(s: &str) -> Option<Vec<u8>> {
    let b = s.as_bytes();
    let body = b.iter().position(|c| *c == b'=').map_or(b, |i| &b[..i]);
    let pad = b.len() - body.len();
    if b[body.len()..].iter().any(|c| *c != b'=') || body.len() % 4 == 1 {
        return None;
    }
    if pad > 0 && (body.len() + pad) % 4 != 0 {
        return None;
    }
    let val = |c: u8| B64STD.iter().position(|x| *x == c).map(|v| v as u32);
    let mut out = Vec::with_capacity(body.len() * 3 / 4);
    for chunk in body.chunks(4) {
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() {
            n |= val(*c)? << (18 - 6 * i);
        }
        let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
        let keep = chunk.len() * 6 / 8;
        // the bits past the last whole byte must be zero (one encoding per value)
        let used = chunk.len() * 6;
        if used % 8 != 0 && (n >> (24 - used)) & ((1 << (used % 8)) - 1) != 0 {
            return None;
        }
        out.extend_from_slice(&bytes[..keep]);
    }
    Some(out)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// The mac of `prefix` (the body before `:mac=`) under `token`.
pub fn mac(prefix: &[u8], token: &str) -> String {
    let mut h = Sha256::new();
    h.update(prefix);
    h.update(b":");
    h.update(token.as_bytes());
    hex(&h.finalize())
}

/// Text with a control character (C0, DEL, C1) is refused.
fn has_control(s: &str) -> bool {
    s.chars().any(|c| (c as u32) < 0x20 || (0x7f..=0x9f).contains(&(c as u32)))
}

/// `s` with control characters and direction overrides shown as `\uXXXX`, for display.
pub fn escaped(s: &str) -> String {
    s.chars()
        .map(|c| {
            let u = c as u32;
            if u < 0x20 || (0x7f..=0x9f).contains(&u) || (0x200e..=0x200f).contains(&u) || (0x202a..=0x202e).contains(&u) || (0x2066..=0x2069).contains(&u) {
                format!("\\u{u:04X}")
            } else {
                c.to_string()
            }
        })
        .collect()
}

// ---------------------------------------------------------------------------------------------
// Scanner: OSC 7577 only
// ---------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum St {
    Ground,
    Esc,
    /// matched this many bytes of `7577;` after `ESC ]`
    Prefix(usize),
    Body,
    BodyEsc,
    /// longer than [`MAX_BODY`]: skipped to its end, ignored
    Over,
    OverEsc,
}

/// Picks whole `ESC ] 7577 ; body ST|BEL` bodies out of a byte stream that arrives in pieces.
pub struct Scanner {
    st: St,
    body: Vec<u8>,
}

impl Default for Scanner {
    fn default() -> Self {
        Scanner { st: St::Ground, body: Vec::new() }
    }
}

const PREFIX: &[u8] = b"7577;";

impl Scanner {
    /// Feed `bytes`; every whole body found is handed to `found`. A body cut short (another control byte, an ESC not
    /// followed by `\`) or too long never is.
    pub fn feed(&mut self, mut bytes: &[u8], found: &mut dyn FnMut(&[u8])) {
        while !bytes.is_empty() {
            if self.st == St::Ground {
                match bytes.iter().position(|b| *b == 0x1b) {
                    Some(i) => {
                        self.st = St::Esc;
                        bytes = &bytes[i + 1..];
                    }
                    None => return,
                }
                continue;
            }
            let b = bytes[0];
            bytes = &bytes[1..];
            self.st = match self.st {
                St::Ground => unreachable!(),
                St::Esc if b == b']' => St::Prefix(0),
                St::Esc if b == 0x1b => St::Esc,
                St::Esc => St::Ground,
                St::Prefix(n) if b == PREFIX[n] => {
                    if n + 1 == PREFIX.len() {
                        self.body.clear();
                        St::Body
                    } else {
                        St::Prefix(n + 1)
                    }
                }
                St::Prefix(_) if b == 0x1b => St::Esc,
                St::Prefix(_) => St::Ground,
                St::Body if b == 0x07 => {
                    found(&self.body);
                    St::Ground
                }
                St::Body if b == 0x1b => St::BodyEsc,
                // any other control byte cuts it short
                St::Body if b < 0x20 || b == 0x7f => St::Ground,
                St::Body if self.body.len() >= MAX_BODY => St::Over,
                St::Body => {
                    self.body.push(b);
                    St::Body
                }
                St::BodyEsc if b == b'\\' => {
                    found(&self.body);
                    St::Ground
                }
                St::BodyEsc if b == b']' => St::Prefix(0),
                St::BodyEsc if b == 0x1b => St::Esc,
                St::BodyEsc => St::Ground,
                St::Over if b == 0x07 => St::Ground,
                St::Over if b == 0x1b => St::OverEsc,
                St::Over if b < 0x20 => St::Ground,
                St::Over => St::Over,
                St::OverEsc if b == b']' => St::Prefix(0),
                St::OverEsc => St::Ground,
            };
            if self.st != St::Body && self.st != St::Over {
                // nothing to keep between sequences
                if matches!(self.st, St::Ground) {
                    self.body.clear();
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------------------------

/// What passed the mac and time checks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
    pub time: u64,
    /// the report's mac (64 hex digits): what tells a replay of an accepted body
    pub mac: String,
    /// the owner, when the body names a usable one (a rejection removes its record)
    pub pid: Option<u32>,
}

fn digits(v: &str) -> Option<u64> {
    if v.is_empty() || v.starts_with('0') || !v.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    v.parse().ok()
}

/// The mac and time checks, before anything else is read: `None` means the report is ignored. `stale` says whether a
/// report of a pid at a time with a mac is not to be applied: earlier than the last one accepted for that pid, or the
/// same body accepted already at that last time ([`Store::stale`]).
pub fn verify(body: &[u8], token: &str, now: u64, stale: &dyn Fn(u32, u64, &str) -> bool) -> Option<Verified> {
    if body.len() > MAX_BODY || body == b"?" {
        return None;
    }
    let at = body.windows(5).rposition(|w| w == b":mac=")?;
    let (prefix, sent) = (&body[..at], &body[at + 5..]);
    if sent.len() != 64 || !sent.iter().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c)) {
        return None;
    }
    let want = mac(prefix, token);
    // compared in full whatever differs first
    if want.bytes().zip(sent.iter()).fold(0u8, |acc, (a, b)| acc | (a ^ b)) != 0 {
        return None;
    }
    let text = std::str::from_utf8(prefix).ok()?;
    let pair = |k: &str| text.split(':').find_map(|p| p.strip_prefix(k).and_then(|r| r.strip_prefix('=')));
    let time = digits(pair("time")?)?;
    if time.abs_diff(now) > TIME_WINDOW {
        return None;
    }
    let pid = pair("pid").and_then(digits).and_then(|p| u32::try_from(p).ok());
    let sent = std::str::from_utf8(sent).ok()?;
    if pid.is_some_and(|p| stale(p, time, sent)) {
        return None;
    }
    Some(Verified { time, mac: sent.to_string(), pid })
}

/// What a verified report asks.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Report {
    Set { pid: u32, argv: Vec<String>, cwd: Option<String> },
    Clear { pid: u32 },
}

/// Why a verified report is rejected (its owner's record goes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reject {
    Malformed,
    Repeated,
    BadValue,
    Missing,
    TooMany,
    Need,
    Pid,
    Storage,
}

fn decode_text(v: &str) -> Result<String, Reject> {
    let b = b64_decode(v).ok_or(Reject::BadValue)?;
    let s = String::from_utf8(b).map_err(|_| Reject::BadValue)?;
    if has_control(&s) {
        return Err(Reject::BadValue);
    }
    Ok(s)
}

/// The strict parse of a verified body (everything before `:mac=`).
pub fn parse(prefix: &str) -> Result<Report, Reject> {
    let mut pairs: BTreeMap<&str, &str> = BTreeMap::new();
    for p in prefix.split(':') {
        let (k, v) = p.split_once('=').ok_or(Reject::Malformed)?;
        if k.is_empty() || !k.bytes().all(|b| b.is_ascii_lowercase()) {
            return Err(Reject::Malformed);
        }
        if !v.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.,+/=-".contains(&b)) {
            return Err(Reject::Malformed);
        }
        if k == "mac" || pairs.insert(k, v).is_some() {
            return Err(Reject::Repeated);
        }
    }
    const KNOWN: [&str; 6] = ["pid", "time", "argv", "cwd", "clear", "need"];
    if let Some(need) = pairs.get("need") {
        for n in need.split(',') {
            if !KNOWN.contains(&n) && n != "mac" {
                return Err(Reject::Need);
            }
        }
    }
    let pid = pairs.get("pid").ok_or(Reject::Missing).and_then(|v| digits(v).and_then(|p| u32::try_from(p).ok()).ok_or(Reject::BadValue))?;
    pairs.get("time").ok_or(Reject::Missing).and_then(|v| digits(v).ok_or(Reject::BadValue))?;
    match (pairs.get("argv"), pairs.get("clear")) {
        (Some(_), Some(_)) | (None, None) => Err(Reject::Missing),
        (None, Some(c)) => {
            if *c != "1" {
                return Err(Reject::BadValue);
            }
            Ok(Report::Clear { pid })
        }
        (Some(a), None) => {
            let parts: Vec<&str> = a.split(',').collect();
            if parts.len() > MAX_ARGV {
                return Err(Reject::TooMany);
            }
            let argv = parts.into_iter().map(decode_text).collect::<Result<Vec<_>, _>>()?;
            let first = &argv[0];
            let bare = !first.contains('/') && !first.starts_with('-');
            if first.is_empty() || !(first.starts_with('/') || bare) {
                return Err(Reject::BadValue);
            }
            let cwd = match pairs.get("cwd") {
                Some(c) => {
                    let c = decode_text(c)?;
                    if !c.starts_with('/') {
                        return Err(Reject::BadValue);
                    }
                    Some(c)
                }
                None => None,
            };
            Ok(Report::Set { pid, argv, cwd })
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

/// What omher reads of a process: its parent, its user and when it started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Proc {
    pub ppid: u32,
    pub uid: u32,
    pub start: i64,
}

#[cfg(target_os = "macos")]
pub fn proc_info(pid: u32) -> Option<Proc> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) };
    (n == size).then_some(Proc { ppid: info.pbi_ppid, uid: info.pbi_uid, start: info.pbi_start_tvsec as i64 * 1_000_000 + info.pbi_start_tvusec as i64 })
}

#[cfg(all(unix, not(target_os = "macos")))]
pub fn proc_info(pid: u32) -> Option<Proc> {
    use std::os::unix::fs::MetadataExt;
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rest: Vec<&str> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    // a zombie is gone
    if rest.first() == Some(&"Z") {
        return None;
    }
    let ppid = rest.get(1)?.parse().ok()?;
    let start = rest.get(19)?.parse().ok()?;
    let uid = std::fs::metadata(format!("/proc/{pid}")).ok()?.uid();
    Some(Proc { ppid, uid, start })
}

#[cfg(not(unix))]
pub fn proc_info(_pid: u32) -> Option<Proc> {
    None
}

/// The directory process `pid` is in, read from the system (never OSC 7).
#[cfg(target_os = "macos")]
fn proc_cwd(pid: u32) -> Option<String> {
    let mut info: libc::proc_vnodepathinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as libc::c_int;
    let n = unsafe { libc::proc_pidinfo(pid as libc::c_int, libc::PROC_PIDVNODEPATHINFO, 0, (&mut info as *mut libc::proc_vnodepathinfo).cast(), size) };
    if n != size {
        return None;
    }
    let raw: &[u8] = unsafe { std::slice::from_raw_parts(info.pvi_cdir.vip_path.as_ptr().cast(), 1024) };
    let end = raw.iter().position(|b| *b == 0)?;
    String::from_utf8(raw[..end].to_vec()).ok().filter(|s| s.starts_with('/') && !has_control(s))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn proc_cwd(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()?.to_str().map(str::to_string).filter(|s| s.starts_with('/') && !has_control(s))
}

#[cfg(not(unix))]
fn proc_cwd(_pid: u32) -> Option<String> {
    None
}

#[cfg(unix)]
fn my_uid() -> u32 {
    unsafe { libc::getuid() }
}

#[cfg(unix)]
pub fn is_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

#[cfg(not(unix))]
fn my_uid() -> u32 {
    0
}

#[cfg(not(unix))]
pub fn is_root() -> bool {
    false
}

/// A bottom-panel pane's record key as the page makes it (`panel-` and 1 to 9 digits, no leading zero: the pane id
/// the panel keeps across a restart, the same id its history is kept under). Only these and TERMINALS link ids are
/// record keys; a key is never a path.
pub fn is_panel_key(key: &str) -> bool {
    key.strip_prefix("panel-").is_some_and(|d| (1..=9).contains(&d.len()) && !d.starts_with('0') && d.bytes().all(|b| b.is_ascii_digit()))
}

/// The record key of a shell start: a TERMINALS Shell row's link id, or a bottom-panel pane's key, each checked;
/// both at once, or anything else, is none.
pub fn resume_key<'a>(link: Option<&'a str>, panel: Option<&'a str>) -> Option<&'a str> {
    match (link, panel) {
        (Some(l), None) if crate::term_link::is_link_id(l) => Some(l),
        (None, Some(p)) if is_panel_key(p) => Some(p),
        _ => None,
    }
}

// Only desktop records can be pruned from the desktop's list. A web host
// shares its store among viewers, so an absence from a list never deletes a row.
fn desktop_key(key: &str) -> bool {
    crate::term_link::is_link_id(key) || is_panel_key(key)
}

pub fn web_key(key: &str) -> Option<String> {
    if crate::term_link::is_link_id(key) {
        return Some(format!("web-{key}"));
    }
    let (_, panel) = crate::remote_web::storage_key(key)?;
    crate::remote_web::panel_file_key(panel).then(|| key.to_owned())
}

pub fn web_record(key: &str) -> bool {
    key.strip_prefix("web-").is_some_and(crate::term_link::is_link_id)
        || crate::remote_web::storage_key(key).is_some_and(|(_, name)| crate::remote_web::panel_file_key(name))
}

fn revision(record: &Record) -> String {
    // Includes both the random run id and the latest accepted report.
    format!("{:x}", Sha256::digest(serde_json::to_vec(record).expect("serializable record")))
}

/// Whether this machine takes part: unix, not as root.
pub fn supported() -> bool {
    cfg!(unix) && !is_root()
}

/// Process `pid` runs as this user and is `root` or one of its descendants. `info` reads a process.
pub fn owned_by_terminal(pid: u32, root: u32, uid: u32, info: &dyn Fn(u32) -> Option<Proc>) -> Option<Proc> {
    let me = info(pid)?;
    if me.uid != uid {
        return None;
    }
    let mut at = pid;
    let mut p = me;
    for _ in 0..256 {
        if at == root {
            return Some(me);
        }
        if p.ppid <= 1 || p.ppid == at {
            return None;
        }
        at = p.ppid;
        p = info(at)?;
    }
    None
}

// ---------------------------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------------------------

/// One terminal's record: what brings its program back.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub argv: Vec<String>,
    /// the report's `cwd`, else the owner's directory read from the system
    pub cwd: Option<String>,
    /// `cwd` came from the report: a gone folder then drops the record
    #[serde(default)]
    pub cwd_reported: bool,
    pub pid: u32,
    pub start: i64,
    pub uid: u32,
    pub time: u64,
    /// which start of the terminal it belongs to (a later start of the same row is another)
    #[serde(default)]
    pub run: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct File {
    #[serde(default)]
    records: BTreeMap<String, Record>,
}

/// The records, kept in `<dir>/resume.json`.
pub struct Store {
    dir: PathBuf,
    file: PathBuf,
    // Restoration can only discard records from this process's original desktop inventory.
    initial: BTreeMap<String, String>,
    inner: Mutex<Inner>,
}

#[derive(Default)]
struct Inner {
    records: BTreeMap<String, Record>,
    /// per pid: the time of the last accepted report, and the macs of the reports accepted at that time
    last: HashMap<u32, Last>,
    active: HashMap<String, Weak<TapState>>,
    starting: std::collections::BTreeSet<String>,
}

#[derive(Default)]
struct Last {
    time: u64,
    macs: Vec<String>,
}

impl Inner {
    /// A report of `pid` at `time` with `mac` was accepted: a later time forgets the macs of the one before.
    fn note(&mut self, pid: u32, time: u64, mac: &str) {
        let l = self.last.entry(pid).or_default();
        if l.time != time {
            *l = Last { time, macs: Vec::new() };
        }
        if !l.macs.iter().any(|m| m == mac) {
            l.macs.push(mac.to_string());
        }
    }
}

const LAUNCH_MAX: usize = MAX_BODY * 4;
const STORE_MAX: usize = MAX_RECORDS * LAUNCH_MAX;

fn untrusted() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "untrusted resume store")
}

fn private_dir(dir: &Path) -> io::Result<()> {
    if !dir.is_absolute() || dir.components().any(|c| c == std::path::Component::ParentDir) {
        return Err(untrusted());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, MetadataExt};
        if let Some(parent) = dir.parent().filter(|p| p.ends_with(".omher")) {
            std::fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
            let m = std::fs::symlink_metadata(parent)?;
            if !m.is_dir() || m.uid() != my_uid() || m.mode() & 0o022 != 0 {
                return Err(untrusted());
            }
        }
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        let m = std::fs::symlink_metadata(dir)?;
        if !m.is_dir() || m.uid() != my_uid() || m.mode() & 0o777 != 0o700 {
            return Err(untrusted());
        }
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(dir)?;
    Ok(())
}

fn read_private(path: &Path, max: usize) -> io::Result<Vec<u8>> {
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW | libc::O_NONBLOCK);
    let file = options.open(path)?;
    let m = file.metadata()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if m.uid() != my_uid() || m.mode() & 0o777 != 0o600 || m.nlink() != 1 {
            return Err(untrusted());
        }
    }
    if !m.is_file() || m.len() > max as u64 {
        return Err(untrusted());
    }
    let mut bytes = Vec::new();
    file.take(max as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > max {
        return Err(untrusted());
    }
    Ok(bytes)
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let tmp = path.with_extension(format!("tmp-{}", new_run()));
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(&tmp)?;
    let written = f.write_all(bytes).and_then(|_| f.sync_all());
    drop(f);
    if let Err(e) = written.and_then(|_| std::fs::rename(&tmp, path)) {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    std::fs::File::open(path.parent().ok_or_else(untrusted)?)?.sync_all()
}

fn launch_name(file: &Path) -> bool {
    file.file_name().and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix("launch-")?.strip_suffix(".json"))
        .is_some_and(|s| s.len() == 24 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}

fn load_records(file: &Path) -> io::Result<BTreeMap<String, Record>> {
    let b = match read_private(file, STORE_MAX) {
        Ok(b) => b,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(BTreeMap::new()),
        Err(e) => return Err(e),
    };
    let records = serde_json::from_slice::<File>(&b)?.records;
    if records.len() > MAX_RECORDS || records.iter().any(|(k, r)| {
        (!desktop_key(k) && !web_record(k)) || r.uid != my_uid()
            || r.argv.is_empty() || r.argv.len() > MAX_ARGV || r.argv.iter().any(|arg| has_control(arg))
            || r.cwd.as_deref().is_some_and(|c| !Path::new(c).is_absolute())
    }) {
        return Err(untrusted());
    }
    Ok(records)
}

/// `~/.omher/resume`.
pub fn default_dir(home: &Path) -> PathBuf {
    home.join(".omher").join("resume")
}

/// Only one viewer at a time may start a shell for this key. Dropping
/// the reservation before a successful spawn leaves the record intact.
pub struct ResumeStart {
    store: Arc<Store>,
    key: String,
    pub record: Option<Record>,
}

impl ResumeStart {
    pub fn consume(&self) -> Result<(), String> {
        let Some(expected) = &self.record else { return Ok(()) };
        let mut g = self.store.inner.lock().unwrap_or_else(|e| e.into_inner());
        if g.records.get(&self.key) != Some(expected) {
            return Err("terminal program changed".into());
        }
        self.store.update(&mut g, |records| { records.remove(&self.key); })
            .map_err(|_| "terminal program changed or could not be saved".into())
    }
}

impl Drop for ResumeStart {
    fn drop(&mut self) {
        self.store.inner.lock().unwrap_or_else(|e| e.into_inner()).starting.remove(&self.key);
    }
}

impl Store {
    pub fn reserve(self: &Arc<Self>, key: &str, take: bool, expected: Option<&str>) -> Result<ResumeStart, String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !web_record(key) || !Self::inactive(&g, key) {
            return Err("another viewer is starting or using this terminal".into());
        }
        self.reserve_record(&mut g, key, take, expected)
    }

    pub fn reserve_desktop(self: &Arc<Self>, key: &str, expected: &str) -> Result<ResumeStart, String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !crate::term_link::is_link_id(key) || !Self::inactive(&g, key) {
            return Err("this terminal is already starting or in use".into());
        }
        self.reserve_record(&mut g, key, true, Some(expected))
    }

    /// The lower panel reopens lazily. Its automatic restore may only run the
    /// exact program present at boot, never one written while the panel was hidden.
    pub fn reserve_panel(self: &Arc<Self>, key: &str) -> Result<ResumeStart, String> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !is_panel_key(key) || !Self::inactive(&g, key) {
            return Err("this pane is already starting or in use".into());
        }
        let expected = self.initial.get(key).map(String::as_str);
        self.reserve_record(&mut g, key, expected.is_some(), expected)
    }

    fn reserve_record(self: &Arc<Self>, g: &mut Inner, key: &str, take: bool, expected: Option<&str>) -> Result<ResumeStart, String> {
        private_dir(&self.dir).map_err(|e| e.to_string())?;
        g.records = load_records(&self.file).map_err(|e| e.to_string())?;
        let record = g.records.get(key).cloned();
        match (&record, take, expected) {
            (Some(r), true, Some(v)) if revision(r) == v => {}
            (None, false, None) => {}
            _ => return Err("terminal program changed, reload to check its current state".into()),
        }
        g.starting.insert(key.to_owned());
        Ok(ResumeStart { store: self.clone(), key: key.to_owned(), record })
    }

    pub fn open(dir: PathBuf) -> Arc<Store> {
        Self::open_for(dir, false)
    }

    pub fn open_for(dir: PathBuf, web: bool) -> Arc<Store> {
        // Separate capacity and file from desktop, including older apps that
        // prune everything not present in the desktop's restored row list.
        let file = dir.join(if web { "resume-web.json" } else { "resume.json" });
        let records = private_dir(&dir).and_then(|_| {
            if let Ok(entries) = std::fs::read_dir(&dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    if launch_name(&path)
                        && entry.metadata().and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok())
                            .is_some_and(|age| age >= Duration::from_secs(TIME_WINDOW))
                        && read_launch(&path).is_ok()
                    {
                        let _ = std::fs::remove_file(path);
                    }
                }
            }
            load_records(&file)
        }).unwrap_or_default();
        let initial = records.iter().filter(|(k, _)| !web && desktop_key(k))
            .map(|(k, r)| (k.clone(), revision(r))).collect();
        Arc::new(Store { dir, file, initial, inner: Mutex::new(Inner { records, ..Inner::default() }) })
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn update(&self, g: &mut Inner, edit: impl FnOnce(&mut BTreeMap<String, Record>)) -> io::Result<()> {
        private_dir(&self.dir)?;
        let lock = std::fs::File::open(&self.dir)?;
        lock.lock()?;
        // Apply just this edit to the current disk state. An unrelated terminal
        // can change in another process, but no stale edit may replace its target.
        let mut next = File { records: load_records(&self.file)? };
        let mut desired = g.records.clone();
        edit(&mut desired);
        let mut changed = g.records.keys().chain(desired.keys())
            .filter(|key| g.records.get(*key) != desired.get(*key)).collect::<Vec<_>>();
        changed.sort_unstable();
        changed.dedup();
        for key in changed {
            if next.records.get(key) != g.records.get(key) {
                return Err(io::Error::other("terminal resume record changed on disk"));
            }
            if let Some(record) = desired.get(key) {
                next.records.insert(key.clone(), record.clone());
            } else {
                next.records.remove(key);
            }
        }
        if next.records.len() > MAX_RECORDS {
            return Err(io::Error::other("too many terminal resume records"));
        }
        let b = serde_json::to_vec(&next)?;
        if b.len() > STORE_MAX {
            return Err(io::Error::other("resume records too large"));
        }
        write_private(&self.file, &b)?;
        g.records = next.records;
        // A concurrent fork may keep this open file description until exec.
        lock.unlock()?;
        Ok(())
    }

    /// A report of `pid` at `time` with `mac` is not applied: earlier than the last accepted one, the same body as one
    /// accepted at that time (a replay), or one more than [`MAX_SAME_TIME`] at that time.
    fn stale(&self, pid: u32, time: u64, mac: &str) -> bool {
        let g = self.inner.lock().unwrap();
        let Some(l) = g.last.get(&pid) else { return false };
        time < l.time || (time == l.time && (l.macs.iter().any(|m| m == mac) || l.macs.len() >= MAX_SAME_TIME))
    }

    fn remove_if(&self, g: &mut Inner, key: &str, matches: impl Fn(&Record) -> bool) -> io::Result<()> {
        if g.records.get(key).is_some_and(matches) {
            self.update(g, |records| { records.remove(key); })?;
        }
        Ok(())
    }

    fn inactive(g: &Inner, key: &str) -> bool {
        !g.starting.contains(key) && !g.active.get(key).and_then(Weak::upgrade).is_some_and(|state| state.live())
    }

    pub fn web_records(&self, keep: &[String], forget: &[(String, String)]) -> io::Result<Vec<(String, String, String)>> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        private_dir(&self.dir)?;
        g.records = load_records(&self.file)?;
        for (requested, version) in forget {
            let Some(key) = web_key(requested) else { continue };
            if Self::inactive(&g, &key) && !keep.contains(requested) {
                self.remove_if(&mut g, &key, |r| revision(r) == *version)?;
            }
        }
        Ok(keep.iter().filter_map(|requested| {
            let key = web_key(requested)?;
            let r = g.records.get(&key)?;
            Self::inactive(&g, &key).then(|| (requested.clone(), label(&r.argv), revision(r)))
        }).collect())
    }

    /// Only a complete boot inventory can prune missing rows. A close is a conditional
    /// removal of exactly the inactive revision that the person saw.
    pub fn restore(&self, keep: &[String], forget: Option<&[(String, String)]>) -> io::Result<Vec<(String, String, String)>> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(closed) = forget {
            for (key, version) in closed {
                if desktop_key(key) && !keep.contains(key) && Self::inactive(&g, key) {
                    self.remove_if(&mut g, key, |r| revision(r) == *version)?;
                }
            }
        } else {
            let stale: Vec<_> = g.records.keys()
                .filter(|k| desktop_key(k) && !keep.contains(k) && Self::inactive(&g, k))
                .filter(|k| self.initial.get(*k).is_some_and(|v| revision(&g.records[*k]) == *v))
                .cloned().collect();
            if !stale.is_empty() {
                self.update(&mut g, |records| {
                    for key in stale { records.remove(&key); }
                })?;
            }
        }
        Ok(g.records.iter().filter(|(k, _)| desktop_key(k) && keep.contains(k) && Self::inactive(&g, k))
            .map(|(k, r)| (k.clone(), label(&r.argv), revision(r))).collect())
    }
}

/// The name a row shows for a record: its program's file name, escaped.
pub fn label(argv: &[String]) -> String {
    let first = argv.first().map(String::as_str).unwrap_or("");
    escaped(first.rsplit('/').next().unwrap_or(first))
}

// ---------------------------------------------------------------------------------------------
// One terminal's tap
// ---------------------------------------------------------------------------------------------

/// How a terminal ended, for its record.
pub const LIVE: u8 = 0;
/// The person closed its row: the record goes.
pub const CLOSED: u8 = 1;
/// omher is quitting (or the page reloaded): the record stays.
pub const QUITTING: u8 = 2;

/// What the session and the tap share.
pub struct TapState {
    pub end: AtomicU8,
    pub exited: Arc<AtomicBool>,
    pub key: Option<String>,
    pub run: u64,
    pub store: Arc<Store>,
}

impl TapState {
    /// The terminal's program ended: unless omher is quitting, its record goes (it ended for good).
    pub fn program_ended(&self) {
        self.exited.store(true, Ordering::SeqCst);
        if self.end.load(Ordering::SeqCst) != QUITTING {
            self.drop_record();
        }
    }

    /// The row was closed.
    pub fn closed(&self) {
        if self.end.compare_exchange(LIVE, CLOSED, Ordering::SeqCst, Ordering::SeqCst).is_ok() {
            self.drop_record();
        }
    }

    pub fn quitting(&self) {
        let _ = self.end.compare_exchange(LIVE, QUITTING, Ordering::SeqCst, Ordering::SeqCst);
    }

    fn drop_record(&self) {
        if let Some(k) = &self.key {
            let mut g = self.store.inner.lock().unwrap_or_else(|e| e.into_inner());
            if self.store.remove_if(&mut g, k, |r| r.run == self.run).is_err() {
                eprintln!("omher: could not remove a terminal resume record");
            }
        }
    }
}

/// A terminal's watch over its own output.
pub struct Tap {
    token: String,
    root: Option<u32>,
    scanner: Scanner,
    pub state: Arc<TapState>,
    watching: AtomicBool,
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// What one report did, for the tests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Ignored,
    Rejected(Reject),
    Accepted,
    Cleared,
}

impl Tap {
    pub fn new(token: String, root: Option<u32>, state: Arc<TapState>) -> Tap {
        if let Some(key) = &state.key {
            let mut g = state.store.inner.lock().unwrap_or_else(|e| e.into_inner());
            g.active.retain(|_, state| state.strong_count() > 0);
            g.active.insert(key.clone(), Arc::downgrade(&state));
        }
        Tap { token, root, scanner: Scanner::default(), state, watching: AtomicBool::new(false) }
    }

    /// The bytes the terminal's program printed.
    pub fn feed(&mut self, bytes: &[u8]) {
        let mut bodies: Vec<Vec<u8>> = Vec::new();
        self.scanner.feed(bytes, &mut |b| bodies.push(b.to_vec()));
        for b in bodies {
            self.report(&b, now_secs(), &proc_info);
        }
    }

    /// One whole report body.
    pub fn report(&self, body: &[u8], now: u64, info: &dyn Fn(u32) -> Option<Proc>) -> Outcome {
        let st = &self.state;
        if !supported() || !st.live() {
            return Outcome::Ignored;
        }
        let Some(v) = verify(body, &self.token, now, &|p, t, m| st.store.stale(p, t, m)) else { return Outcome::Ignored };
        let at = body.windows(5).rposition(|w| w == b":mac=").unwrap_or(0);
        let uid = my_uid();
        let parsed = std::str::from_utf8(&body[..at]).map_err(|_| Reject::Malformed).and_then(parse)
            .and_then(|report| {
                let pid = match &report {
                    Report::Set { pid, .. } | Report::Clear { pid } => *pid,
                };
                let owner = self.root.and_then(|root| owned_by_terminal(pid, root, uid, info)).ok_or(Reject::Pid)?;
                Ok((report, pid, owner))
            });
        let Some(key) = &st.key else {
            return parsed.map_or_else(Outcome::Rejected, |_| Outcome::Accepted);
        };
        let mut g = st.store.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !st.current(&g, key) {
            return Outcome::Ignored;
        }
        let (report, pid, owner) = match parsed {
            Ok(valid) => valid,
            Err(why) => {
                if st.store.remove_if(&mut g, key, |r| r.run == st.run && Some(r.pid) == v.pid).is_err() {
                    return Outcome::Rejected(Reject::Storage);
                }
                return Outcome::Rejected(why);
            }
        };
        let result = match report {
            Report::Clear { .. } => {
                if st.store.remove_if(&mut g, key, |r| r.run == st.run && r.pid == pid).is_err() {
                    return Outcome::Rejected(Reject::Storage);
                }
                Outcome::Cleared
            }
            Report::Set { argv, cwd, .. } => {
                if !g.records.contains_key(key) && g.records.len() >= MAX_RECORDS {
                    return Outcome::Rejected(Reject::TooMany);
                }
                let cwd_reported = cwd.is_some();
                let cwd = cwd.or_else(|| proc_cwd(pid));
                let rec = Record { argv, cwd, cwd_reported, pid, start: owner.start, uid, time: v.time, run: st.run };
                if !self.watching.load(Ordering::SeqCst) {
                    if watch_owner(st, key).is_err() {
                        return Outcome::Rejected(Reject::Storage);
                    }
                    self.watching.store(true, Ordering::SeqCst);
                }
                if st.store.update(&mut g, |records| { records.insert(key.clone(), rec); }).is_err() {
                    return Outcome::Rejected(Reject::Storage);
                }
                Outcome::Accepted
            }
        };
        g.note(pid, v.time, &v.mac);
        result
    }
}

/// A run number for a terminal start.
pub fn new_run() -> u64 {
    let mut b = [0u8; 8];
    let _ = getrandom::fill(&mut b);
    u64::from_le_bytes(b)
}

impl TapState {
    fn live(&self) -> bool {
        self.end.load(Ordering::SeqCst) == LIVE && !self.exited.load(Ordering::SeqCst)
    }

    fn current(&self, g: &Inner, key: &str) -> bool {
        self.live() && g.active.get(key).is_some_and(|w| std::ptr::eq(w.as_ptr(), self))
    }
}

/// One watcher follows the current owner across repeated Set and Clear reports.
fn watch_owner(state: &Arc<TapState>, key: &str) -> io::Result<()> {
    let state = Arc::downgrade(state);
    let key = key.to_owned();
    std::thread::Builder::new().name("omher-resume-owner".into()).spawn(move || loop {
        std::thread::sleep(Duration::from_millis(500));
        let Some(st) = state.upgrade() else { return };
        let owner = {
            let g = st.store.inner.lock().unwrap_or_else(|e| e.into_inner());
            if !st.current(&g, &key) {
                return;
            }
            g.records.get(&key).filter(|r| r.run == st.run).map(|r| (r.pid, r.start))
        };
        let Some((pid, start)) = owner else { continue };
        if proc_info(pid).is_some_and(|p| p.start == start) {
            continue;
        }
        std::thread::sleep(OWNER_GRACE);
        let mut g = st.store.inner.lock().unwrap_or_else(|e| e.into_inner());
        if st.current(&g, &key) {
            let _ = st.store.remove_if(&mut g, &key, |r| r.run == st.run && r.pid == pid && r.start == start);
        }
    })?;
    Ok(())
}

// ---------------------------------------------------------------------------------------------
// Resuming
// ---------------------------------------------------------------------------------------------

/// What a launch file holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LaunchFile {
    omher_launch: String,
    pub argv: Vec<String>,
    pub cwd: Option<String>,
}

fn read_launch(path: &Path) -> Result<LaunchFile, ExecError> {
    let bytes = read_private(path, LAUNCH_MAX).map_err(|_| ExecError::NotPrivate)?;
    let launch: LaunchFile = serde_json::from_slice(&bytes).map_err(|_| ExecError::Bad)?;
    if path.file_name().and_then(|n| n.to_str()) != Some(launch.omher_launch.as_str()) {
        return Err(ExecError::Bad);
    }
    Ok(launch)
}

/// A record on its way back: where its shell starts and the launch file the typed line names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Launch {
    pub cwd: Option<PathBuf>,
    pub file: PathBuf,
    pub label: String,
}

/// Shells that take the typed line as written.
pub const TYPED_SHELLS: [&str; 10] = ["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "yash", "loksh", "fish"];

/// Make the launch for record `r` (already taken out of the store): `None` (the record is dropped) when it is another
/// user's, omher runs as root, or the folder it reported is gone.
pub fn prepare(r: &Record, dir: &Path) -> Option<Launch> {
    if !supported() || r.uid != my_uid() || r.argv.is_empty() {
        return None;
    }
    let cwd = match &r.cwd {
        Some(c) if Path::new(c).is_dir() => Some(PathBuf::from(c)),
        Some(_) if r.cwd_reported => return None,
        _ => None,
    };
    private_dir(dir).ok()?;
    let mut rnd = [0u8; 12];
    getrandom::fill(&mut rnd).ok()?;
    let omher_launch = format!("launch-{}.json", hex(&rnd));
    let file = dir.join(&omher_launch);
    let lf = LaunchFile { omher_launch, argv: r.argv.clone(), cwd: cwd.as_ref().map(|c| c.to_string_lossy().into_owned()) };
    let body = serde_json::to_vec(&lf).ok()?;
    if body.len() > LAUNCH_MAX {
        return None;
    }
    write_private(&file, &body).ok()?;
    Some(Launch { cwd, file, label: label(&r.argv) })
}

/// A path that is typed inside single quotes the same way by every shell in [`TYPED_SHELLS`].
fn plain_quoted(p: &Path) -> Option<String> {
    let s = p.to_str()?;
    if s.is_empty() || s.contains('\'') || s.contains('\\') || has_control(s) {
        return None;
    }
    Some(format!("'{s}'"))
}

/// The one line typed at the shell's first prompt (without its Enter): omher's own program and the launch file, both
/// paths omher chose; no byte of the record's argv or cwd is in it. A leading space keeps it out of shells' history
/// where they allow.
pub fn typed_line(helper: &Path, launch: &Path) -> Option<String> {
    Some(format!(" {} {EXEC_FLAG} {}", plain_quoted(helper)?, plain_quoted(launch)?))
}

/// Whether `shell` (a path) takes the typed line.
pub fn types_into(shell: &Path) -> bool {
    shell.file_name().and_then(|n| n.to_str()).is_some_and(|n| TYPED_SHELLS.contains(&n.trim_start_matches('-')))
}

/// Why `omher --resume-exec` refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExecError {
    Root,
    NotPrivate,
    Read,
    Bad,
    NotFound,
}

/// Read and delete launch file `file` (it must be in `dir`, this user's, a plain 0600 file), and say which program
/// runs, with which arguments, in which folder. `path` is the `PATH` a bare name is looked up on.
pub fn exec_plan(file: &Path, dir: &Path, path: Option<&std::ffi::OsStr>) -> Result<(PathBuf, Vec<String>, Option<PathBuf>), ExecError> {
    if !supported() {
        return Err(ExecError::Root);
    }
    if !launch_name(file) || file.parent() != Some(dir) || private_dir(dir).is_err() {
        return Err(ExecError::NotPrivate);
    }
    let lf = read_launch(file)?;
    std::fs::remove_file(file).map_err(|_| ExecError::Read)?;
    std::fs::File::open(dir).and_then(|f| f.sync_all()).map_err(|_| ExecError::Read)?;
    let first = lf.argv.first().ok_or(ExecError::Bad)?;
    if lf.argv.len() > MAX_ARGV || lf.argv.iter().any(|a| has_control(a)) || first.is_empty() {
        return Err(ExecError::Bad);
    }
    let program = if first.starts_with('/') {
        PathBuf::from(first)
    } else if first.contains('/') || first.starts_with('-') {
        return Err(ExecError::Bad);
    } else {
        find_on_path(first, path).ok_or(ExecError::NotFound)?
    };
    let cwd = lf.cwd.map(PathBuf::from);
    if cwd.as_ref().is_some_and(|c| !c.is_absolute()) {
        return Err(ExecError::Bad);
    }
    Ok((program, lf.argv, cwd))
}

fn find_on_path(name: &str, path: Option<&std::ffi::OsStr>) -> Option<PathBuf> {
    std::env::split_paths(path?).filter(|d| d.is_absolute()).map(|d| d.join(name)).find(|p| is_executable(p))
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn is_executable(p: &Path) -> bool {
    p.is_file()
}

/// The command a plan runs: the program, the record's first element as its own name, every other element as one
/// argument each. Nothing passes through a shell.
pub fn exec_command(program: &Path, argv: &[String], cwd: Option<&Path>) -> std::process::Command {
    let mut c = std::process::Command::new(program);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::arg0(&mut c, &argv[0]);
    c.args(&argv[1..]);
    if let Some(d) = cwd {
        c.current_dir(d);
    }
    c.env_remove(TOKEN_ENV);
    // inside a Linux AppImage the program gets the host's library paths, as every program omher starts
    crate::appimage::host_env(&mut c);
    c
}

/// `omher --resume-exec <launch file>`: run the launch file's program in place of this process (the shell's
/// foreground job). `None` when the arguments are not this.
pub fn resume_exec(args: &[std::ffi::OsString], home: Option<PathBuf>) -> Option<i32> {
    if args.get(1)?.to_str()? != EXEC_FLAG {
        return None;
    }
    let fail = |why: &str| {
        eprintln!("omher: the program could not be brought back ({why})");
        Some(126)
    };
    let (Some(file), Some(home)) = (args.get(2), home) else { return fail("no launch file") };
    let plan = exec_plan(Path::new(file), &default_dir(&home), std::env::var_os("PATH").as_deref());
    let (program, argv, cwd) = match plan {
        Ok(p) => p,
        Err(ExecError::NotFound) => return fail("not found on PATH"),
        Err(e) => return fail(&format!("{e:?}")),
    };
    let mut cmd = exec_command(&program, &argv, cwd.as_deref());
    #[cfg(unix)]
    {
        let err = std::os::unix::process::CommandExt::exec(&mut cmd);
        eprintln!("omher: {}: {err}", escaped(&program.to_string_lossy()));
        Some(127)
    }
    #[cfg(not(unix))]
    {
        let _ = &mut cmd;
        fail("not supported here")
    }
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn b64_encode(b: &[u8]) -> String {
        let mut s = String::new();
        for c in b.chunks(3) {
            let n = (c[0] as u32) << 16 | (*c.get(1).unwrap_or(&0) as u32) << 8 | *c.get(2).unwrap_or(&0) as u32;
            for k in 0..=c.len() {
                s.push(B64STD[((n >> (18 - 6 * k)) & 63) as usize] as char);
            }
            for _ in c.len()..3 {
                s.push('=');
            }
        }
        s
    }

    /// A valid report body for `token`.
    fn report_body(pairs: &str, token: &str) -> String {
        format!("{pairs}:mac={}", mac(pairs.as_bytes(), token))
    }

    /// `argv` as the report's `argv=` value.
    fn argv_value(argv: &[&str]) -> String {
        argv.iter().map(|a| b64_encode(a.as_bytes())).collect::<Vec<_>>().join(",")
    }

    pub(crate) fn b64(s: &str) -> String {
        b64_encode(s.as_bytes())
    }

    impl Store {
        fn take(self: &Arc<Self>, key: &str) -> Option<Record> {
            let shown = self.get(key)?;
            let start = self.reserve_desktop(key, &revision(&shown)).ok()?;
            start.consume().ok()?;
            Some(shown)
        }

        pub(crate) fn get(&self, key: &str) -> Option<Record> {
            self.inner.lock().unwrap().records.get(key).cloned()
        }

        fn store_record(&self, key: &str, record: Record) {
            let mut g = self.inner.lock().unwrap();
            self.update(&mut g, |records| { records.insert(key.into(), record); }).unwrap();
        }

        fn keys(&self) -> Vec<String> {
            self.inner.lock().unwrap().records.keys().cloned().collect()
        }
    }

    const TOKEN: &str = "abcdefghijklmnopqrstuvwxyz012345";
    const NOW: u64 = 1_795_543_200;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("omher-pr-{name}-{}-{}", std::process::id(), new_run()));
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(&d).unwrap();
        d
    }

    fn tap(dir: &Path, root: u32) -> Tap {
        let st = Arc::new(TapState { end: AtomicU8::new(LIVE), exited: Arc::new(AtomicBool::new(false)), key: Some("abcdefgh23".into()), run: 7, store: Store::open(dir.to_path_buf()) });
        Tap::new(TOKEN.into(), Some(root), st)
    }

    /// A process table: 100 (the terminal's first process) → 200 → 300; 400 another user's child of 100.
    fn table(pid: u32) -> Option<Proc> {
        let uid = my_uid();
        match pid {
            100 => Some(Proc { ppid: 1, uid, start: 1 }),
            200 => Some(Proc { ppid: 100, uid, start: 2 }),
            300 => Some(Proc { ppid: 200, uid, start: 3 }),
            400 => Some(Proc { ppid: 100, uid: uid + 1, start: 4 }),
            500 => Some(Proc { ppid: 1, uid, start: 5 }),
            _ => None,
        }
    }

    fn set(pid: u32, time: u64, argv: &[&str], extra: &str) -> String {
        report_body(&format!("pid={pid}:time={time}:argv={}{extra}", argv_value(argv)), TOKEN)
    }

    #[test]
    fn program_resume_token_is_32_url_safe_chars_and_new_each_time() {
        let a = new_token().unwrap();
        let b = new_token().unwrap();
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_'), "{a}");
        assert_ne!(a, b);
    }

    #[test]
    fn program_resume_base64_round_trip_and_strict_padding() {
        for s in ["", "a", "ab", "abc", "nvim", "/home/user/x.vim", "$(touch pwned)"] {
            assert_eq!(b64_decode(&b64(s)).unwrap(), s.as_bytes());
            assert_eq!(b64_decode(b64(s).trim_end_matches('=')).unwrap(), s.as_bytes());
        }
        assert_eq!(b64_decode("LVM=").unwrap(), b"-S");
        assert!(b64_decode("LVM==").is_none());
        assert!(b64_decode("LV=").is_none());
        assert!(b64_decode("L").is_none());
        assert!(b64_decode("LVN").is_none(), "non-zero trailing bits");
    }

    #[test]
    fn program_resume_spec_example_mac() {
        // the spec's example: the mac of `pid=74877:time=1795543200:clear=1` with token dummy-token-replace-me
        let want = {
            let mut h = Sha256::new();
            h.update(b"pid=74877:time=1795543200:clear=1:dummy-token-replace-me");
            hex(&h.finalize())
        };
        assert_eq!(mac(b"pid=74877:time=1795543200:clear=1", "dummy-token-replace-me"), want);
    }

    #[test]
    fn program_resume_scanner_takes_only_7577_across_pieces() {
        let body = set(200, NOW, &["nvim"], "");
        let stream = format!("hello\x1b]0;title\x07\x1b]7577;{body}\x1b\\tail\x1b]7577;{body}\x07\x1b]7577;cut\x1b[0m");
        for step in [1, 3, 7, 4096] {
            let mut sc = Scanner::default();
            let mut got = Vec::new();
            for piece in stream.as_bytes().chunks(step) {
                sc.feed(piece, &mut |b| got.push(b.to_vec()));
            }
            assert_eq!(got, vec![body.as_bytes().to_vec(), body.as_bytes().to_vec()], "step {step}");
        }
        // one byte over the limit is never handed on, and what follows still is
        let mut sc = Scanner::default();
        let mut got = Vec::new();
        let long = "a".repeat(MAX_BODY + 1);
        sc.feed(format!("\x1b]7577;{long}\x07\x1b]7577;{body}\x07").as_bytes(), &mut |b| got.push(b.to_vec()));
        assert_eq!(got, vec![body.as_bytes().to_vec()]);
        let mut got = Vec::new();
        let exact = "a".repeat(MAX_BODY);
        Scanner::default().feed(format!("\x1b]7577;{exact}\x07").as_bytes(), &mut |b| got.push(b.len()));
        assert_eq!(got, vec![MAX_BODY]);
    }

    #[test]
    fn program_resume_report_table() {
        let dir = tmp("table");
        let t = tap(&dir, 100);
        let key = "abcdefgh23";
        let ok = set(200, NOW, &["nvim", "-S", "/s.vim"], &format!(":cwd={}", b64("/tmp")));
        let wrong_mac = {
            let mut b = ok.clone();
            let last = b.pop().unwrap();
            b.push(if last == '0' { '1' } else { '0' });
            b
        };
        // root takes no part (`supported`): a valid report is ignored and nothing is kept
        if is_root() {
            assert_eq!(t.report(ok.as_bytes(), NOW, &table), Outcome::Ignored);
            assert_eq!(t.report(wrong_mac.as_bytes(), NOW, &table), Outcome::Ignored);
            assert!(t.state.store.get(key).is_none());
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        // valid
        assert_eq!(t.report(ok.as_bytes(), NOW, &table), Outcome::Accepted);
        let r = t.state.store.get(key).unwrap();
        assert_eq!((r.argv.clone(), r.cwd.clone(), r.pid, r.start, r.run), (vec!["nvim".to_string(), "-S".into(), "/s.vim".into()], Some("/tmp".into()), 200, 2, 7));
        // replay of an earlier time for the same pid; a wrong mac; an old time; a forged token: ignored, the record stays
        let earlier = set(200, NOW - 5, &["evil"], "");
        let forged = report_body(&format!("pid=200:time={NOW}:argv={}", argv_value(&["evil"])), "not-the-token-not-the-token-xxxx");
        let old = set(200, NOW - TIME_WINDOW - 1, &["evil"], "");
        let future = set(200, NOW + TIME_WINDOW + 1, &["evil"], "");
        let long = set(200, NOW, &["x".repeat(MAX_BODY).as_str()], "");
        let no_mac = format!("pid=200:time={NOW}:argv={}", argv_value(&["evil"]));
        for bad in [&earlier, &wrong_mac, &forged, &old, &future, &long, &no_mac, &"?".to_string()] {
            assert_eq!(t.report(bad.as_bytes(), NOW, &table), Outcome::Ignored, "{bad:.60}");
            assert_eq!(t.state.store.get(key).unwrap().argv[0], "nvim");
        }
        // the same report again (same time, same body) is a replay: ignored, nothing changes
        assert_eq!(t.report(ok.as_bytes(), NOW, &table), Outcome::Ignored);
        assert_eq!(t.state.store.get(key).unwrap().argv[0], "nvim");
        // rejections: each removes the owner's record (each `ok` below is a new body at the same time: a counter
        // keeps them apart, as a program's later report differs from its earlier one)
        let mut n = 0;
        let mut ok = || {
            n += 1;
            set(200, NOW, &["nvim", "-S", "/s.vim", &n.to_string()], &format!(":cwd={}", b64("/tmp")))
        };
        let ctl = set(200, NOW, &["nvim", "a\nb"], "");
        let rel_cwd = set(200, NOW, &["nvim"], &format!(":cwd={}", b64("rel/dir")));
        let rel_first = set(200, NOW, &["bin/nvim"], "");
        let dash_first = set(200, NOW, &["-x"], "");
        let empty_first = report_body(&format!("pid=200:time={NOW}:argv="), TOKEN);
        let many: Vec<&str> = std::iter::repeat("a").take(MAX_ARGV + 1).collect();
        let too_many = set(200, NOW, &many, "");
        let need = set(200, NOW, &["nvim"], ":need=argv,future");
        let both = report_body(&format!("pid=200:time={NOW}:argv={}:clear=1", argv_value(&["x"])), TOKEN);
        let repeated = report_body(&format!("pid=200:time={NOW}:time={NOW}:argv={}", argv_value(&["x"])), TOKEN);
        let bad_b64 = report_body(&format!("pid=200:time={NOW}:argv=****"), TOKEN);
        let not_utf8 = report_body(&format!("pid=200:time={NOW}:argv={}", b64_encode(&[0xff, 0xfe])), TOKEN);
        let c1 = set(200, NOW, &["nvim\u{85}"], "");
        let cases: Vec<(&String, Reject)> = vec![
            (&ctl, Reject::BadValue),
            (&rel_cwd, Reject::BadValue),
            (&rel_first, Reject::BadValue),
            (&dash_first, Reject::BadValue),
            (&empty_first, Reject::BadValue),
            (&too_many, Reject::TooMany),
            (&need, Reject::Need),
            (&both, Reject::Missing),
            (&repeated, Reject::Repeated),
            (&bad_b64, Reject::Malformed),
            (&not_utf8, Reject::BadValue),
            (&c1, Reject::BadValue),
        ];
        for (body, why) in cases {
            assert_eq!(t.report(ok().as_bytes(), NOW, &table), Outcome::Accepted);
            assert_eq!(t.report(body.as_bytes(), NOW, &table), Outcome::Rejected(why), "{body:.80}");
            assert!(t.state.store.get(key).is_none(), "a rejection removes the record: {body:.60}");
        }
        // 128 elements is fine; an unknown key is ignored; a known need is fine
        let mut max2 = vec!["nvim"];
        max2.extend(std::iter::repeat("a").take(MAX_ARGV - 1));
        assert_eq!(t.report(set(200, NOW, &max2, ":zzz=1:need=cwd").as_bytes(), NOW, &table), Outcome::Accepted);
        // clear=1 removes it
        let clear = report_body(&format!("pid=200:time={NOW}:clear=1"), TOKEN);
        assert_eq!(t.report(clear.as_bytes(), NOW, &table), Outcome::Cleared);
        assert!(t.state.store.get(key).is_none());
        // pid checks: a descendant is fine, another user's process, an unrelated process and a gone one are not
        assert_eq!(t.report(set(300, NOW, &["nvim"], "").as_bytes(), NOW, &table), Outcome::Accepted);
        for pid in [400, 500, 999] {
            assert_eq!(t.report(set(pid, NOW, &["nvim"], "").as_bytes(), NOW, &table), Outcome::Rejected(Reject::Pid), "{pid}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn program_resume_key_is_a_link_id_or_a_panel_pane_never_other_text() {
        assert_eq!(resume_key(Some("abcdefgh23"), None), Some("abcdefgh23"));
        assert_eq!(resume_key(None, Some("panel-1")), Some("panel-1"));
        assert_eq!(resume_key(None, Some("panel-999999999")), Some("panel-999999999"));
        for bad in ["panel-", "panel-0", "panel-01", "panel-1234567890", "panel-1/../x", "panel--1", "panel-1 ", "Panel-1", "s12", "../panel-1", "abcdefgh23"] {
            assert_eq!(resume_key(None, Some(bad)), None, "{bad}");
        }
        for bad in ["panel-1", "ABCDEFGH23", "abcdefgh1", "abcdefgh234", "../../etc/x"] {
            assert_eq!(resume_key(Some(bad), None), None, "{bad}");
        }
        // one start is a row or a pane, never both; neither is none
        assert_eq!(resume_key(Some("abcdefgh23"), Some("panel-1")), None);
        assert_eq!(resume_key(None, None), None);
    }

    #[test]
    fn program_resume_a_replay_at_the_same_time_never_undoes_a_later_report() {
        let dir = tmp("replay");
        let t = tap(&dir, 100);
        let key = "abcdefgh23";
        // the spec's own sequence: argv at T, then clear at the same T; a copy of the argv report (a recorded log
        // printed again inside the window) is ignored and the record stays gone
        let argv = set(200, NOW, &["nvim"], "");
        let clear = report_body(&format!("pid=200:time={NOW}:clear=1"), TOKEN);
        // root takes no part (`supported`): every report is ignored and nothing is kept
        if is_root() {
            assert_eq!(t.report(argv.as_bytes(), NOW, &table), Outcome::Ignored);
            assert_eq!(t.report(clear.as_bytes(), NOW, &table), Outcome::Ignored);
            assert!(t.state.store.get(key).is_none());
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        assert_eq!(t.report(argv.as_bytes(), NOW, &table), Outcome::Accepted);
        assert_eq!(t.report(clear.as_bytes(), NOW, &table), Outcome::Cleared);
        assert_eq!(t.report(argv.as_bytes(), NOW + 1, &table), Outcome::Ignored);
        assert!(t.state.store.get(key).is_none(), "the replay brought the cleared record back");
        // ... and a copy of the clear at that time is ignored too
        assert_eq!(t.report(clear.as_bytes(), NOW, &table), Outcome::Ignored);
        // the same report twice at T: the second changes nothing
        let a = set(200, NOW + 2, &["vim", "a.txt"], "");
        assert_eq!(t.report(a.as_bytes(), NOW + 2, &table), Outcome::Accepted);
        assert_eq!(t.report(a.as_bytes(), NOW + 2, &table), Outcome::Ignored);
        assert_eq!(t.state.store.get(key).unwrap().argv, vec!["vim".to_string(), "a.txt".into()]);
        // a different report at the same time still applies, in order
        let b = set(200, NOW + 2, &["vim", "b.txt"], "");
        assert_eq!(t.report(b.as_bytes(), NOW + 2, &table), Outcome::Accepted);
        assert_eq!(t.state.store.get(key).unwrap().argv, vec!["vim".to_string(), "b.txt".into()]);
        // once a later time is accepted, the earlier time's reports stay ignored (earlier), and the later time's
        // own copy is a replay
        let c = set(200, NOW + 3, &["vim", "a.txt"], "");
        assert_eq!(t.report(c.as_bytes(), NOW + 3, &table), Outcome::Accepted);
        assert_eq!(t.report(a.as_bytes(), NOW + 3, &table), Outcome::Ignored);
        assert_eq!(t.report(c.as_bytes(), NOW + 3, &table), Outcome::Ignored);
        assert_eq!(t.state.store.get(key).unwrap().argv, vec!["vim".to_string(), "a.txt".into()]);
        // another pid keeps its own times and bodies
        assert_eq!(t.report(set(300, NOW + 2, &["vim", "a.txt"], "").as_bytes(), NOW + 2, &table), Outcome::Accepted);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn program_resume_untrusted_store_cannot_be_read_repaired_or_swept() {
        let parent = tmp("trust");
        let real = parent.join("real");
        let link = parent.join("resume");
        std::fs::create_dir(&real).unwrap();
        std::fs::set_permissions(&real, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let unrelated = real.join("launch-notes");
        std::fs::write(&unrelated, b"keep").unwrap();
        let _ = Store::open(link.clone());
        assert_eq!(std::fs::read(&unrelated).unwrap(), b"keep");
        assert!(private_dir(&link).is_err());
        assert_eq!(std::fs::metadata(&real).unwrap().permissions().mode() & 0o777, 0o755);
        std::fs::remove_dir_all(parent).unwrap();
    }

    fn sample_record() -> Record {
        Record { argv: vec!["/bin/true".into()], cwd: None, cwd_reported: false, pid: 1, start: 1, uid: my_uid(), time: NOW, run: 1 }
    }

    #[test]
    fn program_resume_records_require_private_regular_files() {
        let dir = tmp("records");
        let key = "abcdefgh23";
        Store::open(dir.clone()).store_record(key, sample_record());
        let path = dir.join("resume.json");
        let real = dir.join("other");
        std::fs::rename(&path, &real).unwrap();
        std::os::unix::fs::symlink(&real, &path).unwrap();
        assert!(Store::open(dir.clone()).take(key).is_none());
        std::fs::remove_file(&path).unwrap();
        std::fs::rename(&real, &path).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(Store::open(dir.clone()).take(key).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn program_resume_limits_the_store_and_sweeps_only_private_launches() {
        let dir = tmp("bounded");
        let store = dir.join("resume.json");
        write_private(&store, br#"{"records":{}}"#).unwrap();
        std::fs::OpenOptions::new().write(true).open(&store).unwrap().set_len(STORE_MAX as u64 + 1).unwrap();
        assert!(read_private(&store, STORE_MAX).is_err());
        let launch = dir.join("launch-0123456789abcdef01234567.json");
        let unrelated = dir.join("launch-abcdef0123456789abcdef01.json");
        write_private(&launch, br#"{"omher_launch":"launch-0123456789abcdef01234567.json","argv":["/bin/true"],"cwd":null}"#).unwrap();
        let contents = br#"{"argv":["/bin/true"],"cwd":null}"#;
        write_private(&unrelated, contents).unwrap();
        let _ = Store::open(dir.clone());
        assert!(launch.exists(), "a second instance must not erase a launch in progress");
        for path in [&launch, &unrelated] {
            std::fs::File::open(path).unwrap().set_modified(UNIX_EPOCH).unwrap();
        }
        let s = Store::open(dir.clone());
        assert!(s.keys().is_empty());
        assert!(!launch.exists());
        assert!(exec_plan(&unrelated, &dir, None).is_err());
        assert_eq!(std::fs::read(unrelated).unwrap(), contents);
        assert!(s.take("abcdefgh23").is_none());
        assert_eq!(std::fs::metadata(store).unwrap().len(), STORE_MAX as u64 + 1);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn web_store_neither_prunes_nor_uses_desktop_slots() {
        let dir = tmp("web-slots");
        let s = Store::open_for(dir.clone(), true);
        {
            let mut g = s.inner.lock().unwrap();
            s.update(&mut g, |records| {
                for n in 1..=MAX_RECORDS {
                    records.insert(format!("w0123456789abcdef0123456789abcdef-p{n:032x}"), sample_record());
                }
            }).unwrap();
        }
        let desktop = Store::open(dir.clone());
        assert!(desktop.keys().is_empty());
        desktop.store_record("abcdefgh23", sample_record());
        assert_eq!(Store::open_for(dir.clone(), true).keys().len(), MAX_RECORDS);
        assert!(desktop.take("abcdefgh23").is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn web_reservation_survives_failed_spawn_and_rejects_a_second_tab() {
        let dir = tmp("web-start");
        let s = Store::open_for(dir.clone(), true);
        let key = "abcdefgh23";
        let web = web_key(key).unwrap();
        s.store_record(&web, sample_record());
        let shown = s.web_records(&[key.to_string()], &[]).unwrap()[0].2.clone();
        assert!(s.reserve(&web, true, Some("wrong")).is_err());
        assert!(s.reserve(&web, false, None).is_err());
        let start = s.reserve(&web, true, Some(&shown)).unwrap();
        assert!(s.reserve(&web, true, Some(&shown)).is_err());
        s.web_records(&[], &[(key.to_string(), shown.clone())]).unwrap();
        drop(start);
        let next = s.reserve(&web, true, Some(&shown)).unwrap();
        assert_eq!(next.record.as_ref().unwrap(), &sample_record());
        next.consume().unwrap();
        assert!(s.reserve(&web, true, Some(&shown)).is_err());
        drop(next);
        assert!(s.reserve(&web, true, Some(&shown)).is_err());
        assert!(s.reserve(&web, false, None).is_ok());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn web_viewers_can_only_consume_the_program_they_saw() {
        let dir = tmp("web-records");
        let s = Store::open_for(dir.clone(), true);
        let key = "abcdefgh23";
        let web = web_key(key).unwrap();
        let other = "w0123456789abcdef0123456789abcdef-p00000000000000000000000000000002";
        assert!(web_key("w0123456789abcdef0123456789abcdef-panel-2").is_none());
        assert!(web_key("panel-2").is_none());
        s.store_record(key, sample_record());
        s.store_record(&web, sample_record());
        s.store_record(other, sample_record());
        let keep = vec![key.to_string()];
        let v = s.web_records(&keep, &[]).unwrap()[0].2.clone();
        assert_eq!(s.keys().len(), 3);
        assert!(s.reserve(&web, true, None).is_err());
        let newer = Record { argv: vec!["another".into()], ..sample_record() };
        s.store_record(&web, newer.clone());
        s.web_records(&[], &[(key.to_string(), v.clone())]).unwrap();
        assert!(s.reserve(&web, true, Some(&v)).is_err());
        let fresh = s.web_records(&keep, &[]).unwrap()[0].2.clone();
        let start = s.reserve(&web, true, Some(&fresh)).unwrap();
        assert_eq!(start.record, Some(newer));
        start.consume().unwrap();
        drop(start);
        assert!(s.reserve(&web, true, Some(&fresh)).is_err());
        assert_eq!(s.keys().len(), 2);
        let panel = s.web_records(&[other.into()], &[]).unwrap()[0].2.clone();
        s.web_records(&[], &[(other.into(), panel)]).unwrap();
        assert_eq!(s.keys(), vec![key.to_string()]);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn separate_viewers_can_consume_their_own_records_after_an_unrelated_change() {
        let dir = tmp("viewers");
        let a = Store::open(dir.clone());
        a.store_record("abcdefgh23", sample_record());
        a.store_record("bbbbbbbbbb", sample_record());
        let b = Store::open(dir.clone());
        assert_eq!(a.take("abcdefgh23"), Some(sample_record()));
        assert_eq!(b.take("bbbbbbbbbb"), Some(sample_record()));
        assert!(Store::open(dir.clone()).keys().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn desktop_restore_does_not_prune_or_offer_a_live_program() {
        let dir = tmp("live-desktop");
        Store::open(dir.clone()).store_record("abcdefgh23", sample_record());
        let t = tap(&dir, 100);
        let s = &t.state.store;
        assert!(s.restore(&[], None).unwrap().is_empty());
        assert!(s.get("abcdefgh23").is_some());
        assert!(s.restore(&["abcdefgh23".into()], None).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_removal_and_resume_match_only_the_shown_run() {
        let dir = tmp("desktop-compare");
        let s = Store::open(dir.clone());
        let key = "abcdefgh23";
        let other = "bbbbbbbbbb";
        let old = sample_record();
        let newer = Record { run: old.run + 1, ..old.clone() };
        let version = revision(&newer);
        s.store_record(key, old.clone());
        s.store_record(other, sample_record());
        let stale = vec![(key.to_string(), revision(&old))];
        s.store_record(key, newer.clone());
        s.restore(&[], Some(&stale)).unwrap();
        assert_eq!(s.get(key), Some(newer.clone()));
        assert!(s.reserve_desktop(key, &revision(&old)).is_err());
        assert!(s.reserve_desktop("web-abcdefgh23", &version).is_err());
        assert!(s.reserve(key, true, Some(&version)).is_err());
        let claim = s.reserve_desktop(key, &version).unwrap();
        assert!(s.reserve_desktop(key, &version).is_err());
        let exact = vec![(key.to_string(), version.clone())];
        s.restore(&[], Some(&exact)).unwrap();
        assert_eq!(s.get(key), Some(newer.clone()));
        drop(claim);
        assert!(s.get(key).is_some());
        let claim = s.reserve_desktop(key, &version).unwrap();
        s.store_record(key, old.clone());
        assert!(claim.consume().is_err());
        drop(claim);
        assert_eq!(s.get(key), Some(old));
        s.restore(&[], Some(&stale)).unwrap();
        assert!(s.get(key).is_none());
        assert!(s.get(other).is_some());
        let claim = s.reserve_desktop(other, &revision(&sample_record())).unwrap();
        claim.consume().unwrap();
        assert!(claim.consume().is_err());
        assert!(s.keys().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn late_inventory_cannot_prune_a_newer_panel_record() {
        let dir = tmp("desktop-boot");
        let s = Store::open(dir.clone());
        s.store_record("panel-1", sample_record());
        s.store_record("panel-2", sample_record());
        let next = Store::open(dir.clone());
        let newer = Record { run: 2, ..sample_record() };
        next.store_record("panel-1", newer.clone());
        next.store_record("panel-3", sample_record());
        next.restore(&[], None).unwrap();
        let latest = Store::open(dir.clone());
        assert_eq!(latest.get("panel-1"), Some(newer));
        assert_eq!(latest.get("panel-2"), None);
        assert!(latest.get("panel-3").is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn desktop_panel_restore_is_bound_to_boot_and_consumed_only_once() {
        let dir = tmp("panel-boot");
        let s = Store::open(dir.clone());
        s.store_record("panel-1", sample_record());
        let boot = Store::open(dir.clone());
        let claim = boot.reserve_panel("panel-1").unwrap();
        assert_eq!(claim.record, Some(sample_record()));
        assert!(boot.reserve_panel("panel-1").is_err());
        assert!(boot.reserve_panel("abcdefgh23").is_err());
        boot.restore(&[], None).unwrap();
        drop(claim);
        assert!(boot.get("panel-1").is_some());
        let alternate = Store::open(dir.clone());
        let claim = boot.reserve_panel("panel-1").unwrap();
        let other = alternate.reserve_panel("panel-1").unwrap();
        claim.consume().unwrap();
        assert!(other.consume().is_err());
        drop((claim, other));
        boot.store_record("panel-1", Record { run: 2, ..sample_record() });
        assert!(boot.reserve_panel("panel-1").is_err());
        assert!(boot.get("panel-1").is_some());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn desktop_restore_cannot_discard_records_from_a_web_viewer() {
        let dir = tmp("mixed");
        let s = Store::open(dir.clone());
        let web = "web-abcdefgh23";
        s.store_record(web, sample_record());
        s.restore(&[], None).unwrap();
        assert_eq!(Store::open(dir.clone()).get(web), Some(sample_record()));
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn program_resume_take_requires_a_durable_delete() {
        let dir = tmp("take");
        let key = "abcdefgh23";
        let store = Store::open(dir.clone());
        store.store_record(key, sample_record());
        let stale = Store::open(dir.clone());
        let path = dir.join("resume.json");
        let previous = dir.join("previous");
        std::fs::rename(&path, &previous).unwrap();
        std::fs::create_dir(&path).unwrap();
        assert_eq!(store.take(key), None, "cannot execute a record while its deletion failed");
        std::fs::remove_dir(&path).unwrap();
        std::fs::rename(&previous, &path).unwrap();
        assert_eq!(store.take(key), Some(sample_record()));
        assert!(stale.take(key).is_none());
        assert!(Store::open(dir.clone()).take(key).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn program_resume_one_launch_wins_between_instances() {
        let dir = tmp("race");
        let key = "abcdefgh23";
        let first = Store::open(dir.clone());
        first.store_record(key, sample_record());
        let second = Store::open(dir.clone());
        let ready = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let a = scope.spawn(|| { ready.wait(); first.take(key) });
            let b = scope.spawn(|| { ready.wait(); second.take(key) });
            let records = [a.join().unwrap(), b.join().unwrap()];
            assert_eq!(records.into_iter().flatten().collect::<Vec<_>>(), [sample_record()]);
        });
        assert!(Store::open(dir.clone()).take(key).is_none());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn program_resume_refuses_linked_launch_files_and_parent_folders() {
        let h = tmp("linked");
        let outside = h.join("outside");
        private_dir(&outside).unwrap();
        let file = outside.join("launch-0123456789abcdef01234567.json");
        write_private(&file, br#"{"argv":["/bin/true"],"cwd":null}"#).unwrap();
        std::os::unix::fs::symlink(&outside, h.join(".omher")).unwrap();
        assert!(private_dir(&default_dir(&h)).is_err());
        assert!(!outside.join("resume").exists());
        let link = outside.join("launch-aaaaaaaaaaaaaaaaaaaaaaaa.json");
        std::os::unix::fs::symlink(&file, &link).unwrap();
        assert!(exec_plan(&link, &outside, None).is_err());
        assert!(file.is_file());
        assert!(link.is_symlink());
        std::fs::remove_dir_all(h).unwrap();
    }

    #[test]
    fn program_resume_stale_readers_cannot_restore_or_clear_a_newer_run() {
        let dir = tmp("stale");
        let t = tap(&dir, 100);
        let body = set(200, NOW, &["vim"], "");
        t.state.closed();
        assert_eq!(t.report(body.as_bytes(), NOW, &table), Outcome::Ignored);
        assert!(t.state.store.get("abcdefgh23").is_none());
        if supported() {
            let fresh = Tap::new(TOKEN.into(), Some(100), Arc::new(TapState {
                end: AtomicU8::new(LIVE), exited: Arc::new(AtomicBool::new(false)), key: t.state.key.clone(),
                run: 8, store: t.state.store.clone(),
            }));
            assert_eq!(fresh.report(body.as_bytes(), NOW, &table), Outcome::Accepted);
            let clear = report_body(&format!("pid=200:time={}:clear=1", NOW + 1), TOKEN);
            assert_eq!(t.report(clear.as_bytes(), NOW + 1, &table), Outcome::Ignored);
            assert_eq!(t.state.store.get("abcdefgh23").unwrap().run, 8);
            fresh.state.exited.store(true, Ordering::SeqCst);
            assert_eq!(fresh.report(clear.as_bytes(), NOW + 1, &table), Outcome::Ignored);
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn program_resume_repeated_reports_retain_at_most_one_watcher() {
        let dir = tmp("owners");
        let t = tap(&dir, 100);
        for n in 0..8 {
            let got = t.report(set(200, NOW + n, &["vim"], "").as_bytes(), NOW + n, &table);
            assert_eq!(got, if supported() { Outcome::Accepted } else { Outcome::Ignored });
        }
        assert!(Arc::strong_count(&t.state) <= 2, "one tap and at most one owner watcher");
        assert!(Arc::weak_count(&t.state) <= 2, "one current run and at most one owner watcher");
        t.state.closed();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn program_resume_store_file_modes_and_survives_reopen() {
        let dir = tmp("modes").join("resume");
        let t = tap(&dir, 100);
        // root takes no part (`supported`): the report is ignored and no record reaches the file
        if is_root() {
            assert_eq!(t.report(set(200, NOW, &["nvim"], "").as_bytes(), NOW, &table), Outcome::Ignored);
            assert!(Store::open(dir.clone()).get("abcdefgh23").is_none());
            let _ = std::fs::remove_dir_all(dir.parent().unwrap());
            return;
        }
        assert_eq!(t.report(set(200, NOW, &["nvim"], "").as_bytes(), NOW, &table), Outcome::Accepted);
        assert_eq!(std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(dir.join("resume.json")).unwrap().permissions().mode() & 0o777, 0o600);
        // omher quits: the record stays; the row closing removes it
        t.state.quitting();
        t.state.program_ended();
        let again = Store::open(dir.clone());
        assert_eq!(again.get("abcdefgh23").unwrap().argv, vec!["nvim".to_string()]);
        // one-shot: taken once, gone from the file at once
        assert!(again.take("abcdefgh23").is_some());
        assert!(again.take("abcdefgh23").is_none(), "taken once");
        assert!(Store::open(dir.clone()).get("abcdefgh23").is_none());
        let _ = std::fs::remove_dir_all(dir.parent().unwrap());
    }

    #[test]
    fn program_resume_record_goes_when_the_terminal_ends_or_closes() {
        let dir = tmp("ends");
        let t = tap(&dir, 100);
        t.report(set(200, NOW, &["nvim"], "").as_bytes(), NOW, &table);
        t.state.program_ended();
        assert!(t.state.store.get("abcdefgh23").is_none());
        let t = tap(&dir, 100);
        t.report(set(200, NOW + 1, &["nvim"], "").as_bytes(), NOW + 1, &table);
        t.state.closed();
        assert!(t.state.store.get("abcdefgh23").is_none());
        // restore keeps only the rows still listed
        let s = Store::open(dir.clone());
        let r = Record { argv: vec!["/usr/bin/vim".into()], cwd: None, cwd_reported: false, pid: 1, start: 0, uid: my_uid(), time: NOW, run: 1 };
        s.store_record("aaaaaaaaaa", r.clone());
        s.store_record("bbbbbbbbbb", r.clone());
        let s = Store::open(dir.clone());
        assert_eq!(s.restore(&["aaaaaaaaaa".into()], None).unwrap(), vec![("aaaaaaaaaa".to_string(), "vim".to_string(), revision(&r))]);
        assert_eq!(s.keys(), vec!["aaaaaaaaaa".to_string()]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn program_resume_pid_must_descend_from_the_terminal() {
        let root = std::process::id();
        let mut child = std::process::Command::new("/bin/sleep").arg("5").spawn().unwrap();
        let uid = my_uid();
        assert!(owned_by_terminal(child.id(), root, uid, &proc_info).is_some());
        assert!(owned_by_terminal(root, root, uid, &proc_info).is_some());
        // our parent is not our descendant; another uid is refused
        let parent = proc_info(root).unwrap().ppid;
        assert!(owned_by_terminal(parent, root, uid, &proc_info).is_none());
        assert!(owned_by_terminal(child.id(), root, uid + 1, &proc_info).is_none());
        let start = proc_info(child.id()).unwrap().start;
        child.kill().unwrap();
        child.wait().unwrap();
        assert!(proc_info(child.id()).is_none_or(|p| p.start != start));
    }

    #[test]
    fn program_resume_argv_stays_text() {
        let dir = tmp("argv");
        let work = dir.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let rdir = dir.join("resume");
        let out = dir.join("out.txt");
        let r = Record {
            argv: vec!["sh".into(), "-c".into(), "printf '%s|' \"$0\" \"$@\" > \"$OUT\"; echo >> \"$OUT\"; pwd >> \"$OUT\"".into(), "$(touch pwned)".into(), "a; touch pwned2".into(), "`touch pwned3`".into()],
            cwd: Some(work.to_string_lossy().into_owned()),
            cwd_reported: true,
            pid: 1,
            start: 0,
            uid: my_uid(),
            time: NOW,
            run: 1,
        };
        // root takes no part (`supported`): no launch is made from any record
        if is_root() {
            assert!(prepare(&r, &rdir).is_none());
            let _ = std::fs::remove_dir_all(&dir);
            return;
        }
        let l = prepare(&r, &rdir).unwrap();
        assert_eq!(std::fs::metadata(&l.file).unwrap().permissions().mode() & 0o777, 0o600);
        // the typed line names omher and the launch file only: no byte of the argv
        let line = typed_line(Path::new("/Applications/omher.app/Contents/MacOS/omher"), &l.file).unwrap();
        assert!(!line.contains("pwned") && !line.contains("printf"), "{line}");
        assert!(line.starts_with(" '/Applications/omher.app/Contents/MacOS/omher' --resume-exec '"), "{line}");
        let (program, argv, cwd) = exec_plan(&l.file, &rdir, Some(std::ffi::OsStr::new("/usr/bin:/bin"))).unwrap();
        assert!(!l.file.exists(), "the launch file is used once");
        assert!(exec_plan(&l.file, &rdir, None).is_err());
        let st = exec_command(&program, &argv, cwd.as_deref()).env("OUT", &out).status().unwrap();
        assert!(st.success());
        let got = std::fs::read_to_string(&out).unwrap();
        // `sh -c script $0 $@`: the elements arrive one each, unchanged, and nothing ran them
        assert_eq!(got.lines().next().unwrap(), "$(touch pwned)|a; touch pwned2|`touch pwned3`|");
        assert_eq!(Path::new(got.lines().nth(1).unwrap()).canonicalize().unwrap(), work.canonicalize().unwrap());
        for f in ["pwned", "pwned2", "pwned3"] {
            assert!(!work.join(f).exists() && !dir.join(f).exists(), "{f}");
        }
        // a reported folder that is gone drops the record; another user's record is dropped
        let gone = Record { cwd: Some("/nonexistent/omher-x".into()), ..r.clone() };
        assert!(prepare(&gone, &rdir).is_none());
        assert!(prepare(&Record { uid: my_uid() + 1, ..r.clone() }, &rdir).is_none());
        // a launch file another process could read, or outside the store, is refused
        let l = prepare(&r, &rdir).unwrap();
        std::fs::set_permissions(&l.file, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(exec_plan(&l.file, &rdir, None).unwrap_err(), ExecError::NotPrivate);
        let outside = dir.join("launch-x.json");
        std::fs::write(&outside, b"{}").unwrap();
        assert_eq!(exec_plan(&outside, &rdir, None).unwrap_err(), ExecError::NotPrivate);
        // paths with a quote are never typed
        assert!(typed_line(Path::new("/a'b/omher"), &l.file).is_none());
        assert!(types_into(Path::new("/bin/zsh")) && types_into(Path::new("/opt/homebrew/bin/fish")) && !types_into(Path::new("/usr/bin/nu")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn program_resume_display_is_escaped() {
        assert_eq!(label(&["/usr/bin/vi\u{202e}m".into()]), "vi\\u202Em");
        assert_eq!(escaped("a\u{1b}b"), "a\\u001Bb");
    }
}

/// For the sessions tests' report scripts.
#[cfg(all(test, unix))]
pub(crate) use tests::b64;

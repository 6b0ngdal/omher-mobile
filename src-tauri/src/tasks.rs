//! Tasks (the sidebar's Tasks row and the Tasks page): open issues and pull / merge requests of one repository, read
//! through the person's own GitHub CLI (`gh`) or GitLab CLI (`glab`), read-only (BOUNDARY rule 33).
//!
//! The idea and the page's shape come from Orca's Tasks (stablyai/orca, MIT License, Copyright (c) 2026 Lovecast
//! Inc.; src/renderer/src/components/sidebar/SidebarTaskNavButton.tsx, src/renderer/src/components/task-page/**,
//! src/main/github|gitlab). No Orca code is copied here: the argv and parsing are omher's own.
//!
//! What crosses from the page is only: the source (`github` / `gitlab`), the repository (`owner/repo`, checked
//! below), the filter and kind (fixed words), the page number and an item number. Every program runs as a fixed argv
//! with no shell, nothing on stdin, at most 20 seconds. Only the sign-in status is kept for 60 seconds. omher passes no
//! token, reads none (`auth status` is judged by its exit code alone, its output goes nowhere) and changes nothing:
//! every argv here is a `list`, `view` or `auth status`. Every text a CLI answers passes `mask_secrets` before it
//! leaves this module, so a token-like string in an issue never reaches the page.
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use regex::{Regex, RegexBuilder};
use serde::Serialize;
use serde_json::Value;

use crate::accounts::{resolve, search_dirs};
use crate::bridge::Os;

/// Rows a page shows.
pub const PAGE: usize = 25;
/// The last page asked for (100 000 rows). Every page is one call of at most `PAGE + 1 + MAX_SEEN` rows, however
/// deep it is: GitHub pages start below the row the page before ended on (`After`), GitLab's CLI has `--page`.
pub const MAX_PAGE: u32 = 3999;
/// The most rows of one second a GitHub page may have to skip (more rows opened in the same second: the page fails).
const MAX_SEEN: usize = 100;
/// How long a program may run.
pub const TIMEOUT: Duration = Duration::from_secs(20);
/// How long an answer is kept for the same argv.
pub const KEEP: Duration = Duration::from_secs(60);
/// The most bytes of a program's output read.
const MAX_OUT: u64 = 16 << 20;
/// The most characters of an item's description or a comment passed to the page.
const MAX_BODY: usize = 64 * 1024;
/// The most comments passed to the page.
const MAX_COMMENTS: usize = 50;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Source {
    Github,
    Gitlab,
}

impl Source {
    pub fn parse(s: &str) -> Result<Source, String> {
        match s {
            "github" => Ok(Source::Github),
            "gitlab" => Ok(Source::Gitlab),
            _ => Err(format!("unknown task source {s:?}")),
        }
    }
    pub fn program(self) -> &'static str {
        match self {
            Source::Github => "gh",
            Source::Gitlab => "glab",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Issues,
    /// pull requests (GitHub) or merge requests (GitLab)
    Changes,
}

impl Kind {
    pub fn parse(s: &str) -> Result<Kind, String> {
        match s {
            "issues" => Ok(Kind::Issues),
            "prs" => Ok(Kind::Changes),
            _ => Err(format!("unknown task kind {s:?}")),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Filter {
    Assigned,
    Created,
    Mentioned,
    Open,
}

impl Filter {
    pub fn parse(s: &str) -> Result<Filter, String> {
        match s {
            "assigned" => Ok(Filter::Assigned),
            "created" => Ok(Filter::Created),
            "mentioned" => Ok(Filter::Mentioned),
            "open" => Ok(Filter::Open),
            _ => Err(format!("unknown task filter {s:?}")),
        }
    }
}

fn segment_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && !s.starts_with('-')
        && !s.starts_with('.')
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

/// `repo` when it names a repository: `owner/repo` for GitHub (`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`), and for GitLab
/// also a project under subgroups (`group/sub/project`, at most 6 parts). No part may start with `-` or `.`, so a
/// name is never read as an option or a path.
pub fn check_repo(source: Source, repo: &str) -> Result<String, String> {
    let parts: Vec<&str> = repo.split('/').collect();
    let n_ok = match source {
        Source::Github => parts.len() == 2,
        Source::Gitlab => (2..=6).contains(&parts.len()),
    };
    if !n_ok || !parts.iter().all(|p| segment_ok(p)) {
        return Err(format!("not a repository: {repo:?}"));
    }
    Ok(repo.to_string())
}

/// The argv (after the program) that tells whether the CLI is signed in. Only its exit code is used.
pub fn auth_argv(_source: Source) -> Vec<String> {
    vec!["auth".into(), "status".into()]
}

const GH_ISSUE_FIELDS: &str = "number,title,state,url,labels,author,createdAt,updatedAt";
const GH_PR_FIELDS: &str = "number,title,state,url,labels,author,createdAt,updatedAt,isDraft,statusCheckRollup";
const GH_ISSUE_VIEW: &str = "number,title,state,url,body,author,createdAt,updatedAt,labels,comments";
const GH_PR_VIEW: &str = "number,title,state,url,body,author,createdAt,updatedAt,labels,comments,isDraft,statusCheckRollup";

fn s(v: &str) -> String {
    v.to_string()
}

/// Where a GitHub page starts. gh lists newest first; page `n` asks for the rows opened at or before `created` (the
/// second the page before ended on) and drops `seen`, the rows of that same second earlier pages already showed. So
/// a page deep in a long list costs one call of `PAGE + 1 + seen` rows, never every row above it.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct After {
    /// seconds since the epoch
    pub created: i64,
    pub seen: Vec<u64>,
}

/// `2026-11-15T18:19:59Z` for seconds since the epoch (the inverse of `epoch`).
pub fn iso(t: i64) -> String {
    let (days, secs) = (t.div_euclid(86_400), t.rem_euclid(86_400));
    // civil from days (Howard Hinnant)
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", secs / 3600, secs % 3600 / 60, secs % 60)
}

/// The list argv for one page. `None` when the source has no such filter (GitLab's CLI has no "mentions me").
/// `after`: where a GitHub page after the first starts (`Tasks` keeps it from the page before).
pub fn list_argv(source: Source, kind: Kind, repo: &str, filter: Filter, page: u32, after: Option<&After>) -> Result<Option<Vec<String>>, String> {
    let repo = check_repo(source, repo)?;
    if page > MAX_PAGE {
        return Err(format!("page {page} is past the last one"));
    }
    Ok(match source {
        Source::Github => {
            if page > 0 && after.is_none() {
                return Err(format!("page {} follows a page not read yet", page + 1));
            }
            let seen = after.map_or(0, |a| a.seen.len());
            if seen > MAX_SEEN {
                return Err(format!("more than {MAX_SEEN} items were opened in one second"));
            }
            let (noun, fields) = match kind {
                Kind::Issues => ("issue", GH_ISSUE_FIELDS),
                Kind::Changes => ("pr", GH_PR_FIELDS),
            };
            let limit = PAGE + 1 + seen;
            let mut a = vec![s(noun), s("list"), s("--repo"), repo, s("--state"), s("open"), s("--json"), s(fields), s("--limit"), limit.to_string()];
            let mut search = vec![];
            match (filter, kind) {
                (Filter::Assigned, _) => a.extend([s("--assignee"), s("@me")]),
                (Filter::Created, _) => a.extend([s("--author"), s("@me")]),
                (Filter::Mentioned, Kind::Issues) => a.extend([s("--mention"), s("@me")]),
                (Filter::Mentioned, Kind::Changes) => search.push(s("mentions:@me")),
                (Filter::Open, _) => {}
            }
            search.push(s("sort:created-desc"));
            if let Some(at) = after {
                search.push(format!("created:<={}", iso(at.created)));
            }
            a.extend([s("--search"), search.join(" ")]);
            Some(a)
        }
        Source::Gitlab => {
            let noun = match kind {
                Kind::Issues => "issue",
                Kind::Changes => "mr",
            };
            let mut a = vec![s(noun), s("list"), s("--repo"), repo, s("--output"), s("json"), s("--per-page"), PAGE.to_string(), s("--page"), (page + 1).to_string()];
            match filter {
                Filter::Assigned => a.push(s("--assignee=@me")),
                Filter::Created => a.push(s("--author=@me")),
                Filter::Mentioned => return Ok(None),
                Filter::Open => {}
            }
            Some(a)
        }
    })
}

/// The view argv for item `number`.
pub fn view_argv(source: Source, kind: Kind, repo: &str, number: u64) -> Result<Vec<String>, String> {
    let repo = check_repo(source, repo)?;
    if number == 0 || number > 100_000_000 {
        return Err(format!("not an item number: {number}"));
    }
    Ok(match source {
        Source::Github => {
            let (noun, fields) = match kind {
                Kind::Issues => ("issue", GH_ISSUE_VIEW),
                Kind::Changes => ("pr", GH_PR_VIEW),
            };
            vec![s(noun), s("view"), number.to_string(), s("--repo"), repo, s("--json"), s(fields)]
        }
        Source::Gitlab => {
            let noun = match kind {
                Kind::Issues => "issue",
                Kind::Changes => "mr",
            };
            vec![s(noun), s("view"), number.to_string(), s("--repo"), repo, s("--output"), s("json")]
        }
    })
}

// ---- the shapes the page gets ------------------------------------------------------------------

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Label {
    pub name: String,
    /// `rrggbb` when the source gave one
    pub color: String,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Checks {
    pub passed: u32,
    pub failed: u32,
    pub pending: u32,
    pub total: u32,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Item {
    pub number: u64,
    pub title: String,
    /// `open`, `closed`, `merged` or `draft`
    pub state: String,
    pub url: String,
    pub labels: Vec<Label>,
    pub author: String,
    /// seconds since the epoch (0: unknown)
    pub created: i64,
    pub updated: i64,
    /// pull / merge requests only
    pub checks: Option<Checks>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Comment {
    pub author: String,
    pub body: String,
    pub created: i64,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Check {
    pub name: String,
    /// `passed`, `failed`, `pending` or `skipped`
    pub state: String,
    pub url: String,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Detail {
    pub item: Item,
    pub body: String,
    pub comments: Vec<Comment>,
    pub checks: Vec<Check>,
}

#[derive(Clone, Debug, Default, Serialize, PartialEq)]
pub struct Page {
    pub items: Vec<Item>,
    /// another page may follow
    pub more: bool,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Status {
    /// the CLI was found
    pub installed: bool,
    /// `auth status` exited 0
    pub signed_in: bool,
}

// ---- parsing ------------------------------------------------------------------------------------

/// omher's one masker (src/lib/secrets.json: the bridge and the page use the same patterns).
const SECRETS: &str = include_str!("../../src/lib/secrets.json");

struct Secrets {
    /// a fixed-length family broken over lines: (pattern, body length)
    split: Vec<(Regex, usize)>,
    tokens: Regex,
    assigned: Regex,
    mask: String,
}

fn secrets() -> &'static Secrets {
    static R: OnceLock<Secrets> = OnceLock::new();
    R.get_or_init(|| {
        let v: Value = serde_json::from_str(SECRETS).expect("secrets.json");
        let get = |k: &str| v[k].as_str().expect("secrets.json key").to_string();
        let split = v["split"].as_array().expect("secrets.json split").iter()
            .map(|e| (Regex::new(e[0].as_str().expect("split pattern")).expect("split pattern"), e[1].as_u64().expect("split length") as usize))
            .collect();
        let tokens = Regex::new(&get("tokens")).expect("secrets.json tokens");
        let assigned = RegexBuilder::new(&get("assigned")).case_insensitive(true).build().expect("secrets.json assigned");
        Secrets { split, tokens, assigned, mask: get("mask") }
    })
}

/// A `split` match: the prefix and the body's pieces up to exactly `n` token characters become `mask` (the pieces
/// after stay); left as it is when the pieces do not make exactly `n` at the end of one.
fn split_token(c: &regex::Captures, n: usize, mask: &str) -> String {
    let body = &c[1];
    let mut k = 0;
    for (i, ch) in body.char_indices() {
        if ch.is_whitespace() {
            continue;
        }
        k += 1;
        if k == n {
            let rest = &body[i + ch.len_utf8()..];
            return if rest.is_empty() || rest.starts_with(char::is_whitespace) { format!("{mask}{rest}") } else { c[0].to_string() };
        }
    }
    c[0].to_string()
}

/// `t` with every token-like string replaced by `••••` (an assignment keeps its name: `token=••••`).
pub fn mask_secrets(t: &str) -> String {
    let s = secrets();
    let mut t = t.to_string();
    for (rx, n) in &s.split {
        t = rx.replace_all(&t, |c: &regex::Captures| split_token(c, *n, &s.mask)).into_owned();
    }
    let t = s.tokens.replace_all(&t, s.mask.as_str());
    s.assigned.replace_all(&t, |c: &regex::Captures| format!("{}={}", &c[1], s.mask)).into_owned()
}

/// A text field of a CLI answer: control characters out, token-like strings masked.
pub(crate) fn text(v: &Value, k: &str) -> String {
    clean(v.get(k).and_then(Value::as_str).unwrap_or(""))
}

fn clean(raw: &str) -> String {
    let t: String = raw.chars().filter(|c| !c.is_control() || *c == '\n' || *c == '\t').collect();
    mask_secrets(&t)
}

fn clip(mut t: String, n: usize) -> String {
    if t.len() > n {
        let mut at = n;
        while !t.is_char_boundary(at) {
            at -= 1;
        }
        t.truncate(at);
        t.push('…');
    }
    t
}

pub(crate) fn one_line(t: String, n: usize) -> String {
    clip(t.split_whitespace().collect::<Vec<_>>().join(" "), n)
}

/// Seconds since the epoch of an RFC 3339 time (`2026-11-15T18:19:59Z`, `2026-11-15T18:19:59.123+09:00`); 0 when
/// it is not one.
pub fn epoch(t: &str) -> i64 {
    let b = t.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') || b[13] != b':' || b[16] != b':' {
        return 0;
    }
    if !t.is_ascii() {
        return 0;
    }
    let num = |r: std::ops::Range<usize>| t.get(r).filter(|x| x.bytes().all(|c| c.is_ascii_digit())).and_then(|x| x.parse::<i64>().ok());
    let (Some(y), Some(mo), Some(d), Some(h), Some(mi), Some(sec)) = (num(0..4), num(5..7), num(8..10), num(11..13), num(14..16), num(17..19)) else {
        return 0;
    };
    let last = match mo {
        2 if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        1..=12 => 31,
        _ => return 0,
    };
    if d == 0 || d > last || h >= 24 || mi >= 60 || sec >= 60 {
        return 0;
    }
    // days from civil (Howard Hinnant)
    let (y2, m2) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let doy = (153 * m2 + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let mut rest = &t[19..];
    if let Some(fraction) = rest.strip_prefix('.') {
        rest = fraction.trim_start_matches(|c: char| c.is_ascii_digit());
        if rest.len() == fraction.len() {
            return 0;
        }
    }
    let off = match rest.as_bytes() {
        b"Z" | b"z" | b"" => 0,
        [sign @ (b'+' | b'-'), a, b, b':', c, d] if [a, b, c, d].iter().all(|n| n.is_ascii_digit()) => {
            let oh = (a - b'0') * 10 + b - b'0';
            let om = (c - b'0') * 10 + d - b'0';
            if oh >= 24 || om >= 60 {
                return 0;
            }
            (oh as i64 * 3600 + om as i64 * 60) * if *sign == b'-' { -1 } else { 1 }
        }
        _ => return 0,
    };
    days * 86_400 + h * 3600 + mi * 60 + sec - off
}

pub(crate) fn gh_author(v: &Value) -> String {
    v.get("author").map(|a| text(a, "login")).unwrap_or_default()
}

pub(crate) fn gh_labels(v: &Value) -> Vec<Label> {
    v.get("labels")
        .and_then(Value::as_array)
        .map(|ls| ls.iter().take(12).map(|l| Label { name: one_line(text(l, "name"), 60), color: text(l, "color") }).filter(|l| !l.name.is_empty()).collect())
        .unwrap_or_default()
}

/// One GitHub check (a CheckRun or a StatusContext of `statusCheckRollup`) as passed / failed / pending / skipped.
fn gh_check_state(c: &Value) -> &'static str {
    let up = |k: &str| c.get(k).and_then(Value::as_str).unwrap_or("").to_ascii_uppercase();
    if c.get("__typename").and_then(Value::as_str) == Some("StatusContext") || (c.get("status").is_none() && c.get("state").is_some()) {
        return match up("state").as_str() {
            "SUCCESS" => "passed",
            "FAILURE" | "ERROR" => "failed",
            _ => "pending",
        };
    }
    if up("status") != "COMPLETED" {
        return "pending";
    }
    match up("conclusion").as_str() {
        "SUCCESS" | "NEUTRAL" => "passed",
        "SKIPPED" => "skipped",
        "" => "pending",
        _ => "failed",
    }
}

pub(crate) fn gh_checks(v: &Value) -> Option<(Checks, Vec<Check>)> {
    let rows = v.get("statusCheckRollup")?.as_array()?;
    let mut sum = Checks::default();
    let mut list = Vec::new();
    for c in rows {
        let st = gh_check_state(c);
        match st {
            "passed" | "skipped" => sum.passed += 1,
            "failed" => sum.failed += 1,
            _ => sum.pending += 1,
        }
        sum.total += 1;
        let name = if c.get("name").is_some() { text(c, "name") } else { text(c, "context") };
        let url = if c.get("detailsUrl").is_some() { text(c, "detailsUrl") } else { text(c, "targetUrl") };
        list.push(Check { name: one_line(name, 120), state: st.into(), url: web_url(&url) });
    }
    Some((sum, list))
}

/// `u` when it is an https address (anything else is dropped: the page opens only https links from here).
pub(crate) fn web_url(u: &str) -> String {
    if u.starts_with("https://") && !u.chars().any(|c| c.is_whitespace() || c.is_control()) { u.to_string() } else { String::new() }
}

fn gh_item(v: &Value, change: bool) -> Item {
    let draft = v.get("isDraft").and_then(Value::as_bool).unwrap_or(false);
    let state = match text(v, "state").to_ascii_uppercase().as_str() {
        "MERGED" => "merged",
        "CLOSED" => "closed",
        _ if draft => "draft",
        _ => "open",
    };
    Item {
        number: v.get("number").and_then(Value::as_u64).unwrap_or(0),
        title: one_line(text(v, "title"), 300),
        state: state.into(),
        url: web_url(&text(v, "url")),
        labels: gh_labels(v),
        author: gh_author(v),
        created: epoch(&text(v, "createdAt")),
        updated: epoch(&text(v, "updatedAt")),
        checks: if change { Some(gh_checks(v).map(|c| c.0).unwrap_or_default()) } else { None },
    }
}

fn gl_item(v: &Value, change: bool) -> Item {
    let draft = v.get("draft").and_then(Value::as_bool).unwrap_or(false) || v.get("work_in_progress").and_then(Value::as_bool).unwrap_or(false);
    let state = match text(v, "state").as_str() {
        "merged" => "merged",
        "closed" | "locked" => "closed",
        _ if draft => "draft",
        _ => "open",
    };
    let labels = v
        .get("labels")
        .and_then(Value::as_array)
        .map(|ls| {
            ls.iter()
                .take(12)
                .filter_map(|l| l.as_str().map(|n| Label { name: one_line(clean(n), 60), color: String::new() }).or_else(|| Some(Label { name: one_line(text(l, "name"), 60), color: text(l, "color").trim_start_matches('#').to_string() })))
                .filter(|l| !l.name.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let checks = if change {
        let p = v.get("head_pipeline").filter(|p| p.is_object()).or_else(|| v.get("pipeline").filter(|p| p.is_object()));
        Some(match p.map(|p| text(p, "status")).as_deref() {
            Some("success") => Checks { passed: 1, total: 1, ..Default::default() },
            Some("failed") | Some("canceled") => Checks { failed: 1, total: 1, ..Default::default() },
            Some("") | None => Checks::default(),
            Some(_) => Checks { pending: 1, total: 1, ..Default::default() },
        })
    } else {
        None
    };
    Item {
        number: v.get("iid").and_then(Value::as_u64).unwrap_or(0),
        title: one_line(text(v, "title"), 300),
        state: state.into(),
        url: web_url(&text(v, "web_url")),
        labels,
        author: v.get("author").map(|a| text(a, "username")).unwrap_or_default(),
        created: epoch(&text(v, "created_at")),
        updated: epoch(&text(v, "updated_at")),
        checks,
    }
}

/// A list answer (a JSON array) as one page of items, and where the next GitHub page starts (None: no next page,
/// or GitLab, which pages by number). `page` is the page asked for, `after` the start `list_argv` was given.
pub fn parse_list(source: Source, kind: Kind, page: u32, after: Option<&After>, out: &str) -> Result<(Page, Option<After>), String> {
    let v: Value = serde_json::from_str(out.trim()).map_err(|e| format!("{} answered something that is not JSON: {e}", source.program()))?;
    let rows = v.as_array().ok_or_else(|| format!("{} did not answer a list", source.program()))?;
    let change = kind == Kind::Changes;
    Ok(match source {
        Source::Github => {
            let shown = |i: &Item| after.is_some_and(|a| i.created == a.created && a.seen.contains(&i.number));
            let mut items: Vec<Item> = rows.iter().map(|r| gh_item(r, change)).filter(|i| i.number > 0 && !shown(i)).collect();
            let more = items.len() > PAGE && page < MAX_PAGE;
            items.truncate(PAGE);
            let next = items.last().filter(|_| more).map(|last| {
                let mut seen: Vec<u64> = after.filter(|a| a.created == last.created).map(|a| a.seen.clone()).unwrap_or_default();
                seen.extend(items.iter().filter(|i| i.created == last.created).map(|i| i.number));
                After { created: last.created, seen }
            });
            (Page { items, more }, next)
        }
        Source::Gitlab => {
            let items: Vec<Item> = rows.iter().take(PAGE).map(|r| gl_item(r, change)).filter(|i| i.number > 0).collect();
            (Page { more: rows.len() >= PAGE && page < MAX_PAGE, items }, None)
        }
    })
}

/// A view answer as the drawer's detail.
pub fn parse_view(source: Source, kind: Kind, out: &str) -> Result<Detail, String> {
    let v: Value = serde_json::from_str(out.trim()).map_err(|e| format!("{} answered something that is not JSON: {e}", source.program()))?;
    if !v.is_object() {
        return Err(format!("{} did not answer an item", source.program()));
    }
    let change = kind == Kind::Changes;
    Ok(match source {
        Source::Github => {
            let comments = v
                .get("comments")
                .and_then(Value::as_array)
                .map(|cs| {
                    cs.iter()
                        .rev()
                        .take(MAX_COMMENTS)
                        .rev()
                        .map(|c| Comment { author: gh_author(c), body: clip(text(c, "body"), MAX_BODY), created: epoch(&text(c, "createdAt")) })
                        .collect()
                })
                .unwrap_or_default();
            Detail {
                item: gh_item(&v, change),
                body: clip(text(&v, "body"), MAX_BODY),
                comments,
                checks: if change { gh_checks(&v).map(|c| c.1).unwrap_or_default() } else { vec![] },
            }
        }
        Source::Gitlab => {
            let comments = v
                .get("notes")
                .or_else(|| v.get("comments"))
                .and_then(Value::as_array)
                .map(|cs| {
                    cs.iter()
                        .filter(|c| !c.get("system").and_then(Value::as_bool).unwrap_or(false))
                        .take(MAX_COMMENTS)
                        .map(|c| Comment { author: c.get("author").map(|a| text(a, "username")).unwrap_or_default(), body: clip(text(c, "body"), MAX_BODY), created: epoch(&text(c, "created_at")) })
                        .collect()
                })
                .unwrap_or_default();
            let mut checks = vec![];
            if change {
                if let Some(p) = v.get("head_pipeline").filter(|p| p.is_object()).or_else(|| v.get("pipeline").filter(|p| p.is_object())) {
                    let st = match text(p, "status").as_str() {
                        "success" => "passed",
                        "failed" | "canceled" => "failed",
                        "skipped" => "skipped",
                        _ => "pending",
                    };
                    checks.push(Check { name: format!("pipeline #{}", p.get("id").and_then(Value::as_u64).unwrap_or(0)), state: st.into(), url: web_url(&text(p, "web_url")) });
                }
            }
            Detail { item: gl_item(&v, change), body: clip(text(&v, "description"), MAX_BODY), comments, checks }
        }
    })
}

// ---- the repository of a folder (read from its git config file, no program) -------------------------

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct Remote {
    pub source: String,
    pub repo: String,
}

/// The source and `owner/repo` of a remote address: `https://github.com/o/r(.git)`, `git@github.com:o/r.git`,
/// `ssh://git@github.com/o/r.git`, and the same for a host whose name has `gitlab` in it. Anything else: None.
fn remote_parts(url: &str) -> Option<(String, String)> {
    let u = url.trim();
    let (host, path) = if let Some(rest) = u.strip_prefix("https://").or_else(|| u.strip_prefix("http://")).or_else(|| u.strip_prefix("ssh://")).or_else(|| u.strip_prefix("git://")) {
        let (authority, path) = rest.split_once('/')?;
        let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
        let host = match host.split_once(':') {
            Some((h, "443")) if u.starts_with("https://") => h,
            Some((h, "80")) if u.starts_with("http://") => h,
            Some((h, "22")) if u.starts_with("ssh://") => h,
            Some(_) => return None,
            None => host,
        };
        (host.to_string(), path.to_string())
    } else if let Some((left, path)) = u.split_once(':') {
        let host = left.rsplit_once('@').map(|(_, h)| h).unwrap_or(left);
        if host.contains('/') {
            return None;
        }
        (host.to_string(), path.to_string())
    } else {
        return None;
    };
    Some((host.to_ascii_lowercase(), path))
}

fn parse_remote(url: &str) -> Option<(String, Remote)> {
    let (host, path) = remote_parts(url)?;
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let source = if host == "github.com" || host == "www.github.com" {
        Source::Github
    } else if host.split('.').any(|p| p == "gitlab") {
        Source::Gitlab
    } else {
        return None;
    };
    let repo = check_repo(source, path).ok()?;
    Some((host, Remote { source: if source == Source::Github { "github".into() } else { "gitlab".into() }, repo }))
}

fn read_small(p: &Path) -> Option<String> {
    crate::git_branch::read_git_text::<{ 256 * 1024 }>(p)
}

/// The `url` of remote `origin` (else the first remote) in a git config file's text.
pub fn config_remote_url(cfg: &str) -> Option<String> {
    let mut section: Option<String> = None;
    let mut first: Option<String> = None;
    for line in cfg.lines() {
        let l = line.trim();
        if l.starts_with('[') {
            section = l.strip_prefix("[remote \"").and_then(|r| r.strip_suffix("\"]")).map(str::to_string);
            continue;
        }
        let Some(name) = &section else { continue };
        if let Some((k, v)) = l.split_once('=') {
            if k.trim().eq_ignore_ascii_case("url") {
                let v = v.trim().trim_matches('"').to_string();
                if name == "origin" {
                    return Some(v);
                }
                first.get_or_insert(v);
            }
        }
    }
    first
}

/// The repository folder `cwd` is in, as a remote this page can list. Reads `.git/config` (for a worktree, the
/// main repository's, through `commondir`); runs nothing.
pub fn folder_remote(cwd: &Path) -> Option<Remote> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return None;
    }
    let git = crate::git_branch::git_dir(cwd)?;
    let common = read_small(&git.join("commondir")).map(|c| {
        let p = PathBuf::from(c.trim());
        if p.is_absolute() { p } else { git.join(p) }
    });
    let cfg = read_small(&common.unwrap_or(git).join("config"))?;
    let (host, remote) = parse_remote(&config_remote_url(&cfg)?)?;
    // The automatic choice has no site field. Never send a private server's path to the default site.
    matches!(host.as_str(), "github.com" | "www.github.com" | "gitlab.com").then_some(remote)
}

// ---- running the CLI ----------------------------------------------------------------------------

fn host_env(k: &str) -> Option<String> {
    std::env::var(k).ok()
}

#[cfg(unix)]
fn is_program(p: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(p).map(|m| m.is_file() && m.permissions().mode() & 0o111 != 0).unwrap_or(false)
}

#[cfg(not(unix))]
fn is_program(p: &Path) -> bool {
    p.is_file()
}

/// Where `program` is on this computer (PATH plus the usual install folders), if anywhere.
pub fn find(program: &str) -> Option<PathBuf> {
    let os = Os::current();
    let dirs = search_dirs(&host_env, os);
    resolve(program, &dirs, is_program, os)
}

/// What a run gave: its exit code (None: killed or timed out) and its output.
pub struct Ran {
    pub code: Option<i32>,
    pub out: String,
    pub err: String,
}

static ACTIVE_READS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct ActiveRead;
impl Drop for ActiveRead {
    fn drop(&mut self) {
        ACTIVE_READS.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

pub(crate) fn wait_for_quit() {
    let deadline = Instant::now() + Duration::from_secs(1);
    while ACTIVE_READS.load(std::sync::atomic::Ordering::SeqCst) != 0 && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Run `exe argv` with no shell, nothing on stdin, at most `TIMEOUT`, stopped as soon as omher starts quitting. The
/// CLI's prompts and colours are off. With `keep` false its output goes nowhere (`auth status`, whose output can name
/// a token): only the exit code is read.
pub(crate) fn run(exe: &Path, argv: &[String], keep: bool) -> Result<Ran, String> {
    run_env(exe, argv, keep, &[], &[])
}

/// `run`, with `env` added to this one child's environment only (gh_me.rs: `GH_HOST`, and a chosen GitHub account's
/// token for that one call) and the variables named in `unset` taken out of it. Nothing in `env` is logged, kept or
/// put in an error line here.
pub fn run_env(exe: &Path, argv: &[String], keep: bool, env: &[(&str, &str)], unset: &[&str]) -> Result<Ran, String> {
    run_full(exe, argv, keep, &[], env, unset)
}

/// `run_env`, with `inherited` set first as if omher itself had been started with it (gh_me.rs's tests: an inherited
/// token without touching this process's environment), so `unset` takes it out as it would the real one.
pub(crate) fn run_full(exe: &Path, argv: &[String], keep: bool, inherited: &[(&str, &str)], env: &[(&str, &str)], unset: &[&str]) -> Result<Ran, String> {
    crate::session_end::may_start()?; // nothing new starts while omher is quitting (session_end.rs)
    let out = || if keep { Stdio::piped() } else { Stdio::null() };
    let mut cmd = Command::new(exe);
    cmd.args(argv)
        .stdin(Stdio::null())
        .stdout(out())
        .stderr(out())
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("GLAB_NO_PROMPT", "1")
        .env("NO_COLOR", "1");
    for (k, v) in inherited {
        cmd.env(k, v);
    }
    for k in unset {
        cmd.env_remove(k);
    }
    for (k, v) in env {
        cmd.env(k, v);
    }
    crate::appimage::host_env(&mut cmd);
    run_prepared(cmd)
}

/// Shared lifetime and bounded pipes for the fixed commands used by Tasks and worktree management.
pub(crate) fn run_prepared(mut cmd: Command) -> Result<Ran, String> {
    ACTIVE_READS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let _active = ActiveRead;
    crate::session_end::may_start()?;
    let program = cmd.get_program().to_owned();
    let exe = Path::new(&program);
    // A release build has no console of its own, so each `gh`/`glab` read would flash a console window and take the
    // focus from the app: the same reason the bridge hides python.exe (bridge.rs `no_console_window`).
    crate::bridge::no_console_window(&mut cmd);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd.spawn().map_err(|e| format!("could not start {}: {e}", exe.display()))?;
    let tree = crate::sessions::ProcessTree::adopt(&child);
    let so = child.stdout.take();
    let se = child.stderr.take();
    let to = std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(mut so) = so {
            (&mut so).take(MAX_OUT + 1).read_to_end(&mut b).map_err(|e| e.to_string())?;
            if b.len() as u64 > MAX_OUT {
                return Err("command output exceeded the limit".to_string());
            }
        }
        Ok(b)
    });
    let te = std::thread::spawn(move || {
        let mut b = Vec::new();
        if let Some(mut se) = se {
            let _ = (&mut se).take(64 * 1024).read_to_end(&mut b);
        }
        b
    });
    let start = Instant::now();
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    let mut exited = None;
    let code = loop {
        let quitting = crate::session_end::may_start().is_err();
        if quitting || start.elapsed() >= TIMEOUT {
            if let Some(tree) = &tree {
                tree.kill();
            }
            let _ = child.kill();
            let _ = child.wait();
            return if quitting {
                Err(format!("{} was stopped: omher is quitting", exe.file_name().unwrap_or_default().to_string_lossy()))
            } else {
                Err(format!("{} did not answer within {} seconds", exe.file_name().unwrap_or_default().to_string_lossy(), TIMEOUT.as_secs()))
            };
        }
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if !to.is_finished() || !te.is_finished() {
            match crate::sessions::exit_observed(child.id(), false) {
                Some(true) if exited.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(200) => {
                    // A descendant kept an inherited pipe. Only signal while the leader's PID is reserved.
                    if let Some(tree) = &tree {
                        tree.kill();
                    }
                }
                Some(_) => {
                    std::thread::sleep(Duration::from_millis(20));
                    continue;
                }
                None => {}
            }
        }
        match child.try_wait() {
            Ok(Some(st)) => break st.code(),
            Ok(None) => std::thread::sleep(Duration::from_millis(40)),
            Err(e) => return Err(e.to_string()),
        }
    };
    #[cfg(windows)]
    if let Some(tree) = &tree {
        tree.kill();
    }
    let drain = Instant::now() + Duration::from_millis(500);
    while !to.is_finished() || !te.is_finished() {
        if Instant::now() >= drain || crate::session_end::may_start().is_err() {
            return Err("could not finish reading the command output".into());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    let out = String::from_utf8_lossy(&to.join().map_err(|_| "command output unavailable")??).into_owned();
    let err = String::from_utf8_lossy(&te.join().unwrap_or_default()).into_owned();
    Ok(Ran { code, out, err })
}

/// The last non-empty line of an error answer, short, with anything token-like masked.
pub fn error_line(err: &str) -> String {
    let clean = clean(err);
    let line = clean.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("");
    one_line(line.to_string(), 200)
}

/// Keep only positions. The CLI's active login can change between any two calls.
#[derive(Default)]
struct Pages {
    after: Vec<After>,
    reading: std::sync::Arc<()>,
}

#[derive(Default)]
pub struct Tasks {
    status: Mutex<HashMap<&'static str, (Instant, Status)>>,
    starts: Mutex<HashMap<String, Pages>>,
}

impl Tasks {
    /// Whether the source's CLI is here and signed in (kept 60 seconds; `fresh` asks again).
    pub fn status(&self, source: Source, fresh: bool) -> Status {
        let p = source.program();
        if !fresh {
            if let Some((at, st)) = self.status.lock().ok().and_then(|c| c.get(p).cloned()) {
                if at.elapsed() < KEEP {
                    return st;
                }
            }
        }
        let st = match find(p) {
            None => Status { installed: false, signed_in: false },
            Some(exe) => Status { installed: true, signed_in: matches!(run(&exe, &auth_argv(source), false), Ok(Ran { code: Some(0), .. })) },
        };
        if let Ok(mut c) = self.status.lock() {
            c.insert(p, (Instant::now(), st.clone()));
        }
        st
    }

    fn answer(&self, source: Source, argv: Vec<String>) -> Result<String, String> {
        let exe = find(source.program()).ok_or_else(|| format!("{} is not installed", source.program()))?;
        let ran = run(&exe, &argv, true)?;
        if ran.code != Some(0) {
            let line = error_line(&ran.err);
            return Err(if line.is_empty() { format!("{} failed", source.program()) } else { line });
        }
        Ok(ran.out)
    }

    pub fn list(&self, source: Source, kind: Kind, repo: &str, filter: Filter, page: u32, owner: &str) -> Result<Page, String> {
        self.list_with(source, kind, repo, filter, page, owner, |argv| self.answer(source, argv))
    }

    /// `list`, with `ask` running the argv (tests answer from a recorded list; a chosen GitHub account's calls go
    /// through gh_me.rs). `who`: the account the pages are read as ("": the CLI's own), so each keeps its own starts.
    pub fn list_with(&self, source: Source, kind: Kind, repo: &str, filter: Filter, page: u32, who: &str, ask: impl FnOnce(Vec<String>) -> Result<String, String>) -> Result<Page, String> {
        if source == Source::Gitlab {
            let Some(argv) = list_argv(source, kind, repo, filter, page, None)? else { return Ok(Page::default()) };
            return parse_list(source, kind, page, None, &ask(argv)?).map(|(out, _)| out);
        }
        check_repo(source, repo)?;
        let key = format!("{who}\0{kind:?}\0{repo}\0{filter:?}");
        let reading = std::sync::Arc::new(());
        let index = page as usize;
        let (after, argv) = {
            let mut lists = self.starts.lock().unwrap_or_else(|e| e.into_inner());
            let after = index.checked_sub(1).and_then(|i| lists.get(&key)?.after.get(i).cloned());
            let Some(argv) = list_argv(source, kind, repo, filter, page, after.as_ref())? else { return Ok(Page::default()) };
            if lists.len() >= 64 && !lists.contains_key(&key) {
                lists.clear();
            }
            let pages = lists.entry(key.clone()).or_default();
            pages.after.truncate(index);
            pages.reading = reading.clone();
            (after, argv)
        };
        let (out, next) = parse_list(source, kind, page, after.as_ref(), &ask(argv)?)?;
        let mut lists = self.starts.lock().unwrap_or_else(|e| e.into_inner());
        let pages = lists.get_mut(&key).filter(|p| std::sync::Arc::ptr_eq(&p.reading, &reading))
            .ok_or("the task list changed while reading a page")?;
        if let Some(next) = next {
            pages.after.push(next);
        }
        Ok(out)
    }

    pub fn view(&self, source: Source, kind: Kind, repo: &str, number: u64) -> Result<Detail, String> {
        self.view_with(source, kind, repo, number, |argv| self.answer(source, argv))
    }

    /// `view`, with `ask` running the argv (a chosen GitHub account's call goes through gh_me.rs).
    pub fn view_with(&self, source: Source, kind: Kind, repo: &str, number: u64, ask: impl FnOnce(Vec<String>) -> Result<String, String>) -> Result<Detail, String> {
        let argv = view_argv(source, kind, repo, number)?;
        parse_view(source, kind, &ask(argv)?)
    }
}

#[cfg(test)]
mod tests {
    // Private checkout only: these tests require withheld recorded forge responses.
    // - parses_gitlab_shapes
    // - parses_recorded_gh_issue_list
    // - parses_recorded_gh_pr_list_with_checks
    // - parses_recorded_gh_views
    use super::*;

    #[test]
    fn repository_names_are_checked() {
        let table: &[(Source, &str, bool)] = &[
            (Source::Github, "rlaope/oh-my-hermes", true),
            (Source::Github, "a.b_c-d/E.F_g-1", true),
            (Source::Github, "owner", false),
            (Source::Github, "a/b/c", false),
            (Source::Github, "-R/x", false),
            (Source::Github, "o/--json", false),
            (Source::Github, "../etc", false),
            (Source::Github, "o/.git", false),
            (Source::Github, "o/r x", false),
            (Source::Github, "o/r;rm", false),
            (Source::Github, "o/r\n", false),
            (Source::Github, "", false),
            (Source::Github, "o/", false),
            (Source::Gitlab, "group/sub/project", true),
            (Source::Gitlab, "a/b/c/d/e/f", true),
            (Source::Gitlab, "a/b/c/d/e/f/g", false),
            (Source::Gitlab, "group/-x", false),
            (Source::Gitlab, "https://gitlab.com/a/b", false),
        ];
        for (src, repo, ok) in table {
            assert_eq!(check_repo(*src, repo).is_ok(), *ok, "{src:?} {repo:?}");
        }
    }

    #[test]
    fn list_argv_table() {
        let r = "rlaope/oh-my-hermes";
        let j = |a: Vec<String>| a.join(" ");
        let table: &[(Source, Kind, Filter, u32, Option<&str>)] = &[
            (Source::Github, Kind::Issues, Filter::Open, 0, Some("issue list --repo rlaope/oh-my-hermes --state open --json number,title,state,url,labels,author,createdAt,updatedAt --limit 26 --search sort:created-desc")),
            (Source::Github, Kind::Issues, Filter::Assigned, 1, Some("issue list --repo rlaope/oh-my-hermes --state open --json number,title,state,url,labels,author,createdAt,updatedAt --limit 28 --assignee @me --search sort:created-desc created:<=2026-11-15T18:19:59Z")),
            (Source::Github, Kind::Issues, Filter::Created, 0, Some("issue list --repo rlaope/oh-my-hermes --state open --json number,title,state,url,labels,author,createdAt,updatedAt --limit 26 --author @me --search sort:created-desc")),
            (Source::Github, Kind::Issues, Filter::Mentioned, 0, Some("issue list --repo rlaope/oh-my-hermes --state open --json number,title,state,url,labels,author,createdAt,updatedAt --limit 26 --mention @me --search sort:created-desc")),
            (Source::Github, Kind::Changes, Filter::Mentioned, 7, Some("pr list --repo rlaope/oh-my-hermes --state open --json number,title,state,url,labels,author,createdAt,updatedAt,isDraft,statusCheckRollup --limit 28 --search mentions:@me sort:created-desc created:<=2026-11-15T18:19:59Z")),
            (Source::Github, Kind::Changes, Filter::Assigned, 0, Some("pr list --repo rlaope/oh-my-hermes --state open --json number,title,state,url,labels,author,createdAt,updatedAt,isDraft,statusCheckRollup --limit 26 --assignee @me --search sort:created-desc")),
            (Source::Gitlab, Kind::Issues, Filter::Open, 2, Some("issue list --repo rlaope/oh-my-hermes --output json --per-page 25 --page 3")),
            (Source::Gitlab, Kind::Changes, Filter::Created, 0, Some("mr list --repo rlaope/oh-my-hermes --output json --per-page 25 --page 1 --author=@me")),
            (Source::Gitlab, Kind::Changes, Filter::Assigned, 0, Some("mr list --repo rlaope/oh-my-hermes --output json --per-page 25 --page 1 --assignee=@me")),
            (Source::Gitlab, Kind::Issues, Filter::Mentioned, 0, None),
        ];
        let after = After { created: 1_794_766_799, seen: vec![9, 8] };
        for (src, kind, f, page, want) in table {
            let at = (*page > 0 && *src == Source::Github).then_some(&after);
            let got = list_argv(*src, *kind, r, *f, *page, at).unwrap().map(j);
            assert_eq!(got.as_deref(), *want, "{src:?} {kind:?} {f:?} {page}");
        }
        assert!(list_argv(Source::Github, Kind::Issues, r, Filter::Open, MAX_PAGE + 1, Some(&after)).is_err());
        assert!(list_argv(Source::Gitlab, Kind::Issues, r, Filter::Open, MAX_PAGE + 1, None).is_err());
        assert!(list_argv(Source::Github, Kind::Issues, "x/--web", Filter::Open, 0, None).is_err());
        // a GitHub page after the first starts where the page before ended, never from the top
        assert!(list_argv(Source::Github, Kind::Issues, r, Filter::Open, 3, None).is_err());
        let crowded = After { created: 0, seen: (0..=MAX_SEEN as u64).collect() };
        assert!(list_argv(Source::Github, Kind::Issues, r, Filter::Open, 3, Some(&crowded)).is_err());
        assert_eq!(iso(1_794_766_799), "2026-11-15T18:19:59Z");
        assert_eq!(iso(0), "1970-01-01T00:00:00Z");
        assert_eq!(iso(951_782_400), "2000-02-29T00:00:00Z");
    }

    #[test]
    fn view_argv_table() {
        let r = "rlaope/oh-my-hermes";
        assert_eq!(view_argv(Source::Github, Kind::Issues, r, 12).unwrap().join(" "), "issue view 12 --repo rlaope/oh-my-hermes --json number,title,state,url,body,author,createdAt,updatedAt,labels,comments");
        assert_eq!(
            view_argv(Source::Github, Kind::Changes, r, 2907).unwrap().join(" "),
            "pr view 2907 --repo rlaope/oh-my-hermes --json number,title,state,url,body,author,createdAt,updatedAt,labels,comments,isDraft,statusCheckRollup"
        );
        assert_eq!(view_argv(Source::Gitlab, Kind::Issues, "g/s/p", 3).unwrap().join(" "), "issue view 3 --repo g/s/p --output json");
        assert_eq!(view_argv(Source::Gitlab, Kind::Changes, "g/p", 9).unwrap().join(" "), "mr view 9 --repo g/p --output json");
        assert!(view_argv(Source::Github, Kind::Issues, r, 0).is_err());
        assert_eq!(auth_argv(Source::Github), vec!["auth", "status"]);
    }

    #[test]
    fn every_argv_is_a_read() {
        // the second word of every argv this module builds is `list`, `view` or `status`: nothing that writes
        let mut all = vec![auth_argv(Source::Github), auth_argv(Source::Gitlab)];
        for src in [Source::Github, Source::Gitlab] {
            for kind in [Kind::Issues, Kind::Changes] {
                for f in [Filter::Assigned, Filter::Created, Filter::Mentioned, Filter::Open] {
                    all.extend(list_argv(src, kind, "o/r", f, 0, None).unwrap());
                }
                all.push(view_argv(src, kind, "o/r", 1).unwrap());
            }
        }
        for a in all {
            assert!(matches!(a[1].as_str(), "list" | "view" | "status"), "{a:?}");
            for w in ["create", "close", "edit", "comment", "merge", "delete", "reopen", "review", "--web", "-X", "api"] {
                assert!(!a.iter().any(|x| x == w), "{a:?} has {w}");
            }
        }
    }

    #[test]
    fn check_states() {
        let t: &[(&str, &str)] = &[
            (r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}"#, "passed"),
            (r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"FAILURE"}"#, "failed"),
            (r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"CANCELLED"}"#, "failed"),
            (r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SKIPPED"}"#, "skipped"),
            (r#"{"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""}"#, "pending"),
            (r#"{"__typename":"StatusContext","state":"SUCCESS"}"#, "passed"),
            (r#"{"__typename":"StatusContext","state":"ERROR"}"#, "failed"),
            (r#"{"__typename":"StatusContext","state":"PENDING"}"#, "pending"),
        ];
        for (j, want) in t {
            assert_eq!(gh_check_state(&serde_json::from_str(j).unwrap()), *want, "{j}");
        }
        let draft = r#"[{"number":5,"title":"x","state":"OPEN","isDraft":true,"statusCheckRollup":[]}]"#;
        let (p, _) = parse_list(Source::Github, Kind::Changes, 0, None, draft).unwrap();
        assert_eq!(p.items[0].state, "draft");
        assert_eq!(p.items[0].checks, Some(Checks::default()));
    }

    #[test]
    fn bad_answers_are_errors_not_panics() {
        for out in ["", "not json", "{}", "[1,2", "null"] {
            assert!(parse_list(Source::Github, Kind::Issues, 0, None, out).is_err(), "{out:?}");
        }
        assert!(parse_view(Source::Github, Kind::Issues, "[]").is_err());
        // a row with no number is dropped; an http (not https) link is dropped
        let (p, _) = parse_list(Source::Github, Kind::Issues, 0, None, r#"[{"title":"x"},{"number":3,"title":"y","url":"http://evil"}]"#).unwrap();
        assert_eq!(p.items.len(), 1);
        assert_eq!(p.items[0].url, "");
    }

    #[test]
    fn rfc3339_times() {
        assert_eq!(epoch("1970-01-01T00:00:00Z"), 0);
        assert_eq!(epoch("2026-11-15T18:19:59Z"), 1_794_766_799);
        assert_eq!(epoch("2026-11-16T03:19:59+09:00"), 1_794_766_799);
        assert_eq!(epoch("2026-11-15T18:19:59.123Z"), 1_794_766_799);
        assert_eq!(epoch("yesterday"), 0);
    }

    #[test]
    fn remotes() {
        let t: &[(&str, Option<(&str, &str)>)] = &[
            ("https://github.com/rlaope/oh-my-hermes.git", Some(("github", "rlaope/oh-my-hermes"))),
            ("https://github.com/rlaope/oh-my-hermes", Some(("github", "rlaope/oh-my-hermes"))),
            ("git@github.com:rlaope/oh-my-hermes.git", Some(("github", "rlaope/oh-my-hermes"))),
            ("ssh://git@github.com/rlaope/oh-my-hermes.git", Some(("github", "rlaope/oh-my-hermes"))),
            ("https://user@github.com/o/r", Some(("github", "o/r"))),
            ("git@gitlab.com:group/sub/proj.git", Some(("gitlab", "group/sub/proj"))),
            ("https://gitlab.example.org/g/p.git", Some(("gitlab", "g/p"))),
            ("https://bitbucket.org/o/r.git", None),
            ("/srv/git/r.git", None),
            ("https://github.com/o/r/extra", None),
        ];
        for (u, want) in t {
            let got = parse_remote(u).map(|(_, r)| (r.source, r.repo));
            assert_eq!(got, want.map(|(a, b)| (a.to_string(), b.to_string())), "{u}");
        }
        let cfg = "[core]\n\tbare = false\n[remote \"upstream\"]\n\turl = git@github.com:a/b.git\n[remote \"origin\"]\n\turl = https://github.com/c/d.git\n";
        assert_eq!(config_remote_url(cfg).as_deref(), Some("https://github.com/c/d.git"));
        assert_eq!(config_remote_url("[remote \"up\"]\nurl = x\n").as_deref(), Some("x"));
        assert_eq!(config_remote_url("[core]\n"), None);
    }

    #[test]
    fn folder_remote_reads_the_config_of_a_repo_and_its_worktree() {
        let d = std::env::temp_dir().join(format!("omher-tasks-remote-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(d.join("main/.git/worktrees/wt")).unwrap();
        std::fs::create_dir_all(d.join("main/src")).unwrap();
        std::fs::create_dir_all(d.join("wt")).unwrap();
        let d = d.canonicalize().unwrap();
        std::fs::write(d.join("main/.git/config"), "[remote \"origin\"]\n\turl = git@github.com:rlaope/oh-my-hermes.git\n").unwrap();
        std::fs::write(d.join("main/.git/worktrees/wt/commondir"), "../..\n").unwrap();
        std::fs::write(d.join("wt/.git"), format!("gitdir: {}\n", d.join("main/.git/worktrees/wt").display())).unwrap();
        let want = Some(Remote { source: "github".into(), repo: "rlaope/oh-my-hermes".into() });
        assert_eq!(folder_remote(&d.join("main/src")), want);
        assert_eq!(folder_remote(&d.join("wt")), want);
        assert_eq!(folder_remote(Path::new("relative")), None);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn task_labels_are_filtered_in_both_gitlab_encodings() {
        let label = format!("token={}", "t".repeat(36));
        let item = gl_item(&serde_json::json!({"labels":[label, {"name":label}]}), false);
        assert_eq!(item.labels.len(), 2);
        assert_eq!(item.labels[0].name, item.labels[1].name);
        assert_ne!(item.labels[0].name, label);
    }

    #[cfg(unix)]
    #[test]
    fn task_output_readers_finish_when_a_descendant_holds_the_pipe() {
        let now = Instant::now();
        let r = run_full(Path::new("/bin/sh"), &["-c".into(), "printf answer; sleep 6 &".into()], true, &[], &[], &[]);
        assert!(now.elapsed() < Duration::from_secs(3));
        if let Ok(result) = r {
            assert_eq!(result.out, "answer");
        }
    }

    #[test]
    fn refreshing_the_first_page_retires_deeper_pages_even_on_a_late_answer() {
        let t = Tasks::default();
        let rows: Vec<_> = (1..=90).rev().map(|n| serde_json::json!({"number": n, "createdAt": iso(1_794_766_799 + n)})).collect();
        let list = |page, who: &str, data: &[Value]| {
            t.list_with(Source::Github, Kind::Issues, "o/r", Filter::Open, page, who, |a| Ok(fake_gh(data, &a)))
        };
        assert!(list(0, "a", &rows).unwrap().more);
        assert!(list(0, "b", &rows).unwrap().more);
        let late = t.list_with(Source::Github, Kind::Issues, "o/r", Filter::Open, 1, "a", |a| {
            assert!(!list(0, "a", &[]).unwrap().more);
            Ok(fake_gh(&rows, &a))
        });
        assert!(late.is_err());
        assert!(list(1, "a", &rows).is_err());
        assert!(list(2, "a", &rows).is_err());
        assert!(list(1, "b", &rows).unwrap().more);
    }

    #[test]
    fn malformed_times_do_not_unwind_or_roll_over_to_another_day() {
        for suffix in ["+월:01", "+24:00", "+00:60", "Z?", ".Z", "..99Z"] {
            assert_eq!(epoch(&format!("2026-03-01T10:16:23{suffix}")), 0);
        }
        for time in ["2026-02-29T04:05:06Z", "2024-02-30T00:00:00Z", "2023-00-01T00:00:00Z", "2023-01-01T24:00:00Z"] {
            assert_eq!(epoch(time), 0);
        }
        assert_eq!(epoch("2024-02-29T00:00:00-11:00"), epoch("2024-02-29T11:00:00Z"));
    }

    #[test]
    fn split_errors_and_control_characters_do_not_escape_in_labels() {
        assert_eq!(error_line(&format!("warning\nfailed ghp_{}\n{}", "x".repeat(18), "y".repeat(18))), "failed ••••");
        assert_eq!(gl_item(&serde_json::json!({"labels":["a\u{001b}b"]}), false).labels[0].name, "ab");
    }

    #[test]
    fn remote_autofill_does_not_replace_an_explicit_gitlab_host() {
        let d = std::env::temp_dir().join(format!("tasks-origin-site-{}", std::process::id()));
        std::fs::create_dir_all(d.join(".git")).unwrap();
        for url in ["https://gitlab.example.org/o/r", "https://example.org/o/@github.com/g/p", "git@not.gitlab.example:o/r"] {
            std::fs::write(d.join(".git/config"), format!("[remote \"origin\"]\n\turl = {url}\n")).unwrap();
            assert_eq!(folder_remote(&d), None);
        }
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn switching_the_default_cli_account_does_not_replay_a_previous_response() {
        use std::os::unix::fs::PermissionsExt;
        const CHILD: &str = "OMHER_TASKS_TEST_ACCOUNT_DIR";
        if let Some(home) = std::env::var_os(CHILD) {
            let path = PathBuf::from(home);
            assert_eq!(find("gh"), Some(path.join("gh")));
            let t = Tasks::default();
            for number in [1, 2] {
                std::fs::write(path.join("rows"), format!(r#"[{{"number":{number},"title":"record"}}]"#)).unwrap();
                let page = t.list(Source::Github, Kind::Issues, "o/r", Filter::Open, 0, "active").unwrap();
                assert_eq!(page.items[0].number, number);
            }
            return;
        }
        let d = std::env::temp_dir().join(format!("tasks-logins-{}", std::process::id()));
        std::fs::create_dir(&d).unwrap();
        let exe = d.join("gh");
        std::fs::write(&exe, "#!/bin/sh\n/bin/cat \"$OMHER_TASKS_TEST_ACCOUNT_DIR/rows\"\n").unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o700)).unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .env(CHILD, &d).env("PATH", &d).env("HOME", &d)
            .arg("--exact").arg("tasks::tests::switching_the_default_cli_account_does_not_replay_a_previous_response")
            .status().unwrap();
        std::fs::remove_dir_all(&d).unwrap();
        assert!(status.success());
    }

    #[test]
    fn error_lines_hide_tokens() {
        let old = format!("warn\nHTTP 401: Bad credentials gho_{}\n", "a".repeat(36));
        assert_eq!(error_line(&old), "HTTP 401: Bad credentials ••••");
        let fake = format!("ghp_{}", "X".repeat(36));
        assert_eq!(error_line(&format!("failure credential={fake}")), "failure credential=••••");
        assert_eq!(error_line(&format!("bad token ({fake}), retry")), "bad token (••••), retry");
        assert_eq!(error_line(""), "");
    }

    /// A gh stand-in over `rows` (newest first): honours `--limit` and `created:<=` in `--search`, as gh does.
    fn fake_gh(rows: &[Value], argv: &[String]) -> String {
        let at = |k: &str| argv.iter().position(|a| a == k).map(|i| argv[i + 1].clone());
        let limit: usize = at("--limit").unwrap().parse().unwrap();
        let search = at("--search").unwrap();
        assert!(search.contains("sort:created-desc"), "{search}");
        let bound = search.split(' ').find_map(|w| w.strip_prefix("created:<=")).map(epoch);
        let out: Vec<&Value> = rows.iter().filter(|r| bound.is_none_or(|b| epoch(r["createdAt"].as_str().unwrap()) <= b)).take(limit).collect();
        serde_json::to_string(&out).unwrap()
    }

    #[test]
    fn every_page_of_a_long_list_is_reachable_with_bounded_calls() {
        // several items opened in the same second, so ties cross page edges
        for (n, per_second) in [(500u64, 3i64), (1001, 4), (201, 1), (25, 1), (26, 7), (0, 1)] {
            let base = 1_794_766_799i64;
            let rows: Vec<Value> = (1..=n).rev().map(|k| serde_json::json!({"number": k, "title": format!("issue {k}"), "createdAt": iso(base - (n - k) as i64 / per_second)})).collect();
            let t = Tasks::default();
            let mut seen = Vec::new();
            let mut biggest = 0;
            for page in 0..=MAX_PAGE {
                let p = t
                    .list_with(Source::Github, Kind::Issues, "o/r", Filter::Open, page, "", |argv| {
                        biggest = biggest.max(argv[argv.iter().position(|a| a == "--limit").unwrap() + 1].parse::<usize>().unwrap());
                        Ok(fake_gh(&rows, &argv))
                    })
                    .unwrap();
                seen.extend(p.items.iter().map(|i| i.number));
                if !p.more {
                    break;
                }
                assert_eq!(p.items.len(), PAGE, "a page before the last is full");
            }
            let want: Vec<u64> = (1..=n).rev().collect();
            assert_eq!(seen, want, "{n} items: every one, once, newest first");
            assert!(biggest <= PAGE + 1 + per_second as usize, "{n}: one call asked for {biggest} rows");
        }
    }

    #[test]
    fn item_text_is_masked_by_the_one_masker() {
        let fake = format!("ghp_{}", "X".repeat(36));
        let view = serde_json::json!({"number": 1, "title": format!("leak {fake}"), "body": format!("example credential {fake}\n```sh\nexport GH_TOKEN={fake}\n```\n[link](https://example.com/?token=abc123)"), "comments": [{"author": {"login": "p"}, "body": format!("password=hunter2 and glpat-{}", "Y".repeat(20))}], "labels": [{"name": format!("sk-{}", "Z".repeat(20)), "color": "fff"}]}).to_string();
        let d = parse_view(Source::Github, Kind::Issues, &view).unwrap();
        let all = serde_json::to_string(&d).unwrap();
        for bad in [fake.as_str(), "hunter2", "abc123", "glpat-", "sk-Z"] {
            assert!(!all.contains(bad), "{bad} in {all}");
        }
        assert_eq!(d.item.title, "leak ••••");
        assert_eq!(d.body, "example credential ••••\n```sh\nexport GH_TOKEN=••••\n```\n[link](https://example.com/?token=••••)");
        assert_eq!(d.comments[0].body, "password=•••• and ••••");
        let (p, _) = parse_list(Source::Github, Kind::Issues, 0, None, &format!("[{view}]")).unwrap();
        assert_eq!(p.items[0].title, "leak ••••");
        // the same patterns as the page's and the bridge's (src/lib/secrets.json); ordinary words stay
        for plain in ["task-management works", "a risk-assessment", "the token is in the vault", "password: see wiki"] {
            assert_eq!(mask_secrets(plain), plain);
        }
    }

    #[test]
    fn the_shared_masker_table() {
        // src/lib/secrets.cases.json: the same table the page (secrets.test.ts) and the bridge (OneMasker) run
        let v: Value = serde_json::from_str(include_str!("../../src/lib/secrets.cases.json")).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert!(cases.len() > 10);
        for c in cases {
            assert_eq!(mask_secrets(c[0].as_str().unwrap()), c[1].as_str().unwrap(), "{c}");
        }
        // the verifier's V4 (PR #2908): a token broken by a line break, through parse_view
        let raw = serde_json::json!({"number": 1, "title": "safe", "body": format!("before ghp_XXXX\n{} after", "X".repeat(32))}).to_string();
        assert_eq!(parse_view(Source::Github, Kind::Issues, &raw).unwrap().body, "before •••• after");
    }

    /// The real smoke on this computer: `cargo test tasks::tests::real_gh -- --ignored --nocapture`. Lists the open
    /// issues and pull requests of rlaope/oh-my-hermes through the same code the app runs.
    #[test]
    #[ignore]
    fn real_gh() {
        let t = Tasks::default();
        let st = t.status(Source::Github, true);
        println!("gh status: {st:?}");
        assert!(st.installed && st.signed_in);
        let issues = t.list(Source::Github, Kind::Issues, "rlaope/oh-my-hermes", Filter::Open, 0, "test").unwrap();
        println!("open issues (page 1): {} more={}", issues.items.len(), issues.more);
        for i in issues.items.iter().take(5) {
            println!("  #{} {} [{}] labels={}", i.number, i.title, i.state, i.labels.len());
        }
        let prs = t.list(Source::Github, Kind::Changes, "rlaope/oh-my-hermes", Filter::Open, 0, "test").unwrap();
        println!("open PRs (page 1): {} more={}", prs.items.len(), prs.more);
        for p in prs.items.iter().take(5) {
            println!("  #{} {} [{}] checks={:?}", p.number, p.title, p.state, p.checks);
        }
        let again = Instant::now();
        let _ = t.list(Source::Github, Kind::Issues, "rlaope/oh-my-hermes", Filter::Open, 0, "test").unwrap();
        println!("second fresh list in {:?}", again.elapsed());
        if let Some(first) = prs.items.first().or(issues.items.first()) {
            let kind = if prs.items.first().is_some() { Kind::Changes } else { Kind::Issues };
            let d = t.view(Source::Github, kind, "rlaope/oh-my-hermes", first.number).unwrap();
            println!("view #{}: body {} chars, {} comments, {} checks", d.item.number, d.body.len(), d.comments.len(), d.checks.len());
        }
    }
}

//! Chat sessions: an allow-listed agent started in its structured mode ([`crate::sessions::chat_args`]) on
//! pipes, with one adapter per agent that turns the agent's own protocol into the events omher's bot chat
//! already draws (turn start/end, one progress line from tool start/end, text deltas, final messages,
//! approval and question cards) and turns the person's chat input (text, Stop, approval answers, model) into
//! the agent's own messages.
//!
//! - Claude Code: `claude -p` stream-json both ways; tool approvals arrive as `can_use_tool` control requests
//!   (`--permission-prompt-tool stdio`), Stop is an `interrupt` control request.
//! - Codex: `codex app-server`, JSON-RPC over stdio (`thread/start`, `turn/start`, `item/*`,
//!   `item/commandExecution/requestApproval`, `turn/interrupt`).
//! - pi and oh-my-pi: `--mode rpc`, JSONL commands, responses and events (`prompt`, `abort`,
//!   `extension_ui_request` dialogs).
//! - DSH (DeepSeek Harness): one `dsh --profile headless --json` run per message, continued by `--session-id`
//!   ([`crate::dsh_chat`]).
//!
//! The UI sends only an agent id, a folder and chat input; the program and its arguments come from the
//! allow-list. Closing the session (or quitting the app) stops the program.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::acp_chat::{acp_agent, is_acp_session_id, no_rules, Acp, RuleProbe};
use crate::dsh_chat::DshChat;
use crate::session_files;
use crate::sessions::{agent, chat_args, cmd_path_arg, coalesce, is_uuid, kill_watched, launch_for, layout, resume_args, signal_group, unrecognized_program, watched_exit, while_unreaped, Mode, ProcessTree, COALESCE_BYTES, COALESCE_WINDOW, INPUT_QUEUE};

/// What the person did in the chat. Mirrors `ChatInput` in src/sessions/host.ts. A message's `images` are the
/// saved copies (`session_files`) of the pictures the person attached, for the agent's own image input; any other
/// file is already named in `text` by its saved copy's path. `id` is omher's own id for the message's bubble: a
/// message sent while a turn runs comes back as `message.queued`, then `message.taken` when the agent takes it (or
/// `message.dropped` when Stop threw it away).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Input {
    Send { text: String, #[serde(default)] images: Vec<Picture>, #[serde(default)] id: String },
    Interrupt,
    Approve { request_id: String, choice: String },
    /// A string, or per-question answers (`{qid: text|null}`) for several questions at once.
    Clarify { request_id: String, answer: Value },
    Model { model: String },
    /// The session's permission mode, one of [`modes_for`] (never one that skips approvals or lifts the sandbox).
    Mode { mode: String },
    /// Reasoning effort, one of the levels the agent itself reported (`session.efforts`).
    Effort { effort: String },
    /// Take back the person's last message and what came after it, through the agent's own rewind (Claude Code
    /// `rewind_conversation`, Codex `thread/revert`); the UI then offers its text again. Files stay as they are.
    Rewind,
    /// Hand a message the person held in omher (its bubble `id`) to the running turn without stopping it, through
    /// the agent's own mid-turn input: Codex `turn/steer`, pi / oh-my-pi / OmO `steer`, Claude Code a stream-json
    /// user message written mid-turn (read into the turn after the running tool). Every other agent refuses it.
    Steer { id: String, text: String },
}

/// The permission modes a person can pick for agent `id`: Claude Code's own `default` (ask), `plan` and
/// `acceptEdits`; Codex's read-only, ask and auto-in-the-workspace presets ([`codex_mode`]). No agent is offered a
/// mode that skips every approval (`bypassPermissions`, `dontAsk`, `auto`) or lifts the sandbox
/// (`danger-full-access`); the rpc agents have no mode here.
pub fn modes_for(id: &str) -> &'static [&'static str] {
    match id {
        "claude" => &["default", "plan", "acceptEdits"],
        "codex" => &["read-only", "ask", "auto"],
        _ => &[],
    }
}

/// A Codex mode as its per-turn approval policy and sandbox (`turn/start` `approvalPolicy`, `sandboxPolicy.type`).
fn codex_mode(mode: &str) -> Option<(&'static str, &'static str)> {
    match mode {
        "read-only" => Some(("on-request", "readOnly")),
        "ask" => Some(("untrusted", "workspaceWrite")),
        "auto" => Some(("on-request", "workspaceWrite")),
        _ => None,
    }
}

/// The mode a Codex thread reports (approval policy and sandbox type), when it is one of ours.
fn codex_mode_of(policy: &str, sandbox: &str) -> Option<&'static str> {
    ["read-only", "ask", "auto"].into_iter().find(|m| codex_mode(m) == Some((policy, sandbox)))
}

/// One entry of `session.commands`: a command or skill the agent itself reported, typed after `prefix`.
fn command_entry(name: &str, description: &str, hint: &str, kind: &str, prefix: &str) -> Value {
    json!({"name": name, "description": clip(description, 160), "hint": hint, "kind": kind, "prefix": prefix})
}

/// Messages sent while a turn ran, in order, until the agent takes them. Shared by the adapters.
#[derive(Default)]
struct Waiting {
    /// every message sent and not yet seen taken, oldest first: (id, sent while a turn ran)
    sent: std::collections::VecDeque<(String, bool)>,
}

impl Waiting {
    /// A message went out; `busy` = a turn was running. A queued one is said at once.
    fn push(&mut self, st: &mut Step, id: String, busy: bool) {
        if busy && !id.is_empty() {
            st.emit(ev("message.queued", json!({"id": id})));
        }
        self.sent.push_back((id, busy));
    }
    /// A message steered into the running turn: no `message.queued` (omher held it until now), `message.taken` once
    /// the agent records it.
    fn steer(&mut self, id: String) {
        self.sent.push_back((id, true));
    }
    /// A steer the agent refused: it never reached the turn.
    fn refused(&mut self, st: &mut Step, id: &str) {
        if let Some(at) = self.sent.iter().position(|(i, _)| i == id) {
            self.sent.remove(at);
            st.emit(ev("message.dropped", json!({"id": id})));
        }
    }
    /// The agent took its oldest message.
    fn take(&mut self, st: &mut Step) {
        if let Some((id, true)) = self.sent.pop_front() {
            if !id.is_empty() {
                st.emit(ev("message.taken", json!({"id": id})));
            }
        }
    }
    /// A client id proves receipt of just that message. Other requests can still fail out of order.
    fn take_id(&mut self, st: &mut Step, id: &str) {
        if let Some(at) = self.sent.iter().position(|(i, _)| i == id) {
            if let Some((id, true)) = self.sent.remove(at) {
                st.emit(ev("message.taken", json!({"id": id})));
            }
        }
    }
    /// The turn is over and took everything sent during it.
    fn all_taken(&mut self, st: &mut Step) {
        while !self.sent.is_empty() {
            self.take(st);
        }
    }
    /// What still waits was thrown away (Stop cleared the agent's queue).
    fn all_dropped(&mut self, st: &mut Step) {
        for (id, busy) in std::mem::take(&mut self.sent) {
            if busy && !id.is_empty() {
                st.emit(ev("message.dropped", json!({"id": id})));
            }
        }
    }
    /// Only the queued ones still wait (the agent runs them next).
    fn keep_queued(&mut self) {
        self.sent.retain(|(_, busy)| *busy);
    }
}

impl Input {
    /// Check that every attached picture is a file omher saved for a session (`session_files::read`) that an
    /// agent's image input takes, and read it. Nothing outside omher's own folder is read.
    pub fn resolve(&mut self, home: &Path) -> Result<(), String> {
        let Input::Send { images, .. } = self else { return Ok(()) };
        for p in images.iter_mut() {
            let mime = session_files::image_mime(&p.path).ok_or_else(|| format!("not a picture: {}", p.path))?;
            session_files::check_read_mode(&p.path)?;
            let (real, bytes) = session_files::read(home, &p.path, session_files::INLINE_MAX)?;
            p.path = real.to_string_lossy().into_owned();
            p.mime = mime.into();
            p.data = session_files::base64(&bytes);
        }
        Ok(())
    }
}

/// A picture the person attached: its saved copy's path (from the UI) and, once [`Input::resolve`] read it, its type
/// and bytes (base64) for an agent that takes pictures inline.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(from = "String")]
pub struct Picture {
    pub path: String,
    pub mime: String,
    pub data: String,
}

impl From<String> for Picture {
    fn from(path: String) -> Picture {
        Picture { path, ..Picture::default() }
    }
}

/// Events for the UI: the bot chat's own event names (`turn.start`, `tool.start`, `delta`, `message`,
/// `approval.request`, `turn.end`, …) plus `session.info` (agent session id, model) and `session.models`.
pub type Event = Value;

pub(crate) fn ev(name: &str, fields: Value) -> Event {
    let mut m = Map::new();
    m.insert("event".into(), Value::String(name.into()));
    if let Value::Object(f) = fields {
        m.extend(f);
    }
    Value::Object(m)
}

/// Lines to write to the agent and events to show, from one step of an adapter.
#[derive(Debug, Default, PartialEq)]
pub struct Step {
    pub write: Vec<String>,
    pub events: Vec<Event>,
}

impl Step {
    fn out(&mut self, v: Value) {
        self.write.push(v.to_string());
    }
    fn emit(&mut self, e: Event) {
        self.events.push(e);
    }
}

/// One agent's protocol. Pure: lines in, lines and events out, so each adapter is tested with recorded
/// streams and no process.
pub trait Adapter: Send {
    /// What to write right after the program starts.
    fn start(&mut self) -> Step;
    /// One line the program printed on stdout.
    fn on_line(&mut self, line: &str) -> Step;
    /// One thing the person did. `Err` = refused (unknown request, nothing running …).
    fn on_input(&mut self, input: Input) -> Result<Step, String>;
    /// Whether a turn is running (so an exit mid-turn ends it as an error).
    fn in_turn(&self) -> bool;
    /// Some helpers can still have a live request after the parent turn ends.
    fn pending(&self, _request: &str) -> bool {
        false
    }
    /// A valid protocol line may still be part of the handshake. Keep the start deadline until open.
    fn opening(&self) -> bool {
        false
    }
    /// The line to show for an exit reason, from the useful lines of the program's stderr ([`exit_why`]): a missing
    /// login in plain words, else the last line.
    fn explain(&self, err: &str) -> String {
        last_line(err).to_string()
    }
    /// The agent's name in a sentence ("Claude Code did not answer …").
    fn name(&self) -> &str {
        "The agent"
    }
    /// The program found is maybe not the agent at all (`Unrecognized`): its own reason wins over "old version".
    fn unrecognized(&self) -> bool {
        false
    }
}

/// The adapter for an allow-listed chat agent, or `None` for agents that have no chat mode here. `resume` is a
/// Codex thread to continue (Codex resumes over its protocol; the others take an argument, [`resume_args`]).
pub fn adapter_for(id: &str, cwd: &str, resume: Option<&str>) -> Option<Box<dyn Adapter>> {
    let label = agent(id).map(|a| a.label).unwrap_or(id);
    match id {
        "claude" => Some(Box::new(Claude::new(cwd))),
        "codex" => Some(Box::new(Codex::new(cwd, resume))),
        // OmO speaks pi's RPC (senpi engine): the same adapter, under its own name
        "pi" | "omp" | "omo" => Some(Box::new(Pi::new(cwd, label))),
        _ if acp_agent(id).is_some() => Some(Box::new(Acp::new(acp_agent(id)?, cwd, resume))),
        _ => None,
    }
}

/// An agent program found in none of its install layouts (`sessions::LAYOUTS`), so maybe another program with the
/// same name: when it ends before printing one JSON line, its exit reason says so and names the install line,
/// instead of that other program's own stderr. Everything else is the agent's adapter unchanged.
struct Unrecognized {
    inner: Box<dyn Adapter>,
    /// `` `<path>` does not look like <agent> … ``
    note: String,
    spoke: bool,
}

impl Unrecognized {
    fn wrap(inner: Box<dyn Adapter>, id: &str, path: &Path) -> Box<dyn Adapter> {
        let (Some(a), Some(l)) = (agent(id), layout(id)) else { return inner };
        let note = format!("{} does not look like {} (it is not where {} installs, and it ended without answering in its chat mode). Install {}: {}", path.display(), a.label, a.label, a.label, l.install);
        Box::new(Unrecognized { inner, note, spoke: false })
    }
}

impl Adapter for Unrecognized {
    fn start(&mut self) -> Step {
        self.inner.start()
    }
    fn on_line(&mut self, line: &str) -> Step {
        self.spoke |= serde_json::from_str::<Value>(line.trim_start_matches('\u{feff}')).is_ok();
        self.inner.on_line(line)
    }
    fn on_input(&mut self, input: Input) -> Result<Step, String> {
        self.inner.on_input(input)
    }
    fn in_turn(&self) -> bool {
        self.inner.in_turn()
    }
    fn opening(&self) -> bool {
        self.inner.opening()
    }
    fn pending(&self, request: &str) -> bool {
        self.inner.pending(request)
    }
    fn name(&self) -> &str {
        self.inner.name()
    }
    fn unrecognized(&self) -> bool {
        !self.spoke
    }
    fn explain(&self, err: &str) -> String {
        let inner = self.inner.explain(err);
        // a program that spoke the protocol, or said it is not signed in, is the agent after all
        if self.spoke || inner.contains("not signed in") {
            inner
        } else {
            self.note.clone()
        }
    }
}

/// A Claude Code chat's adapter that also keeps omher's usage record for the account the session runs under: each
/// stream-json `rate_limit_event` replaces `~/.omher/usage/claude/<account>.json` (`claude_usage.rs`). The adapter
/// sees every line unchanged.
struct UsageTap {
    inner: Box<dyn Adapter>,
    home: PathBuf,
    account: String,
}

impl UsageTap {
    fn wrap(inner: Box<dyn Adapter>, home: PathBuf, account: String) -> Box<dyn Adapter> {
        Box::new(UsageTap { inner, home, account })
    }
}

impl Adapter for UsageTap {
    fn start(&mut self) -> Step {
        self.inner.start()
    }
    fn on_line(&mut self, line: &str) -> Step {
        crate::claude_usage::record_chat_line(&self.home, &self.account, line);
        self.inner.on_line(line)
    }
    fn on_input(&mut self, input: Input) -> Result<Step, String> {
        self.inner.on_input(input)
    }
    fn in_turn(&self) -> bool {
        self.inner.in_turn()
    }
    fn opening(&self) -> bool {
        self.inner.opening()
    }
    fn pending(&self, request: &str) -> bool {
        self.inner.pending(request)
    }
    fn name(&self) -> &str {
        self.inner.name()
    }
    fn unrecognized(&self) -> bool {
        self.inner.unrecognized()
    }
    fn explain(&self, err: &str) -> String {
        self.inner.explain(err)
    }
}

// ---------------------------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------------------------

pub(crate) fn s(v: &Value, k: &str) -> String {
    v.get(k).and_then(Value::as_str).unwrap_or("").to_string()
}

pub(crate) fn clip(t: &str, n: usize) -> String {
    let one = t.split_whitespace().collect::<Vec<_>>().join(" ");
    if one.chars().count() <= n {
        one
    } else {
        format!("{}…", one.chars().take(n - 1).collect::<String>())
    }
}

// ---------------------------------------------------------------------------------------------
// Subagents: one agent-neutral event for every agent
// ---------------------------------------------------------------------------------------------

/// The subagents a session's agent started, as ONE event shape whatever the agent (Claude Code's Agent/Task tool,
/// Codex sub-agent threads, OmO's `task`; later any ACP agent): `{"event": "subagent", id, agent, name, goal,
/// delegation, index, count, state, model?, tool?, step?, summary?, seconds?}`. `id` is stable for the subagent
/// (a later event with the same id updates its row); `delegation` groups the subagents started together (one fan-out);
/// `state` is queued | running | thinking | done | failed | cancelled. omher only shows these: it never assigns,
/// steers or stops a subagent.
#[derive(Default)]
struct Subagents {
    agent: &'static str,
    subs: HashMap<String, Sub>,
    /// the fan-out filling now: its key and how many it has
    fanout: (String, usize),
}

struct Sub {
    name: String,
    goal: String,
    model: String,
    delegation: String,
    index: usize,
    /// its last message so far: its answer when it ends without one of its own
    text: String,
    ended: bool,
}

impl Subagents {
    fn new(agent: &'static str) -> Subagents {
        Subagents { agent, ..Subagents::default() }
    }
    fn has(&self, id: &str) -> bool {
        self.subs.contains_key(id)
    }
    /// Registers `id` in fan-out `delegation` (a new key starts a new fan-out), or returns it as it is.
    fn add(&mut self, id: &str, delegation: &str, name: &str, goal: &str, model: &str) -> &mut Sub {
        if !self.subs.contains_key(id) {
            if self.fanout.0 != delegation {
                self.fanout = (delegation.to_string(), 0);
            }
            let index = self.fanout.1;
            self.fanout.1 += 1;
            self.subs.insert(id.to_string(), Sub { name: clip(name, 80), goal: clip(goal, 160), model: String::new(), delegation: delegation.to_string(), index, text: String::new(), ended: false });
        }
        let s = self.subs.get_mut(id).unwrap();
        if !model.is_empty() {
            s.model = model.to_string();
        }
        if s.goal.is_empty() && !goal.is_empty() {
            s.goal = clip(goal, 160);
        }
        s
    }
    /// The event for `id` in `state`, with `extra` fields (tool, step, summary, seconds). Unknown ids give none.
    fn event(&self, id: &str, state: &str, extra: Value) -> Option<Event> {
        let s = self.subs.get(id)?;
        let count = if self.fanout.0 == s.delegation { self.fanout.1 } else { s.index + 1 };
        let mut f = json!({"id": id, "agent": self.agent, "name": s.name, "goal": s.goal, "delegation": s.delegation, "index": s.index, "count": count, "state": state});
        if !s.model.is_empty() {
            f["model"] = Value::String(s.model.clone());
        }
        if let (Value::Object(m), Value::Object(x)) = (&mut f, extra) {
            m.extend(x.into_iter().filter(|(_, v)| !v.is_null() && v.as_str() != Some("")));
        }
        Some(ev("subagent", f))
    }
    /// The subagents not yet ended, in the order they started.
    fn open(&self) -> Vec<String> {
        let mut v: Vec<(&String, &Sub)> = self.subs.iter().filter(|(_, s)| !s.ended).collect();
        v.sort_by(|a, b| (&a.1.delegation, a.1.index).cmp(&(&b.1.delegation, b.1.index)));
        v.into_iter().map(|(k, _)| k.clone()).collect()
    }
    /// A step the subagent runs now.
    fn step(&self, st: &mut Step, id: &str, tool: &str, step: &str) {
        st.events.extend(self.event(id, "running", json!({"tool": tool, "step": clip(step, 120)})));
    }
    /// A file edit the subagent runs now, with its change per file (`tool.diff`'s shape): the row's step opens to it.
    /// Said again with the same step when the edit has run, so the change shown is what it finally was.
    fn edit(&self, st: &mut Step, id: &str, step: &str, files: Vec<Value>) {
        st.events.extend(self.event(id, "running", json!({"tool": "patch", "step": clip(step, 120), "diff": files})));
    }
    /// Ends `id` once: done (its answer, else its last message), failed (the error) or cancelled.
    fn end(&mut self, st: &mut Step, id: &str, state: &str, answer: &str, secs: Option<f64>) {
        let Some(s) = self.subs.get_mut(id) else { return };
        if s.ended {
            return;
        }
        s.ended = true;
        let text = if answer.trim().is_empty() { s.text.clone() } else { answer.to_string() };
        // one plain line: a fenced answer ("```\nalpha line\n```") reads as its text
        let mut f = json!({"summary": clip(&text.replace("```", " "), 200)});
        if let Some(x) = secs {
            f["seconds"] = json!((x * 10.0).round() / 10.0);
        }
        st.events.extend(self.event(id, state, f));
    }
}

/// The ask (approval or question) events in `st` from index `from` on carry who asked: `subagent: {id, name}`.
fn tag_asks(st: &mut Step, from: usize, id: &str, name: &str) {
    for e in &mut st.events[from..] {
        if matches!(s(e, "event").as_str(), "approval.request" | "clarify.request") {
            e["subagent"] = json!({"id": id, "name": name});
        }
    }
}

/// A conversation name an agent reported, as the session row shows it: one line, at most 80 characters.
fn title_of(t: &str) -> String {
    let t: String = t.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    clip(t.trim(), 80)
}

/// `path` relative to the session folder when it is inside it (agents report absolute paths).
fn rel(path: &str, cwd: &str) -> String {
    let c = cwd.trim_end_matches(['/', '\\']);
    if !c.is_empty() {
        for sep in ['/', '\\'] {
            if let Some(r) = path.strip_prefix(&format!("{c}{sep}")) {
                return r.to_string();
            }
        }
    }
    path.to_string()
}

fn lines_of(t: &str) -> u64 {
    t.lines().count() as u64
}

/// Once a hunk begins, even a line starting with three plus or minus signs is file content.
fn diff_body(diff: &str) -> impl Iterator<Item = &str> {
    let mut in_hunk = false;
    diff.lines().filter(move |line| {
        if line.starts_with("diff --git ") {
            in_hunk = false;
            return false;
        }
        in_hunk |= line.starts_with("@@");
        in_hunk || !["+++ ", "--- ", "index "].iter().any(|prefix| line.starts_with(prefix))
    })
}

fn unified_counts(diff: &str) -> (u64, u64) {
    diff_body(diff).fold((0, 0), |(a, d), l| (a + u64::from(l.starts_with('+')), d + u64::from(l.starts_with('-'))))
}

/// One line for a file change: `notes.txt +1`, `a.ts +3 -1, b.ts +1`.
fn edit_detail(files: &[(String, u64, u64)]) -> String {
    let parts: Vec<String> = files
        .iter()
        .map(|(p, a, d)| {
            let mut x = p.clone();
            if *a > 0 {
                x.push_str(&format!(" +{a}"));
            }
            if *d > 0 {
                x.push_str(&format!(" -{d}"));
            }
            x
        })
        .collect();
    clip(&parts.join(", "), 160)
}

/// How many lines of one file's change the diff view gets, and how long one line may be. The rest is counted
/// (`more`), never sent.
const DIFF_LINES: usize = 400;
const DIFF_LINE_CHARS: usize = 2000;

/// The text's lines (a trailing newline ends the last line, it does not start an empty one).
fn text_lines(t: &str) -> Vec<&str> {
    if t.is_empty() {
        return vec![];
    }
    t.strip_suffix('\n').unwrap_or(t).split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect()
}

/// One file's change for the diff view (`tool.diff`), in one agent-neutral shape: `lines` start with `+`, `-`,
/// ` ` (context) or `@@` (a hunk), at most [`DIFF_LINES`] of them; `added` / `removed` count every line.
pub(crate) fn diff_file(path: &str, kind: &str, lines: Vec<String>) -> Value {
    let added = lines.iter().filter(|l| l.starts_with('+')).count();
    let removed = lines.iter().filter(|l| l.starts_with('-')).count();
    let more = lines.len().saturating_sub(DIFF_LINES);
    let kept: Vec<String> = lines.into_iter().take(DIFF_LINES).map(|l| if l.chars().count() > DIFF_LINE_CHARS { l.chars().take(DIFF_LINE_CHARS).collect() } else { l }).collect();
    let mut f = json!({"path": path, "kind": kind, "lines": kept, "added": added, "removed": removed});
    if more > 0 {
        f["more"] = json!(more);
    }
    f
}

/// `prefix` before every line of `t`.
fn marked(prefix: char, t: &str) -> Vec<String> {
    text_lines(t).into_iter().map(|l| format!("{prefix}{l}")).collect()
}

/// The change a file tool call asks for, from its input alone: Claude Code `Write {file_path, content}` /
/// `Edit {file_path, old_string, new_string}` / `MultiEdit {file_path, edits}`, pi `write {path, content}` /
/// `edit {path, edits:[{oldText,newText}]}`. `None` for anything else (oh-my-pi's hashline edit has no plain text).
pub(crate) fn input_diff(name: &str, input: &Value, cwd: &str) -> Option<Value> {
    if tool_kind(name) != "patch" {
        return None;
    }
    let path = ["file_path", "path", "notebook_path"].iter().map(|k| s(input, k)).find(|p| !p.is_empty())?;
    let mut lines = Vec::new();
    let mut kind = "update";
    if let Some(c) = input.get("content").and_then(Value::as_str) {
        kind = "add";
        lines.extend(marked('+', c));
    }
    let pair = |old: &str, new: &str, lines: &mut Vec<String>| {
        if !lines.is_empty() {
            lines.push("@@".into());
        }
        lines.extend(marked('-', old));
        lines.extend(marked('+', new));
    };
    if input.get("old_string").is_some() || input.get("new_string").is_some() {
        pair(&s(input, "old_string"), &s(input, "new_string"), &mut lines);
    }
    for e in input.get("edits").and_then(Value::as_array).into_iter().flatten() {
        let old = if e.get("old_string").is_some() { s(e, "old_string") } else { s(e, "oldText") };
        let new = if e.get("new_string").is_some() { s(e, "new_string") } else { s(e, "newText") };
        pair(&old, &new, &mut lines);
    }
    if lines.is_empty() {
        return None;
    }
    Some(diff_file(&rel(&path, cwd), kind, lines))
}

/// The change Claude Code made, from its tool result (`structuredPatch` hunks with context, or a new file's
/// content): what the diff view shows once the edit ran.
fn claude_result_diff(tur: &Value, cwd: &str) -> Option<Value> {
    let path = s(tur, "filePath");
    if path.is_empty() {
        return None;
    }
    let hunks = tur.get("structuredPatch").and_then(Value::as_array).filter(|h| !h.is_empty());
    if let Some(hunks) = hunks {
        let mut lines = Vec::new();
        for h in hunks {
            let n = |k: &str| h.get(k).and_then(Value::as_u64).unwrap_or(0);
            lines.push(format!("@@ -{},{} +{},{} @@", n("oldStart"), n("oldLines"), n("newStart"), n("newLines")));
            lines.extend(h.get("lines").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(String::from));
        }
        return Some(diff_file(&rel(&path, cwd), if s(tur, "type") == "create" { "add" } else { "update" }, lines));
    }
    if s(tur, "type") == "create" {
        return Some(diff_file(&rel(&path, cwd), "add", marked('+', &s(tur, "content"))));
    }
    None
}

/// The files of a Codex `fileChange` item: an added file's diff is its content, a deleted one's its old content,
/// an update's a unified diff (its `---` / `+++` headers dropped).
fn codex_diff(item: &Value, cwd: &str) -> Vec<Value> {
    item.get("changes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|c| !s(c, "path").is_empty())
        .map(|c| {
            let diff = s(c, "diff");
            let kind = c.get("kind").map(|k| s(k, "type")).unwrap_or_default();
            let (kind, lines) = match kind.as_str() {
                "add" => ("add", marked('+', &diff)),
                "delete" => ("delete", marked('-', &diff)),
                _ => ("update", diff_body(&diff).map(String::from).collect()),
            };
            diff_file(&rel(&s(c, "path"), cwd), kind, lines)
        })
        .collect()
}

/// A `plan` event: the agent's own todo list as it stands now, `status` pending | in_progress | completed.
pub(crate) fn plan_event(items: &[(String, String)]) -> Event {
    let items: Vec<Value> = items.iter().filter(|(t, _)| !t.trim().is_empty()).map(|(t, st)| json!({"text": clip(t, 200), "status": st})).collect();
    ev("plan", json!({"items": items}))
}

/// A `thinking` event, with the text the agent sent (none when it sends only a marker).
pub(crate) fn thinking_event(text: &str) -> Event {
    if text.is_empty() {
        ev("thinking", json!({}))
    } else {
        ev("thinking", json!({"text": text}))
    }
}

/// The command a shell wrapper runs: `/bin/zsh -lc 'mkdir -p d1'` -> `mkdir -p d1` (Codex reports the
/// wrapped form). Anything else comes back as it is.
fn unwrap_shell(cmd: &str) -> String {
    let t = cmd.trim();
    let Some((prog, rest)) = t.split_once(' ') else { return t.to_string() };
    let base = prog.rsplit(['/', '\\']).next().unwrap_or(prog);
    if !matches!(base, "sh" | "bash" | "zsh") {
        return t.to_string();
    }
    let rest = rest.trim_start();
    let Some((flag, body)) = rest.split_once(' ') else { return t.to_string() };
    if !matches!(flag, "-c" | "-lc" | "-lic" | "-ic") {
        return t.to_string();
    }
    let body = body.trim();
    if body.len() >= 2 && body.starts_with('\'') && body.ends_with('\'') {
        return body[1..body.len() - 1].replace("'\\''", "'");
    }
    if body.len() >= 2 && body.starts_with('"') && body.ends_with('"') {
        return body[1..body.len() - 1].replace("\\\"", "\"");
    }
    body.to_string()
}

/// How a turn ends when its program exits in the middle of it: a clean exit (code 0, nothing on stderr) is
/// "ended", which the UI shows in grey; any other exit is an "error" carrying the reason.
pub(crate) fn exit_turn_end(code: Option<i32>, err: &str) -> Value {
    if code == Some(0) && err.is_empty() {
        return ev("turn.end", json!({"outcome": "ended"}));
    }
    let e = if err.is_empty() { "the agent stopped" } else { err };
    ev("turn.end", json!({"outcome": "error", "error": e}))
}

/// The useful lines of what a program wrote to stderr, in order: colour codes removed; warnings dropped
/// (`Warning: …`, `note: …`, a `WARN`/`INFO` log line, Codex's "ignoring 1 unrecognized configuration setting"), and
/// so are indented lines (the file a start-up warning names under it, a stack's frames, a list under a heading) and
/// help text (`Usage: …`, "For more information …", a heading ending in `:`). Each is at most 200 characters.
fn exit_lines(tail: &str) -> Vec<String> {
    let is_log = |l: &str| l.len() > 11 && l.as_bytes()[..4].iter().all(u8::is_ascii_digit) && l.as_bytes()[4] == b'-' && l.as_bytes()[10] == b'T';
    let skip = |l: &str| {
        let low = l.to_ascii_lowercase();
        low.starts_with("warning:")
            || low.starts_with("warn:")
            || low.starts_with("note:")
            || (is_log(l) && [" WARN ", " INFO ", " DEBUG ", " TRACE "].iter().any(|w| l.contains(w)))
            || low.contains("unrecognized configuration setting")
            || low.starts_with("usage:")
            || low.starts_with("for more information")
            || l.ends_with(':')
    };
    tail.lines().map(strip_ansi).filter(|l| !l.starts_with([' ', '\t'])).map(|l| l.trim().to_string()).filter(|l| !l.is_empty() && !skip(l)).map(|l| clip(&l, 200)).collect()
}

/// What an exit's stderr says about why the program failed, for [`Adapter::explain`]: every useful line, so a
/// sign-in hint anywhere in it is found (the reason shown is the last one). Nothing when the program ended with
/// code 0: an orderly close, where a warning it printed at start is not why it ended.
pub(crate) fn exit_why(code: Option<i32>, tail: &str) -> String {
    if code == Some(0) {
        String::new()
    } else {
        exit_lines(tail).join("\n")
    }
}

/// The last non-empty line of `text`.
pub(crate) fn last_line(text: &str) -> &str {
    text.lines().rev().map(str::trim).find(|l| !l.is_empty()).unwrap_or("")
}

/// The protocol messages on one line of an agent's stdout, in order: a leading byte-order mark is dropped, and a line
/// holding two JSON objects back to back (`{…}{…}`, a missed newline) yields both. A line that does not start with a
/// JSON object (a banner, a terminal frame) yields nothing; after a bad value the rest of the line is dropped.
pub(crate) fn protocol_lines(line: &str) -> Vec<&str> {
    let line = line.trim_start_matches('\u{feff}');
    let mut out = Vec::new();
    let mut values = serde_json::Deserializer::from_str(line).into_iter::<serde::de::IgnoredAny>();
    let mut from = 0;
    while let Some(Ok(_)) = values.next() {
        let to = values.byte_offset();
        let one = line[from..to].trim();
        if !one.starts_with('{') {
            break;
        }
        out.push(one);
        from = to;
    }
    out
}

/// How long a chat's program has to print its first protocol message. Measured on this Mac (load about 4.5) from
/// start to the first JSON line: Claude Code 0.25 s, Codex 0.11-0.29 s, OmO 0.71-1.48 s. 20 s leaves a slow first
/// start (a cold disk, an antivirus scan of node on Windows) more than ten times the slowest of those.
pub(crate) const START_DEADLINE: Duration = Duration::from_secs(20);

/// The reason a session ends with when its program never spoke its chat protocol: an old version that does not know
/// the structured mode, or a start that hangs. The UI shows its own words for it (with the install line); this text
/// is what reaches the session when it has none.
pub(crate) fn no_chat_mode(agent: &str) -> String {
    format!("{agent} did not answer in chat mode; it may be an old version: update it, then Restart.")
}

/// Whether `reason` (an exit's stderr) says the program refused omher's chat-mode arguments (`--mode rpc`,
/// `app-server`, `--input-format` …): a version that does not have the mode.
pub(crate) fn refused_chat_mode(reason: &str) -> bool {
    let low = reason.to_ascii_lowercase();
    ["unknown option", "unknown argument", "unexpected argument", "unrecognized option", "unrecognized argument", "invalid option", "unknown command", "unrecognized subcommand"]
        .iter()
        .any(|p| low.contains(p))
}

/// `text` without terminal colour and cursor codes (`ESC [ … letter`).
fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            if it.peek() == Some(&'[') {
                it.next();
                for d in it.by_ref() {
                    if d.is_ascii_alphabetic() {
                        break;
                    }
                }
            }
            continue;
        }
        out.push(c);
    }
    out
}

/// What a tool call is about, for the progress line and the approval card: the command, path, pattern,
/// query or URL from its arguments, else a short JSON.
fn tool_detail(input: &Value) -> String {
    if let Some(d) = known_detail(input) {
        return d;
    }
    match input {
        Value::Object(m) if m.is_empty() => String::new(),
        Value::Null => String::new(),
        other => clip(&other.to_string(), 160),
    }
}

/// The command, path, pattern, query or URL a tool call's arguments name, when they name one.
fn known_detail(input: &Value) -> Option<String> {
    for k in ["command", "cmd", "file_path", "path", "notebook_path", "pattern", "query", "url", "code", "description", "prompt"] {
        if let Some(v) = input.get(k) {
            if let Some(t) = v.as_str() {
                if !t.trim().is_empty() {
                    return Some(clip(t, 160));
                }
            }
            if let Some(a) = v.as_array() {
                let parts: Vec<String> = a.iter().filter_map(|x| x.as_str().map(String::from)).collect();
                if !parts.is_empty() {
                    return Some(clip(&parts.join(" "), 160));
                }
            }
        }
    }
    // oh-my-pi's hashline edit: `[path#TAG]` on the first line of `input`
    if let Some(t) = input.get("input").and_then(Value::as_str) {
        let first = t.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
        let first = first.trim_start_matches('[').split('#').next().unwrap_or(first).trim_end_matches(']');
        if !first.is_empty() {
            return Some(clip(first, 160));
        }
    }
    None
}

/// How much of a plan (`ExitPlanMode`) the approval card gets; a longer one is cut there.
const PLAN_CHARS: usize = 20_000;

/// The line an approval card shows for a tool that is neither a command nor a file edit: the skill's name (and
/// its arguments) for `Skill`, the command / path / query when the input has one ([`tool_detail`]'s keys), else each
/// top-level field as `name: value`, joined with ` · ` (a nested value as compact JSON), never the whole input as
/// one JSON string.
fn ask_detail(name: &str, input: &Value) -> String {
    if name == "Skill" {
        let line = [s(input, "skill"), s(input, "args")].into_iter().filter(|x| !x.trim().is_empty()).collect::<Vec<_>>().join(" ");
        if !line.is_empty() {
            return clip(&line, 160);
        }
    }
    if let Some(d) = known_detail(input) {
        return d;
    }
    let Value::Object(m) = input else { return tool_detail(input) };
    let parts: Vec<String> = m
        .iter()
        .filter_map(|(k, v)| {
            let t = match v {
                Value::Null => return None,
                Value::String(t) if t.trim().is_empty() => return None,
                Value::String(t) => t.clone(),
                Value::Array(a) if a.iter().all(Value::is_string) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
                other => other.to_string(),
            };
            Some(format!("{k}: {t}"))
        })
        .collect();
    clip(&parts.join(" · "), 160)
}

/// The bot chat's tool names for the verbs on the progress line ("Running", "Reading", "Editing" …).
pub(crate) fn tool_kind(name: &str) -> &str {
    match name.to_ascii_lowercase().as_str() {
        "bash" | "shell" | "exec" | "exec_command" | "local_shell" | "powershell" | "eval" => "terminal",
        "read" | "notebookread" | "view" => "read_file",
        "write" | "edit" | "multiedit" | "notebookedit" | "apply_patch" | "patch" | "ast_edit" => "patch",
        "grep" | "glob" | "ls" | "find" => "search_files",
        "websearch" | "web_search" => "web_search",
        "webfetch" | "fetch" => "web_extract",
        "task" | "agent" => "delegate_task",
        "skill" => "skill_view",
        _ => name,
    }
}

/// A file tool call as `path +a -d` (path relative to the session folder), from the arguments every agent
/// sends: Claude Code `Write {file_path, content}` / `Edit {file_path, old_string, new_string}` /
/// `MultiEdit {file_path, edits}`, pi `write {path, content}` / `edit {path, edits:[{oldText,newText}]}`.
fn file_call_detail(input: &Value, cwd: &str) -> String {
    let path = ["file_path", "path", "notebook_path"].iter().map(|k| s(input, k)).find(|p| !p.is_empty());
    let Some(path) = path else { return tool_detail(input) };
    let (mut a, mut d) = (0, 0);
    if let Some(c) = input.get("content").and_then(Value::as_str) {
        a += lines_of(c);
    }
    let mut pair = |old: &str, new: &str| {
        d += lines_of(old);
        a += lines_of(new);
    };
    if input.get("old_string").is_some() || input.get("new_string").is_some() {
        pair(&s(input, "old_string"), &s(input, "new_string"));
    }
    for e in input.get("edits").and_then(Value::as_array).into_iter().flatten() {
        let old = if e.get("old_string").is_some() { s(e, "old_string") } else { s(e, "oldText") };
        let new = if e.get("new_string").is_some() { s(e, "new_string") } else { s(e, "newText") };
        pair(&old, &new);
    }
    edit_detail(&[(rel(&path, cwd), a, d)])
}

/// The progress-line detail of a tool call: the diff summary for file tools, else the command / path / query.
pub(crate) fn call_detail(name: &str, input: &Value, cwd: &str) -> String {
    if tool_kind(name) == "patch" {
        file_call_detail(input, cwd)
    } else {
        tool_detail(input)
    }
}

const CHOICES: [&str; 3] = ["deny", "once", "session"];

fn with_cwd(mut f: Value, cwd: &str) -> Value {
    if !cwd.is_empty() {
        f["cwd"] = Value::String(cwd.to_string());
    }
    f
}

/// Keep line breaks and tabs, but never offer an approval on hidden, reordered or oversized text.
pub(crate) fn visible_decision(text: &str) -> bool {
    text.len() <= 64 * 1024 && !text.chars().any(|c| {
        (c.is_control() && !matches!(c, '\n' | '\t')) ||
            matches!(c, '\u{061c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    })
}

/// Codex questions are single-select or free text. Commas and JSON-looking strings are literal answers.
fn literal_answer<'a>(answer: &'a Value, qid: &str, index: usize) -> Option<&'a str> {
    match answer {
        Value::Object(m) => m.get(qid)?.as_str(),
        _ if index == 0 => answer.as_str(),
        _ => None,
    }.filter(|s| !s.trim().is_empty())
}

/// A clarify answer as text: a plain string, or a JSON array of labels (multi-select) joined with ", ".
fn answer_text(v: &Value) -> String {
    match v {
        Value::String(t) => match serde_json::from_str::<Vec<String>>(t) {
            Ok(list) if t.trim_start().starts_with('[') => list.join(", "),
            _ => t.clone(),
        },
        Value::Array(a) => a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Questions for a clarify card: one question (`question` + `choices`), or several as an interview.
fn clarify_event(request_id: &str, qs: &[(String, String, Vec<String>, bool)]) -> Event {
    // (qid, question, choices, multi)
    if qs.len() == 1 {
        let (_, q, choices, multi) = &qs[0];
        let mut f = json!({"request_id": request_id, "question": q});
        if !choices.is_empty() {
            f["choices"] = json!(choices);
        }
        if *multi {
            f["multi_select"] = Value::Bool(true);
        }
        return ev("clarify.request", f);
    }
    let questions: Vec<Value> = qs
        .iter()
        .map(|(qid, q, choices, multi)| {
            let mut x = json!({"qid": qid, "question": q});
            if !choices.is_empty() {
                x["choices"] = json!(choices);
            }
            if *multi {
                x["multi_select"] = Value::Bool(true);
            }
            x
        })
        .collect();
    ev("clarify.request", json!({"request_id": request_id, "question": qs.first().map(|q| q.1.clone()).unwrap_or_default(), "questions": questions}))
}

/// One answer per question id from a clarify input: a string answers the first (only) question; an object
/// maps question ids to answers (null = skipped).
fn answers_by_qid(answer: &Value, qids: &[String]) -> Vec<(String, Option<String>)> {
    match answer {
        Value::Object(m) => qids.iter().map(|q| (q.clone(), m.get(q).filter(|v| !v.is_null()).map(answer_text))).collect(),
        other => qids.first().map(|q| vec![(q.clone(), Some(answer_text(other)))]).unwrap_or_default(),
    }
}

// ---------------------------------------------------------------------------------------------
// Claude Code (stream-json)
// ---------------------------------------------------------------------------------------------

enum ClaudeAsk {
    /// a tool waiting for permission: tool name, input, permission suggestions
    Tool(String, Value, Value),
    /// AskUserQuestion: its input and the question text per question id
    Question(Value, Vec<(String, String)>),
}

#[derive(Default)]
pub struct Claude {
    cwd: String,
    seq: u64,
    turn: bool,
    /// the running turn was started by Claude Code itself (a background task finished), not by the person
    auto_turn: bool,
    pending: HashMap<String, ClaudeAsk>,
    /// the subagent (tool_use id of its Agent call) that asked each pending request, when one did
    ask_subs: HashMap<String, String>,
    model: String,
    /// a model the person picked while a turn ran: Claude Code uses it from the next turn on, whose init confirms it
    model_next: String,
    /// the turn that ran during that pick has ended: the next init settles the header, whatever it names
    next_due: bool,
    /// model ids (`haiku`, `claude-haiku-5-5`) -> the name Claude Code shows for them
    labels: HashMap<String, String>,
    /// the last assistant message carried an error kind (`authentication_failed`, …)
    error_kind: String,
    /// messages sent and not yet echoed back taken (`--replay-user-messages`)
    waiting: Waiting,
    /// its subagents (Agent/Task calls) by tool_use id
    subs: Subagents,
    /// Claude Code's agent / task id -> the tool_use id of its Agent call (asks and task events name the agent id)
    agent_ids: HashMap<String, String>,
    /// background tasks Claude Code says are still running (`background_tasks_changed`)
    background: usize,
    /// the background commands among them (`task_type` `local_bash`), by task id: Stop with no turn running asks
    /// Claude Code to stop each (`stop_task`); its `interrupt` alone stops the subagents at once but a command only
    /// about ten seconds later (claude-14-background-stop.jsonl)
    bg_commands: Vec<String>,
    /// subagents that run in the background: their task notification ends them (a foreground one ends with its
    /// tool result, which carries its own words and model)
    bg_subs: std::collections::HashSet<String>,
    /// the uuids of the person's messages Claude Code echoed back in this process, oldest first: what a rewind
    /// takes back (the last one)
    sent_uuids: Vec<String>,
    /// its own todo list (TaskCreate / TaskUpdate, or TodoWrite): (task id or the call's id until it has one, text,
    /// status)
    tasks: Vec<(String, String, String)>,
}

/// Claude Code's todo tools: shown as the turn's checklist (`plan`), never as steps.
const CLAUDE_TODO_TOOLS: [&str; 5] = ["TodoWrite", "TaskCreate", "TaskUpdate", "TaskList", "TaskGet"];

impl Claude {
    pub fn new(cwd: &str) -> Claude {
        Claude { cwd: cwd.into(), subs: Subagents::new("claude"), ..Claude::default() }
    }
    /// The tool_use id of the subagent a line or request names (`parent_tool_use_id`, `tool_use_id`, an agent id).
    fn sub_of(&self, v: &Value) -> Option<String> {
        for k in ["parent_tool_use_id", "tool_use_id"] {
            let id = s(v, k);
            if self.subs.has(&id) {
                return Some(id);
            }
        }
        for k in ["agent_id", "task_id"] {
            if let Some(id) = self.agent_ids.get(&s(v, k)) {
                return Some(id.clone());
            }
        }
        None
    }
    /// A line of a subagent's own conversation: its steps; its text is held as its answer, never shown as Claude's.
    fn on_sub_line(&mut self, st: &mut Step, id: &str, v: &Value) {
        let aid = s(v, "agent_id");
        if !aid.is_empty() {
            self.agent_ids.insert(aid, id.to_string());
        }
        if s(v, "type") != "assistant" {
            return;
        }
        for b in v["message"].get("content").and_then(Value::as_array).into_iter().flatten() {
            match s(b, "type").as_str() {
                "tool_use" => {
                    let name = s(b, "name");
                    let input = b.get("input").cloned().unwrap_or(Value::Null);
                    self.subs.step(st, id, tool_kind(&name), &call_detail(&name, &input, &self.cwd));
                }
                "text" => {
                    let t = s(b, "text");
                    if !t.trim().is_empty() {
                        if let Some(sub) = self.subs.subs.get_mut(id) {
                            sub.text = t;
                        }
                    }
                }
                _ => {}
            }
        }
    }
    fn next_id(&mut self, p: &str) -> String {
        self.seq += 1;
        format!("omher-{p}-{}", self.seq)
    }
    fn control(&mut self, step: &mut Step, p: &str, request: Value) {
        let id = self.next_id(p);
        step.out(json!({"type": "control_request", "request_id": id, "request": request}));
    }
    fn label(&self, model: &str) -> String {
        self.labels.get(model).cloned().unwrap_or_else(|| model.to_string())
    }
    fn plan(&self) -> Event {
        let items: Vec<(String, String)> = self.tasks.iter().map(|(_, t, st)| (t.clone(), st.clone())).collect();
        plan_event(&items)
    }
    /// A todo tool call: the list as it will stand (TodoWrite names it whole; TaskCreate adds one, TaskUpdate
    /// changes one). Whether the list changed.
    fn todo_call(&mut self, name: &str, id: &str, input: &Value) -> bool {
        match name {
            "TodoWrite" => {
                self.tasks = input
                    .get("todos")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .map(|(i, t)| (format!("todo-{i}"), s(t, "content"), s(t, "status")))
                    .filter(|t| !t.1.trim().is_empty())
                    .collect();
                true
            }
            "TaskCreate" => {
                let text = s(input, "subject");
                if text.trim().is_empty() {
                    return false;
                }
                self.tasks.push((id.to_string(), text, "pending".into()));
                true
            }
            "TaskUpdate" => {
                let key = s(input, "taskId");
                let Some(at) = self.tasks.iter().position(|t| t.0 == key) else { return false };
                let status = s(input, "status");
                if status == "deleted" {
                    self.tasks.remove(at);
                    return true;
                }
                let subject = s(input, "subject");
                let t = &mut self.tasks[at];
                if !status.is_empty() {
                    t.2 = status;
                }
                if !subject.trim().is_empty() {
                    t.1 = subject;
                }
                true
            }
            _ => false,
        }
    }
    fn begin(&mut self, step: &mut Step, auto: bool) {
        if !self.turn {
            self.turn = true;
            self.auto_turn = auto;
            step.emit(ev("turn.start", json!({})));
        }
    }
    fn end(&mut self, step: &mut Step, outcome: &str, error: Option<String>) {
        if self.turn {
            self.turn = false;
            self.auto_turn = false;
            // an ask of a background subagent still running outlives the turn: Claude Code keeps waiting for its
            // answer after `result` (claude-13-late-ask-inside.jsonl); every other ask ends with the turn
            let keep: Vec<String> = self.ask_subs.iter().filter(|(_, id)| self.bg_subs.contains(*id) && self.subs.open().contains(id)).map(|(r, _)| r.clone()).collect();
            self.pending.retain(|r, _| keep.contains(r));
            self.ask_subs.retain(|r, _| keep.contains(r));
            // a foreground subagent lives inside the turn: a turn that ends without its hand-back ended it too
            // (Stop, an error); one in the background goes on and ends by its own task notification
            if outcome != "done" {
                let open: Vec<String> = self.subs.open().into_iter().filter(|id| !self.bg_subs.contains(id)).collect();
                for id in open {
                    self.subs.end(step, &id, "cancelled", "", None);
                }
            }
            // a turn that finished took what was sent during it; one that was stopped runs its queued messages next
            if outcome == "interrupted" {
                self.waiting.keep_queued();
            } else {
                self.waiting.all_taken(step);
            }
            self.next_due = !self.model_next.is_empty();
            let mut f = json!({"outcome": outcome});
            if let Some(e) = error.filter(|e| !e.is_empty()) {
                f["error"] = Value::String(e);
            }
            step.emit(ev("turn.end", f));
        }
    }
}

/// A subagent's answer from Claude Code's hand-back: the text blocks of `tool_use_result.content` without the
/// `<tools-used-before-summary>` block; else the tool_result's own text after the frame's "The report follows:".
fn claude_answer(tur: &Value, block: &Value) -> String {
    let texts = |c: &Value| -> Vec<String> {
        match c {
            Value::String(t) => vec![t.clone()],
            Value::Array(a) => a.iter().filter(|b| s(b, "type") == "text").map(|b| s(b, "text")).collect(),
            _ => vec![],
        }
    };
    let own: Vec<String> = texts(&tur["content"]).into_iter().filter(|t| !t.trim_start().starts_with("<tools-used-before-summary>")).collect();
    let text = if own.iter().any(|t| !t.trim().is_empty()) {
        own.join("\n")
    } else {
        let all = texts(&block["content"]).join("\n");
        let body = all.split("The report follows:").nth(1).unwrap_or(&all);
        body.split("\nagentId:").next().unwrap_or(body).to_string()
    };
    text.replace("```", "").trim().to_string()
}

const CLAUDE_SIGNED_OUT: &str = "Claude Code is not signed in. Sign in from Settings › Accounts (or open Terminal and run /login), then Restart.";

impl Adapter for Claude {
    fn pending(&self, request: &str) -> bool {
        self.pending.contains_key(request)
    }

    fn name(&self) -> &str {
        "Claude Code"
    }

    fn start(&mut self) -> Step {
        let mut st = Step::default();
        self.control(&mut st, "init", json!({"subtype": "initialize", "hooks": null}));
        st
    }

    fn in_turn(&self) -> bool {
        self.turn
    }

    fn on_line(&mut self, line: &str) -> Step {
        let mut st = Step::default();
        let Ok(v) = serde_json::from_str::<Value>(line) else { return st };
        let sub = v.get("parent_tool_use_id").map(|p| !p.is_null()).unwrap_or(false);
        match v.get("type").and_then(Value::as_str).unwrap_or("") {
            "system" if s(&v, "subtype") == "init" => {
                self.model = s(&v, "model");
                let mut f = json!({"agent_session": s(&v, "session_id"), "model": self.label(&self.model)});
                // the turn after a pick made mid-turn: its init names the model it runs on, which the header now shows
                if !self.model_next.is_empty() && (self.next_due || self.label(&self.model_next) == self.label(&self.model)) {
                    self.model_next.clear();
                    f["model_next"] = Value::String(String::new());
                }
                self.next_due = false;
                let mode = s(&v, "permissionMode");
                if !mode.is_empty() {
                    f["approval"] = Value::String(mode.clone());
                    f["mode"] = Value::String(mode);
                }
                st.emit(ev("session.info", f));
            }
            // a subagent (Agent/Task) or a background command started or ended; what still runs in the background
            "system" if s(&v, "subtype") == "task_started" => {
                if let Some(id) = self.sub_of(&v) {
                    self.agent_ids.insert(s(&v, "task_id"), id);
                }
            }
            "system" if s(&v, "subtype") == "task_notification" => {
                if let Some(id) = self.sub_of(&v).filter(|id| self.bg_subs.contains(id)) {
                    let state = match s(&v, "status").as_str() {
                        "failed" | "error" => "failed",
                        "stopped" | "killed" | "cancelled" | "interrupted" => "cancelled",
                        _ => "done",
                    };
                    let secs = v.get("usage").and_then(|u| u.get("duration_ms")).and_then(Value::as_u64).map(|ms| ms as f64 / 1000.0);
                    self.subs.end(&mut st, &id, state, &s(&v, "summary"), secs);
                    // what it asked and never got answered is no longer waited for
                    let gone: Vec<String> = self.ask_subs.iter().filter(|(_, x)| **x == id).map(|(r, _)| r.clone()).collect();
                    for r in gone {
                        self.ask_subs.remove(&r);
                        if self.pending.remove(&r).is_some() {
                            st.emit(ev("prompt.expired", json!({"request_id": r, "reason": "cancelled"})));
                        }
                    }
                }
            }
            "system" if s(&v, "subtype") == "background_tasks_changed" => {
                let tasks = v.get("tasks").and_then(Value::as_array).cloned().unwrap_or_default();
                self.bg_commands = tasks.iter().filter(|t| s(t, "task_type") == "local_bash").map(|t| s(t, "task_id")).filter(|id| !id.is_empty()).collect();
                let n = tasks.len();
                if n != self.background {
                    self.background = n;
                    st.emit(ev("session.info", json!({"background": n})));
                }
            }
            // a subagent's own conversation
            _ if sub => {
                if let Some(id) = self.sub_of(&v) {
                    self.on_sub_line(&mut st, &id, &v);
                }
            }
            // the permission mode changed (ours, or Claude Code's own ExitPlanMode)
            "system" if s(&v, "subtype") == "status" && !s(&v, "permissionMode").is_empty() => {
                st.emit(ev("session.info", json!({"mode": s(&v, "permissionMode")})));
            }
            // the conversation's name changed (a rename in Claude Code); Claude Code says it on its own
            "system" if s(&v, "subtype") == "session_title_changed" => {
                let t = title_of(&s(&v, "title"));
                if !t.is_empty() {
                    st.emit(ev("session.info", json!({"title": t})));
                }
            }
            "control_response" => {
                let r = &v["response"];
                let id = s(r, "request_id");
                let body = &r["response"];
                if id.starts_with("omher-init-") {
                    // its own slash commands and skills (a skill's description ends with where it lives)
                    let commands: Vec<Value> = body
                        .get("commands")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter(|c| !s(c, "name").is_empty())
                        .map(|c| {
                            let d = s(c, "description");
                            let skill = d.ends_with("(user)") || d.ends_with("(project)");
                            command_entry(&s(c, "name"), &d, &s(c, "argumentHint"), if skill { "skill" } else { "command" }, "/")
                        })
                        .collect();
                    if !commands.is_empty() {
                        st.emit(ev("session.commands", json!({"commands": commands})));
                    }
                    let mode = s(body, "current_permission_mode");
                    if !mode.is_empty() {
                        st.emit(ev("session.info", json!({"mode": mode})));
                    }
                    // the effort levels of the model it runs (the `default` entry until it names one)
                    let levels = body
                        .get("models")
                        .and_then(Value::as_array)
                        .and_then(|ms| ms.iter().find(|m| s(m, "value") == "default").or(ms.first()))
                        .filter(|m| m.get("supportsEffort").and_then(Value::as_bool).unwrap_or(false))
                        .and_then(|m| m.get("supportedEffortLevels").cloned())
                        .unwrap_or(json!([]));
                    if levels.as_array().is_some_and(|l| !l.is_empty()) {
                        st.emit(ev("session.efforts", json!({"levels": levels})));
                        self.control(&mut st, "settings", json!({"subtype": "get_settings"}));
                    }
                    self.control(&mut st, "context", json!({"subtype": "get_context_usage"}));
                    if let Some(models) = body.get("models").and_then(Value::as_array) {
                        // the `default` entry first, so a named entry for the same model wins the label
                        let mut sorted: Vec<&Value> = models.iter().collect();
                        sorted.sort_by_key(|m| s(m, "value") != "default");
                        for m in sorted {
                            // "Fable 5.2 · Most capable…": the versioned name, since two entries can share "Fable"
                            let desc = s(m, "description");
                            let named = desc.split(" · ").next().unwrap_or("").trim().to_string();
                            let label = if desc.contains(" · ") && !named.is_empty() { named } else { s(m, "displayName") };
                            if label.is_empty() {
                                continue;
                            }
                            self.labels.insert(s(m, "value"), label.clone());
                            let resolved = s(m, "resolvedModel");
                            if !resolved.is_empty() {
                                self.labels.insert(resolved, label);
                            }
                        }
                        let options: Vec<Value> = models
                            .iter()
                            .map(|m| json!({"id": s(m, "value"), "label": s(m, "displayName"), "detail": s(m, "description")}))
                            .filter(|m| !m["id"].as_str().unwrap_or("").is_empty())
                            .collect();
                        st.emit(ev("session.models", json!({"options": options})));
                        if !self.model.is_empty() {
                            st.emit(ev("session.info", json!({"model": self.label(&self.model)})));
                        }
                    }
                } else if id.starts_with("omher-settings-") {
                    let effort = s(&body["applied"], "effort");
                    if !effort.is_empty() {
                        st.emit(ev("session.info", json!({"effort": effort})));
                    }
                } else if id.starts_with("omher-context-") {
                    // the CLI's own count of the context in use and its size
                    let (used, max) = (body.get("totalTokens").and_then(Value::as_u64), body.get("maxTokens").and_then(Value::as_u64));
                    if let (Some(used), Some(max)) = (used, max.filter(|m| *m > 0)) {
                        st.emit(ev("session.usage", json!({"used": used, "max": max})));
                    }
                } else if id.starts_with("omher-mode-") || id.starts_with("omher-effort-") {
                    if s(r, "subtype") == "success" {
                        if id.starts_with("omher-effort-") {
                            self.control(&mut st, "settings", json!({"subtype": "get_settings"}));
                        }
                    } else {
                        let what = if id.starts_with("omher-mode-") { "Mode" } else { "Effort" };
                        st.emit(ev("session.error", json!({"message": format!("{what} not changed: {}", s(r, "error"))})));
                    }
                } else if id.starts_with("omher-rewind-") {
                    // the conversation is back to before the person's last message: the chat takes that message
                    // back and offers its text again
                    if s(r, "subtype") == "success" && body.get("rewound").and_then(Value::as_bool) == Some(true) {
                        self.sent_uuids.pop();
                        st.emit(ev("rewound", json!({"text": s(body, "prefillText")})));
                    } else {
                        let why = if s(r, "error").is_empty() { s(body, "error") } else { s(r, "error") };
                        st.emit(ev("session.error", json!({"message": clip(&format!("Not taken back: {}", if why.is_empty() { "Claude Code refused" } else { &why }), 200)})));
                    }
                    st.emit(ev("session.info", json!({"rewind": !self.sent_uuids.is_empty()})));
                } else if id.starts_with("omher-model-") {
                    if s(r, "subtype") == "success" {
                        let m = s(body, "model");
                        if self.turn {
                            // the running turn keeps the model it started on: the header says the pick is for the next
                            // turn, and that turn's init confirms it
                            if !m.is_empty() && self.label(&m) != self.label(&self.model) {
                                self.model_next = m;
                                st.emit(ev("session.info", json!({"model_next": self.label(&self.model_next)})));
                            } else {
                                self.model_next.clear();
                                st.emit(ev("session.info", json!({"model_next": ""})));
                            }
                        } else {
                            if !m.is_empty() {
                                self.model = m;
                            }
                            self.model_next.clear();
                            st.emit(ev("session.info", json!({"model": self.label(&self.model), "model_next": ""})));
                        }
                    } else {
                        st.emit(ev("session.error", json!({"message": format!("Model not changed: {}", s(r, "error"))})));
                    }
                }
            }
            "control_request" => {
                let rid = s(&v, "request_id");
                let req = &v["request"];
                if s(req, "subtype") == "can_use_tool" {
                    let name = s(req, "tool_name");
                    let input = req.get("input").cloned().unwrap_or(Value::Null);
                    if name == "AskUserQuestion" {
                        let mut ids = Vec::new();
                        let mut qs = Vec::new();
                        for (i, q) in input.get("questions").and_then(Value::as_array).into_iter().flatten().enumerate() {
                            let text = s(q, "question");
                            let choices: Vec<String> = q.get("options").and_then(Value::as_array).into_iter().flatten().map(|o| s(o, "label")).filter(|l| !l.is_empty()).collect();
                            let qid = format!("q{}", i + 1);
                            ids.push((qid.clone(), text.clone()));
                            qs.push((qid, text, choices, q.get("multiSelect").and_then(Value::as_bool).unwrap_or(false)));
                        }
                        if !qs.is_empty() {
                            self.pending.insert(rid.clone(), ClaudeAsk::Question(input, ids));
                            st.emit(clarify_event(&rid, &qs));
                            if let Some(id) = self.sub_of(req) {
                                let name = self.subs.subs.get(&id).map(|x| if x.goal.is_empty() { x.name.clone() } else { x.goal.clone() }).unwrap_or_default();
                                let n = st.events.len() - 1;
                                tag_asks(&mut st, n, &id, &name);
                                self.ask_subs.insert(rid.clone(), id);
                            }
                            return st;
                        }
                    }
                    let shown = if s(req, "display_name").is_empty() { name.clone() } else { s(req, "display_name") };
                    // plan mode's end: the plan the agent wrote (markdown, whole), asked as one yes or no; Claude Code
                    // offers no rule to keep for it, so there is no "for session"
                    let plan = if name == "ExitPlanMode" { input.get("plan").and_then(Value::as_str).map(|p| p.chars().take(PLAN_CHARS).collect::<String>()) } else { None };
                    let (title, command) = match tool_kind(&name) {
                        _ if plan.is_some() => ("Start working on this plan?".to_string(), String::new()),
                        "terminal" => {
                            let cmd = input["command"].as_str().or_else(|| input["cmd"].as_str());
                            let Some(cmd) = cmd.filter(|cmd| !cmd.trim().is_empty() && visible_decision(cmd)) else {
                                st.out(json!({"type":"control_response","response":{"subtype":"success","request_id":rid,
                                    "response":{"behavior":"deny","message":"The command cannot be displayed safely."}}}));
                                return st;
                            };
                            ("Run this command?".to_string(), cmd.to_string())
                        }
                        "patch" => {
                            let path = ["file_path", "path", "notebook_path"].iter().map(|k| s(&input, k)).find(|p| !p.is_empty()).unwrap_or_default();
                            (format!("Allow {shown} to change {}?", if path.is_empty() { "files".to_string() } else { rel(&path, &self.cwd) }), String::new())
                        }
                        _ => (format!("Allow {shown}?"), ask_detail(&name, &input)),
                    };
                    if [&title, &command, &self.cwd].into_iter().chain(&plan).any(|text| !visible_decision(text)) {
                        st.out(json!({"type":"control_response","response":{"subtype":"success","request_id":rid,
                            "response":{"behavior":"deny","message":"The request cannot be displayed safely."}}}));
                        return st;
                    }
                    self.pending.insert(rid.clone(), ClaudeAsk::Tool(name.clone(), input, req.get("permission_suggestions").cloned().unwrap_or(Value::Null)));
                    let mut f = json!({"request_id": rid, "title": title, "command": command, "choices": CHOICES});
                    if name == "ExitPlanMode" {
                        f["choices"] = json!(["deny", "once"]);
                    }
                    if let Some(p) = plan {
                        f["plan"] = Value::String(p);
                    }
                    st.emit(ev("approval.request", with_cwd(f, &self.cwd)));
                    // asked inside a subagent (`agent_id`): the card says which one
                    if let Some(id) = self.sub_of(req) {
                        let name = self.subs.subs.get(&id).map(|x| if x.goal.is_empty() { x.name.clone() } else { x.goal.clone() }).unwrap_or_default();
                        let n = st.events.len() - 1;
                        tag_asks(&mut st, n, &id, &name);
                        self.ask_subs.insert(rid.clone(), id);
                    }
                } else {
                    // hooks, MCP messages …: omher registers none of them
                    st.out(json!({"type": "control_response", "response": {"subtype": "error", "request_id": rid, "error": "not supported by omher"}}));
                }
            }
            // Stop (or Claude Code itself) withdrew a permission request it had asked
            "control_cancel_request" => {
                let rid = s(&v, "request_id");
                self.ask_subs.remove(&rid);
                if self.pending.remove(&rid).is_some() {
                    st.emit(ev("prompt.expired", json!({"request_id": rid, "reason": "cancelled"})));
                }
            }
            "stream_event" if !sub => {
                let e = &v["event"];
                if s(e, "type") == "content_block_delta" {
                    let d = &e["delta"];
                    match s(d, "type").as_str() {
                        "text_delta" => {
                            let t = s(d, "text");
                            if !t.is_empty() {
                                self.begin(&mut st, true);
                                st.emit(ev("delta", json!({"text": t})));
                            }
                        }
                        "thinking_delta" => {
                            self.begin(&mut st, true);
                            st.emit(thinking_event(&s(d, "thinking")));
                        }
                        _ => {}
                    }
                }
            }
            "assistant" if !sub => {
                let msg = &v["message"];
                let mid = s(msg, "id");
                // an error Claude Code reports as a synthetic message (not signed in, …): the turn's end says it
                let err = s(&v, "error");
                if !err.is_empty() {
                    self.error_kind = err;
                    return st;
                }
                for (i, b) in msg.get("content").and_then(Value::as_array).into_iter().flatten().enumerate() {
                    match s(b, "type").as_str() {
                        "text" => {
                            let t = s(b, "text");
                            if !t.trim().is_empty() {
                                self.begin(&mut st, true);
                                st.emit(ev("message", json!({"id": format!("{mid}-{i}"), "text": t})));
                            }
                        }
                        "tool_use" => {
                            let name = s(b, "name");
                            let input = b.get("input").cloned().unwrap_or(Value::Null);
                            if name == "AskUserQuestion" {
                                continue; // it shows as the question card
                            }
                            self.begin(&mut st, true);
                            // its todo list: one checklist that changes in place, not a step per update
                            if CLAUDE_TODO_TOOLS.contains(&name.as_str()) {
                                if self.todo_call(&name, &s(b, "id"), &input) {
                                    st.emit(self.plan());
                                }
                                continue;
                            }
                            st.emit(ev("tool.start", json!({"tool_id": s(b, "id"), "name": tool_kind(&name), "detail": call_detail(&name, &input, &self.cwd)})));
                            // a file edit: the change it asks for, until its result says what it did
                            if let Some(f) = input_diff(&name, &input, &self.cwd) {
                                st.emit(ev("tool.diff", json!({"tool_id": s(b, "id"), "files": [f]})));
                            }
                            // a subagent: one Agent/Task call; the calls of one message start together (one fan-out)
                            if tool_kind(&name) == "delegate_task" {
                                let id = s(b, "id");
                                let kind = s(&input, "subagent_type");
                                let goal = if s(&input, "description").is_empty() { s(&input, "prompt") } else { s(&input, "description") };
                                self.subs.add(&id, &format!("claude-{mid}"), if kind.is_empty() { "subagent" } else { &kind }, &goal, &s(&input, "model"));
                                if input.get("run_in_background").and_then(Value::as_bool) == Some(true) {
                                    self.bg_subs.insert(id.clone());
                                }
                                st.events.extend(self.subs.event(&id, "running", json!({})));
                            }
                            if name == "Skill" {
                                let sk = s(&input, "skill");
                                if !sk.is_empty() {
                                    st.emit(ev("skill", json!({"name": sk})));
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
            // Claude Code took a message the person sent (`--replay-user-messages`): a queued one is not waiting now
            "user" if !sub && v.get("isReplay").and_then(Value::as_bool) == Some(true) => {
                let uuid = s(&v, "uuid");
                if !uuid.is_empty() {
                    self.sent_uuids.push(uuid);
                    if self.sent_uuids.len() == 1 {
                        st.emit(ev("session.info", json!({"rewind": true})));
                    }
                }
                self.waiting.take(&mut st);
                // a message queued behind a stopped turn starts its own
                self.begin(&mut st, false);
            }
            "user" if !sub => {
                let tur = v.get("tool_use_result").or_else(|| v.get("toolUseResult")).cloned().unwrap_or(Value::Null);
                for b in v["message"].get("content").and_then(Value::as_array).into_iter().flatten() {
                    if s(b, "type") == "tool_result" {
                        let ok = !b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                        let tid = s(b, "tool_use_id");
                        // a task Claude Code created: from now on its own id names it (TaskUpdate's taskId)
                        let task_id = tur.get("task").map(|t| s(t, "id")).unwrap_or_default();
                        if let Some(t) = self.tasks.iter_mut().find(|t| t.0 == tid) {
                            if !task_id.is_empty() {
                                t.0 = task_id;
                            }
                            continue;
                        }
                        // the change the edit made, with the lines around it
                        if ok {
                            if let Some(f) = claude_result_diff(&tur, &self.cwd) {
                                st.emit(ev("tool.diff", json!({"tool_id": tid, "files": [f]})));
                            }
                        }
                        st.emit(ev("tool.end", json!({"tool_id": tid, "name": "", "ok": ok, "ms": 0})));
                        // a subagent's hand-back: its own words (`tool_use_result.content`), not the frame around them;
                        // a background one only launched here and ends with its task notification
                        if self.subs.has(&tid) && matches!(s(&tur, "status").as_str(), "async_launched" | "teammate_spawned") {
                            self.bg_subs.insert(tid.clone());
                            // its launch names the model it runs on (a foreground one names it in its hand-back)
                            let model = s(&tur, "resolvedModel");
                            if let Some(x) = self.subs.subs.get_mut(&tid).filter(|x| !model.is_empty() && x.model != model) {
                                x.model = model;
                                st.events.extend(self.subs.event(&tid, "running", json!({})));
                            }
                        } else if self.subs.has(&tid) {
                            let answer = claude_answer(&tur, b);
                            let secs = tur.get("totalDurationMs").and_then(Value::as_u64).map(|ms| ms as f64 / 1000.0);
                            let model = s(&tur, "resolvedModel");
                            if !model.is_empty() {
                                if let Some(x) = self.subs.subs.get_mut(&tid) {
                                    x.model = model;
                                }
                            }
                            self.subs.end(&mut st, &tid, if ok { "done" } else { "failed" }, &answer, secs);
                        }
                    }
                }
            }
            "result" => {
                // A turn Claude Code started by itself (a background task it ran finished): its result must not
                // end the person's turn, which is still running.
                let origin = v.get("origin").map(|o| s(o, "kind")).unwrap_or_default();
                let auto = !origin.is_empty() && !matches!(origin.as_str(), "human" | "person" | "user");
                if auto && self.turn && !self.auto_turn {
                    return st;
                }
                let reason = s(&v, "terminal_reason");
                if reason.starts_with("aborted") || reason == "interrupted" {
                    self.end(&mut st, "interrupted", None);
                } else if v.get("is_error").and_then(Value::as_bool).unwrap_or(false) {
                    let err = if self.error_kind == "authentication_failed" {
                        CLAUDE_SIGNED_OUT.to_string()
                    } else {
                        v.get("errors")
                            .and_then(Value::as_array)
                            .and_then(|a| a.first())
                            .and_then(Value::as_str)
                            .map(String::from)
                            .unwrap_or_else(|| s(&v, "result"))
                    };
                    self.end(&mut st, "error", Some(clip(&err, 200)));
                } else {
                    self.end(&mut st, "done", None);
                }
                self.error_kind.clear();
                // how full the context is now, as Claude Code counts it
                self.control(&mut st, "context", json!({"subtype": "get_context_usage"}));
            }
            _ => {}
        }
        st
    }

    fn on_input(&mut self, input: Input) -> Result<Step, String> {
        let mut st = Step::default();
        match input {
            Input::Send { text, images, id } => {
                // a message sent while the person's own turn runs waits until Claude Code takes it
                let busy = self.turn && !self.auto_turn;
                self.waiting.push(&mut st, id, busy);
                self.begin(&mut st, false);
                // the person's message joins a turn Claude Code started itself: it is theirs now
                self.auto_turn = false;
                // pictures as Claude Code's own image content (stream-json: an Anthropic base64 image block)
                let mut content: Vec<Value> = images
                    .iter()
                    .map(|p| json!({"type": "image", "source": {"type": "base64", "media_type": p.mime, "data": p.data}}))
                    .collect();
                if !text.is_empty() || content.is_empty() {
                    content.push(json!({"type": "text", "text": text}));
                }
                st.out(json!({"type": "user", "session_id": "", "parent_tool_use_id": null,
                              "message": {"role": "user", "content": content}}));
            }
            Input::Interrupt => {
                self.control(&mut st, "interrupt", json!({"subtype": "interrupt"}));
                // no turn runs: what is left is background work, and Stop is meant for it (the header's Stop beside
                // "1 still running in the background"); a background command stops at once only by its own stop_task
                if !self.turn {
                    for id in self.bg_commands.clone() {
                        self.control(&mut st, "stoptask", json!({"subtype": "stop_task", "task_id": id}));
                    }
                }
            }
            Input::Approve { request_id, choice } => {
                let Some(ClaudeAsk::Tool(name, _, _)) = self.pending.get(&request_id) else { return Err("no such request".into()) };
                if !matches!(choice.as_str(), "once" | "deny") && (choice != "session" || name == "ExitPlanMode") {
                    return Err("choice was not offered".into());
                }
                let Some(ClaudeAsk::Tool(name, input, suggestions)) = self.pending.remove(&request_id) else { return Err("no such request".into()) };
                self.ask_subs.remove(&request_id);
                let response = match choice.as_str() {
                    "deny" => json!({"behavior": "deny", "message": "The person denied this in omher."}),
                    "once" => json!({"behavior": "allow", "updatedInput": input}),
                    "session" => {
                        // Claude Code suggests rules saved to the project's .claude/settings.local.json and a switch
                        // to acceptEdits: \"for session\" keeps only the rules, for this session.
                        let mut rules: Vec<Value> = suggestions
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter(|x| s(x, "type") == "addRules")
                            .map(|x| {
                                let mut x = x.clone();
                                x["destination"] = Value::String("session".into());
                                x
                            })
                            .collect();
                        if rules.is_empty() {
                            rules.push(json!({"type": "addRules", "rules": [{"toolName": name}], "behavior": "allow", "destination": "session"}));
                        }
                        json!({"behavior": "allow", "updatedInput": input, "updatedPermissions": rules})
                    }
                    other => return Err(format!("unknown choice {other}")),
                };
                st.out(json!({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": response}}));
            }
            Input::Clarify { request_id, answer } => {
                if !matches!(self.pending.get(&request_id), Some(ClaudeAsk::Question(..))) {
                    return Err("no such question".into());
                }
                let Some(ClaudeAsk::Question(mut input, ids)) = self.pending.remove(&request_id) else { return Err("no such question".into()) };
                self.ask_subs.remove(&request_id);
                let qids: Vec<String> = ids.iter().map(|(q, _)| q.clone()).collect();
                let mut answers = Map::new();
                for (qid, a) in answers_by_qid(&answer, &qids) {
                    if let (Some(text), Some((_, q))) = (a.filter(|t| !t.trim().is_empty()), ids.iter().find(|(id, _)| *id == qid)) {
                        answers.insert(q.clone(), Value::String(text));
                    }
                }
                let response = if answers.is_empty() {
                    json!({"behavior": "deny", "message": "The person did not answer."})
                } else {
                    input["answers"] = Value::Object(answers);
                    json!({"behavior": "allow", "updatedInput": input})
                };
                st.out(json!({"type": "control_response", "response": {"subtype": "success", "request_id": request_id, "response": response}}));
            }
            Input::Model { model } => self.control(&mut st, "model", json!({"subtype": "set_model", "model": model})),
            // Claude Code reads a user message written mid-turn into the running turn after its current tool
            // (claude-9-queued.jsonl: one answer, "FIRST\nSECOND"); it takes no separate steer command
            Input::Steer { id, text } => {
                if !self.turn {
                    return Err("nothing is running to steer".into());
                }
                self.waiting.steer(id);
                self.auto_turn = false;
                st.out(json!({"type": "user", "session_id": "", "parent_tool_use_id": null,
                              "message": {"role": "user", "content": [{"type": "text", "text": text}]}}));
            }
            // Claude Code's own rewind: the conversation goes back to before the last message it took
            Input::Rewind => {
                if self.turn {
                    return Err("wait until the turn ends".into());
                }
                let Some(uuid) = self.sent_uuids.last().cloned() else { return Err("nothing to take back".into()) };
                self.control(&mut st, "rewind", json!({"subtype": "rewind_conversation", "target_message_uuid": uuid}));
            }
            // Claude Code's own switch; it answers with a status line carrying the new mode
            Input::Mode { mode } => {
                if !modes_for("claude").contains(&mode.as_str()) {
                    return Err(format!("not a mode omher offers: {mode}"));
                }
                self.control(&mut st, "mode", json!({"subtype": "set_permission_mode", "mode": mode}));
            }
            // for this process only (`apply_flag_settings`, never the settings file); omher sets it again on restart
            Input::Effort { effort } => {
                if !["low", "medium", "high", "xhigh", "max"].contains(&effort.as_str()) {
                    return Err(format!("unknown effort {effort}"));
                }
                self.control(&mut st, "effort", json!({"subtype": "apply_flag_settings", "settings": {"effortLevel": effort}}));
            }
        }
        Ok(st)
    }
}

// ---------------------------------------------------------------------------------------------
// Codex (app-server, JSON-RPC over stdio)
// ---------------------------------------------------------------------------------------------

/// Command approvals can exclude session grants and may offer cancellation instead of decline.
/// Never translate a policy amendment (or an unknown option) into a one-time grant.
struct CodexDecisions {
    deny: &'static str,
    once: bool,
    session: bool,
}

impl CodexDecisions {
    fn offered(p: &Value) -> Option<Self> {
        let options = &p["availableDecisions"];
        let has = |name| options.is_null() || options.as_array().is_some_and(|a| a.iter().any(|d| d == name));
        let deny = if has("decline") { "decline" } else if has("cancel") { "cancel" } else { return None };
        Some(Self { deny, once: has("accept"), session: has("acceptForSession") })
    }

    fn decision(&self, choice: &str) -> Option<&'static str> {
        match choice {
            "deny" => Some(self.deny),
            "once" if self.once => Some("accept"),
            "session" if self.session => Some("acceptForSession"),
            _ => None,
        }
    }
}

enum CodexAsk {
    Approval(Value, CodexDecisions),
    /// `item/tool/requestUserInput`: JSON-RPC id and question ids
    Input(Value, Vec<String>),
    /// a question in an agent message (`questions`), answered by steering the turn
    Message(Vec<(String, String)>),
}

pub struct Codex {
    cwd: String,
    resume: Option<String>,
    seq: u64,
    /// request id -> method, for matching responses
    calls: HashMap<u64, &'static str>,
    thread: Option<String>,
    turn_id: Option<String>,
    turn: bool,
    model: Option<String>,
    model_id: String,
    labels: HashMap<String, String>,
    queued: Vec<(String, Vec<Picture>, String)>,
    /// open approvals and questions by our request id
    pending: HashMap<String, CodexAsk>,
    /// the sub-agent thread that asked each pending request, when one did
    ask_helpers: HashMap<String, String>,
    /// diff summaries of fileChange items, shown on their approval card
    changes: HashMap<(String, String), String>,
    helper_turns: HashMap<String, String>,
    stopping: Option<u64>,
    /// the last error notification was a 401 (not signed in)
    unauthorized: bool,
    /// Stop was pressed before Codex named the turn: interrupt it as soon as it does
    stop_asked: bool,
    /// the person's mode (approval policy, sandbox) and effort, sent with every turn from the next one on
    mode: Option<(&'static str, &'static str)>,
    effort: Option<String>,
    /// effort levels per model, from model/list
    efforts: HashMap<String, Value>,
    /// skill name -> its SKILL.md path (skills/list), for `$name` in a message
    skills: HashMap<String, String>,
    waiting: Waiting,
    /// Codex's sub-agents by their own thread id. The app-server streams their threads on this connection; their
    /// events become `subagent` events and never touch the person's turn, its answer or its Stop.
    helpers: Subagents,
    /// the person's turns Codex named in this process, oldest first: a rewind reverts the thread to before the last
    turns: Vec<String>,
    /// reasoning items that streamed a summary: their raw text is not shown as well
    summarized: std::collections::HashSet<String>,
    open_failure: Option<String>,
    /// RPC id of a turn/steer or a follow-up turn/start -> that message's bubble id
    steers: HashMap<u64, String>,
}

const CODEX_SIGNED_OUT: &str = "Codex is not signed in. Sign in from Settings › Accounts (or run `codex login`), then Restart.";

impl Codex {
    pub fn new(cwd: &str, resume: Option<&str>) -> Codex {
        Codex {
            cwd: cwd.into(),
            resume: resume.map(String::from),
            seq: 0,
            calls: HashMap::new(),
            thread: None,
            turn_id: None,
            turn: false,
            model: None,
            model_id: String::new(),
            labels: HashMap::new(),
            queued: vec![],
            pending: HashMap::new(),
            ask_helpers: HashMap::new(),
            changes: HashMap::new(),
            helper_turns: HashMap::new(),
            stopping: None,
            unauthorized: false,
            stop_asked: false,
            mode: None,
            effort: None,
            efforts: HashMap::new(),
            skills: HashMap::new(),
            waiting: Waiting::default(),
            helpers: Subagents::new("codex"),
            turns: Vec::new(),
            summarized: Default::default(),
            steers: HashMap::new(),
            open_failure: None,
        }
    }
    fn call(&mut self, st: &mut Step, method: &'static str, params: Value) {
        self.seq += 1;
        self.calls.insert(self.seq, method);
        st.out(json!({"id": self.seq, "method": method, "params": params}));
    }
    fn turn_start(&mut self, st: &mut Step, text: String, images: &[Picture], id: &str) {
        let thread = self.thread.clone().unwrap_or_default();
        // pictures as app-server `localImage` items: Codex reads the saved copy itself
        let mut input: Vec<Value> = images.iter().map(|p| json!({"type": "localImage", "path": p.path})).collect();
        if !text.is_empty() || input.is_empty() {
            input.push(json!({"type": "text", "text": text}));
        }
        // a skill named as `$name` goes with it as Codex's own skill input, as its TUI sends it
        for w in text.split_whitespace() {
            if let Some(path) = w.strip_prefix('$').and_then(|n| self.skills.get(n).map(|p| (n, p))) {
                input.push(json!({"type": "skill", "name": path.0, "path": path.1}));
            }
        }
        let mut p = json!({"threadId": thread, "input": input});
        if let Some(m) = &self.model {
            p["model"] = Value::String(m.clone());
        }
        if let Some((policy, sandbox)) = self.mode {
            p["approvalPolicy"] = Value::String(policy.into());
            p["sandboxPolicy"] = json!({"type": sandbox});
        }
        if let Some(e) = &self.effort {
            p["effort"] = Value::String(e.clone());
        }
        if !id.is_empty() {
            p["clientUserMessageId"] = Value::String(id.into());
        }
        self.call(st, "turn/start", p);
        if self.waiting.sent.iter().any(|(lid, busy)| *busy && lid == id) {
            self.steers.insert(self.seq, id.to_string());
        }
    }
    fn fail_open(&mut self, st: &mut Step, why: &str) {
        let message = clip(&format!("Codex could not open this conversation. {why}"), 200);
        self.queued.clear();
        self.open_failure = Some(message.clone());
        st.emit(ev("session.error", json!({"kind":"open_failed","message":message})));
        self.waiting.all_dropped(st);
        self.end(st, "error", Some(message));
    }

    fn selected_model(&self) -> &str {
        self.model.as_deref().unwrap_or(&self.model_id)
    }

    fn refresh_model(&mut self, st: &mut Step, had_levels: bool) {
        let model = self.selected_model().to_string();
        let levels = self.efforts.get(&model).cloned().unwrap_or_else(|| json!([]));
        let mut info = json!({"model":self.label(&model)});
        if self.effort.as_ref().is_some_and(|e| !levels.as_array().is_some_and(|l| l.iter().any(|v| v == e))) {
            self.effort = None;
            info["effort"] = json!("");
        }
        st.emit(ev("session.info", info));
        if had_levels || levels.as_array().is_some_and(|l| !l.is_empty()) {
            st.emit(ev("session.efforts", json!({"levels":levels})));
        }
    }
    /// The effort levels of `model`, as model/list gave them.
    fn efforts_event(&self, model: &str) -> Option<Event> {
        self.efforts.get(model).filter(|l| l.as_array().is_some_and(|a| !a.is_empty())).map(|l| ev("session.efforts", json!({"levels": l})))
    }
    fn label(&self, model: &str) -> String {
        self.labels.get(model).cloned().unwrap_or_else(|| model.to_string())
    }
    /// Codex named the running turn: a Stop pressed before that interrupts it now.
    fn named(&mut self, st: &mut Step, turn: &str) {
        self.turn_id = Some(turn.into());
        if self.turns.last().map(String::as_str) != Some(turn) {
            self.turns.push(turn.into());
            if self.turns.len() == 1 {
                st.emit(ev("session.info", json!({"rewind": true})));
            }
        }
        if std::mem::take(&mut self.stop_asked) && self.turn {
            let thread = self.thread.clone().unwrap_or_default();
            self.stop_turn(st, thread, turn);
        }
    }
    fn end(&mut self, st: &mut Step, outcome: &str, error: Option<String>) {
        self.stop_asked = false;
        self.stopping = None;
        self.changes.retain(|(th, _), _| self.helpers.subs.get(th).is_some_and(|s| !s.ended));
        if self.turn {
            self.turn = false;
            self.turn_id = None;
            // approvals die with the turn, except a sub-agent's that still runs (its ask follows it, as Claude Code's
            // background subagents' do); a question asked in a message is answered with the next turn
            let open = self.helpers.open();
            let keep: Vec<String> = self.ask_helpers.iter().filter(|(_, t)| open.contains(t)).map(|(r, _)| r.clone()).collect();
            self.pending.retain(|r, a| matches!(a, CodexAsk::Message(_)) || keep.contains(r));
            self.ask_helpers.retain(|r, _| keep.contains(r));
            let mut f = json!({"outcome": outcome});
            if let Some(e) = error.filter(|e| !e.is_empty()) {
                f["error"] = Value::String(e);
            }
            // A completed turn cannot confirm a later message. Keep the RPC id until a receipt or refusal.
            let waiting = std::mem::take(&mut self.waiting.sent);
            for (id, busy) in waiting {
                if !busy || id.is_empty() { continue; }
                if outcome == "interrupted" {
                    st.emit(ev("message.dropped", json!({"id":id})));
                } else {
                    if let Some((n, _)) = self.steers.iter().find(|(_, lid)| **lid == id) {
                        self.calls.insert(*n, "closed/input");
                    }
                    st.emit(ev("message.unconfirmed", json!({"id":id})));
                }
            }
            self.calls.retain(|_, method| !matches!(*method, "turn/start" | "turn/steer" | "turn/interrupt"));
            self.steers.retain(|n, _| self.calls.contains_key(n));
            st.emit(ev("turn.end", f));
        }
    }
    fn accepts_request(&self, p: &Value) -> bool {
        let thread = s(p, "threadId");
        let turn = s(p, "turnId");
        if thread.is_empty() || turn.is_empty() { return false; }
        if self.thread.as_ref() == Some(&thread) {
            self.turn && !self.stop_asked && self.stopping.is_none() && self.turn_id.as_ref() == Some(&turn)
        } else {
            self.helpers.subs.get(&thread).is_some_and(|sub| !sub.ended)
                && self.helper_turns.get(&thread).is_none_or(|t| t == &turn)
        }
    }

    fn expire_request(&mut self, step: &mut Step, key: &str) {
        self.ask_helpers.remove(key);
        if self.pending.remove(key).is_some() {
            step.emit(ev("prompt.expired", json!({"request_id":key,"reason":"cancelled"})));
        }
    }

    fn expire_helper(&mut self, step: &mut Step, thread: &str) {
        let keys: Vec<_> = self.ask_helpers.iter().filter(|(_, t)| t.as_str() == thread).map(|(key, _)| key.clone()).collect();
        for key in keys { self.expire_request(step, &key); }
        self.helper_turns.remove(thread);
    }

    fn stop_turn(&mut self, step: &mut Step, thread: String, turn: &str) {
        if self.stopping.is_some() { return; }
        self.call(step, "turn/interrupt", json!({"threadId":thread,"turnId":turn}));
        self.stopping = Some(self.seq);
        let keys: Vec<_> = self.pending.keys().filter(|r| !self.ask_helpers.contains_key(*r)).cloned().collect();
        for key in keys { self.expire_request(step, &key); }
    }

    /// The shorter command summary is only for progress rows. Preserve the actual shell text,
    /// network destination and any extra access on the card that authorizes it.
    fn approval(&mut self, key: &str, rpc_id: Value, p: &Value, file: bool, step: &mut Step) {
        let Some(options) = CodexDecisions::offered(p) else {
            step.out(json!({"id":rpc_id,"error":{"code":-32602,"message":"no supported refusal"}}));
            return;
        };
        let cwd = p["cwd"].as_str().filter(|dir| !dir.is_empty()).unwrap_or(&self.cwd);
        let network = !file && !p["networkApprovalContext"].is_null();
        let (title, mut command) = if file {
            let paths = self.changes.get(&(s(p,"threadId"),s(p,"itemId"))).cloned().unwrap_or_default();
            let title = if paths.is_empty() { "Allow Codex to change files?".to_string() } else { format!("Allow Codex to change {paths}?") };
            (title, s(p, "grantRoot"))
        } else if network {
            let scope = &p["networkApprovalContext"];
            let host = s(scope, "host");
            let protocol = s(scope, "protocol");
            let target = if host.trim().is_empty() || protocol.trim().is_empty() || !visible_decision(&host) || !visible_decision(&protocol) {
                String::new()
            } else {
                let port = scope["port"].as_u64().map(|n| format!(":{n}")).unwrap_or_default();
                format!("{protocol}://{host}{port}")
            };
            ("Allow network access?".into(), target)
        } else {
            let reason = s(p, "reason");
            (if reason.is_empty() { "Run this command?".to_string() } else { reason }, s(p, "command"))
        };
        if !self.accepts_request(p) || !visible_decision(&title) || !visible_decision(cwd)
            || (!file && command.trim().is_empty()) || !visible_decision(&command)
            || (!options.once && !options.session) {
            step.out(json!({"id":rpc_id,"result":{"decision":options.deny}}));
            return;
        }
        if !p["additionalPermissions"].is_null() {
            command.push_str(&format!("\nadditionalPermissions: {}",p["additionalPermissions"]));
            if !visible_decision(&command) {
                step.out(json!({"id":rpc_id,"result":{"decision":options.deny}}));
                return;
            }
        }
        let choices: Vec<_> = CHOICES.iter().filter(|c| options.decision(c).is_some()).collect();
        let mut fields = json!({"request_id":key,"title":title,"command":command,"choices":choices});
        if network { fields["network"] = Value::Bool(true); }
        if options.deny == "cancel" { fields["deny_stops_turn"] = Value::Bool(true); }
        step.emit(ev("approval.request", with_cwd(fields, cwd)));
        self.pending.insert(key.to_string(), CodexAsk::Approval(rpc_id, options));
    }

    /// The command an item runs, as the person would type it.
    fn command_of(p: &Value) -> String {
        let raw = s(p, "command");
        let un = unwrap_shell(&raw);
        if un != raw.trim() || raw.is_empty() {
            if !un.is_empty() {
                return un;
            }
        }
        // a single parsed action names the command without its wrapper
        match p.get("commandActions").and_then(Value::as_array) {
            Some(a) if a.len() == 1 && !s(&a[0], "command").is_empty() => s(&a[0], "command"),
            _ => raw,
        }
    }
    /// A sub-agent's thread: one Codex named as a sub-agent (`subAgentActivity`), or one whose turn belongs to
    /// another turn (`rootTurnId`). Any other thread id is the session's own.
    fn is_helper(&self, thread: &str) -> bool {
        self.helpers.has(thread)
    }
    /// A turn of another thread that belongs to a running turn (a sub-agent of a sub-agent, or one Codex did not
    /// announce): registered as a sub-agent.
    fn adopt(&mut self, thread: &str, method: &str, p: &Value) {
        if thread.is_empty() || self.is_helper(thread) || self.thread.as_deref() == Some(thread) || !method.starts_with("turn/") {
            return;
        }
        let t = &p["turn"];
        let root = s(t, "rootTurnId");
        if !root.is_empty() && root != s(t, "id") {
            self.helper(thread, "", "");
        }
    }
    /// The sub-agent of `thread`, registered on first sight in the fan-out of the person's running turn
    /// ("/root/read_first_line" -> "read first line"). Codex streams no task text for it: its goal stays empty.
    fn helper(&mut self, thread: &str, path: &str, model: &str) -> &mut Sub {
        let delegation = format!("codex-{}", self.turn_id.clone().unwrap_or_default());
        let name = path.rsplit('/').next().unwrap_or("").replace('_', " ");
        self.helpers.add(thread, &delegation, &name, "", model)
    }
    /// `subAgentActivity` (on the session's thread, or a sub-agent's for a nested one): one started or ended.
    fn helper_activity(&mut self, st: &mut Step, item: &Value, done: bool) {
        let thread = s(item, "agentThreadId");
        if thread.is_empty() || self.thread.as_deref() == Some(thread.as_str()) {
            return;
        }
        self.helper(&thread, &s(item, "agentPath"), &s(item, "model"));
        match (s(item, "kind").as_str(), done) {
            ("started", false) => st.events.extend(self.helpers.event(&thread, "running", json!({}))),
            // its thread's own turn/completed normally says so first, with its time
            ("completed", true) => {
                self.expire_helper(st, &thread);
                self.helpers.end(st, &thread, "done", "", None)
            }
            _ => {}
        }
    }
    /// A line of a sub-agent's own thread: its steps and its end. Its text is held as its answer, never shown as
    /// Codex's; its deltas, reasoning and warnings are dropped.
    fn on_helper_line(&mut self, st: &mut Step, thread: &str, method: &str, p: &Value) {
        let item = p.get("item").cloned().unwrap_or(Value::Null);
        match method {
            "turn/started" => {
                let turn = s(&p["turn"],"id");
                if self.helper_turns.get(thread).is_some_and(|old| *old != turn) {
                    self.expire_helper(st, thread);
                }
                self.helper_turns.insert(thread.to_string(), turn);
            }
            "item/started" => {
                if s(&item, "type") == "subAgentActivity" {
                    return self.helper_activity(st, &item, false);
                }
                if let Some((tool, step)) = self.item_step(&thread, &item) {
                    // its file change carries the patch, as the session's own does: the step opens to it
                    let files = if s(&item, "type") == "fileChange" { codex_diff(&item, &self.cwd) } else { vec![] };
                    if files.is_empty() {
                        self.helpers.step(st, thread, &tool, &step);
                    } else {
                        self.helpers.edit(st, thread, &step, files);
                    }
                }
            }
            "item/completed" => match s(&item, "type").as_str() {
                // what the change finally was (it may differ from what it asked)
                "fileChange" => {
                    let files = codex_diff(&item, &self.cwd);
                    if !files.is_empty() {
                        let step = self.file_changes(&item);
                        self.helpers.edit(st, thread, &step, files);
                    }
                }
                "agentMessage" => {
                    let t = s(&item, "text");
                    if !t.trim().is_empty() {
                        self.helper(thread, "", "").text = t;
                    }
                }
                "subAgentActivity" => self.helper_activity(st, &item, true),
                _ => {}
            },
            "turn/completed" => {
                let t = &p["turn"];
                if self.helper_turns.get(thread).is_some_and(|id| *id != s(t,"id")) { return; }
                self.expire_helper(st, thread);
                let secs = t.get("durationMs").and_then(Value::as_u64).map(|ms| ms as f64 / 1000.0);
                match s(t, "status").as_str() {
                    "interrupted" => self.helpers.end(st, thread, "cancelled", "", secs),
                    "failed" => {
                        let e = t.get("error").map(|e| s(e, "message")).unwrap_or_default();
                        self.helpers.end(st, thread, "failed", if e.is_empty() { "failed" } else { &e }, secs)
                    }
                    _ => self.helpers.end(st, thread, "done", "", secs),
                }
            }
            _ => {}
        }
    }
    /// The step an item runs, as (tool kind, detail), for the items omher shows as steps.
    fn item_step(&mut self, thread: &str, item: &Value) -> Option<(String, String)> {
        let iid = s(item, "id");
        Some(match s(item, "type").as_str() {
            "commandExecution" => ("terminal".into(), clip(&Codex::command_of(item), 160)),
            "fileChange" => {
                let detail = self.file_changes(item);
                let paths: Vec<String> = item.get("changes").and_then(Value::as_array).into_iter().flatten().map(|c| rel(&s(c, "path"), &self.cwd)).filter(|p| !p.is_empty()).collect();
                self.changes.insert((thread.to_string(),iid), paths.join(", "));
                ("patch".into(), detail)
            }
            "mcpToolCall" => (s(item, "tool"), format!("{}.{}", s(item, "server"), s(item, "tool"))),
            "dynamicToolCall" => (tool_kind(&s(item, "tool")).to_string(), tool_detail(&item["arguments"])),
            "webSearch" => ("web_search".into(), s(item, "query")),
            "imageView" => ("read_file".into(), rel(&s(item, "path"), &self.cwd)),
            "sleep" => {
                let secs = item.get("durationMs").and_then(Value::as_u64).unwrap_or(0) / 1000;
                ("Waiting".into(), if secs > 0 { format!("{secs}s") } else { String::new() })
            }
            _ => return None,
        })
    }
    fn file_changes(&self, item: &Value) -> String {
        let files: Vec<(String, u64, u64)> = item
            .get("changes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|c| !s(c, "path").is_empty())
            .map(|c| {
                let diff = s(c, "diff");
                let (a, d) = match c.get("kind").map(|k| s(k, "type")).as_deref() {
                    Some("add") => (lines_of(&diff), 0),
                    Some("delete") => (0, lines_of(&diff)),
                    _ => unified_counts(&diff),
                };
                (rel(&s(c, "path"), &self.cwd), a, d)
            })
            .collect();
        edit_detail(&files)
    }
}

impl Adapter for Codex {
    fn pending(&self, request: &str) -> bool {
        self.pending.contains_key(request)
    }

    fn opening(&self) -> bool {
        self.thread.is_none() && self.calls.values().any(|m| matches!(*m, "initialize" | "thread/start" | "thread/resume"))
    }

    fn name(&self) -> &str {
        "Codex"
    }

    fn start(&mut self) -> Step {
        let mut st = Step::default();
        self.call(&mut st, "initialize", json!({"clientInfo": {"name": "omher", "title": "omher", "version": env!("CARGO_PKG_VERSION")}, "capabilities": {"experimentalApi": false}}));
        st
    }

    fn in_turn(&self) -> bool {
        self.turn
    }

    fn on_line(&mut self, line: &str) -> Step {
        let mut st = Step::default();
        let Ok(v) = serde_json::from_str::<Value>(line) else { return st };
        let method = s(&v, "method");
        let id = v.get("id").cloned();
        if self.open_failure.is_some() {
            return st;
        }
        // a response to one of our calls
        if method.is_empty() {
            let Some(n) = id.as_ref().and_then(Value::as_u64) else { return st };
            let Some(what) = self.calls.remove(&n) else { return st };
            if what == "closed/input" {
                if let Some(id) = self.steers.remove(&n) {
                    if v.get("error").is_some() {
                        st.emit(ev("message.dropped", json!({"id":id})));
                    } else if v["result"]["turnId"].is_string() || v["result"]["turn"]["id"].is_string() {
                        st.emit(ev("message.taken", json!({"id":id})));
                    }
                }
                return st;
            }
            if let Some(err) = v.get("error") {
                let msg = s(err, "message");
                if matches!(what, "initialize" | "thread/start" | "thread/resume") {
                    self.fail_open(&mut st, &msg);
                } else if what == "thread/revert" {
                    st.emit(ev("session.error", json!({"message": clip(&format!("Not taken back: {msg}"), 200)})));
                } else if what == "turn/start" {
                    if let Some(id) = self.steers.remove(&n) {
                        self.waiting.refused(&mut st, &id);
                    } else {
                        self.end(&mut st, "error", Some(clip(&msg, 200)));
                    }
                } else if what == "turn/steer" {
                    // the turn ended or moved on first: the message never reached it, and says so
                    if let Some(id) = self.steers.remove(&n) {
                        self.waiting.refused(&mut st, &id);
                    }
                    st.emit(ev("status", json!({"text": clip(&format!("Codex did not take the steer: {msg}"), 160)})));
                } else if what == "turn/interrupt" && self.turn && self.stopping == Some(n) {
                    self.stopping = None;
                    // a refused Stop says so where the person looks: the running turn's line
                    st.emit(ev("status", json!({"text": clip(&format!("Codex did not stop: {msg}"), 160)})));
                } else {
                    st.emit(ev("session.error", json!({"message": format!("{what}: {msg}")})));
                }
                return st;
            }
            let r = &v["result"];
            match what {
                "initialize" => {
                    if !r.is_object() {
                        self.fail_open(&mut st, "Missing handshake.");
                        return st;
                    }
                    st.out(json!({"method": "initialized"}));
                    match self.resume.clone() {
                        Some(thread) => self.call(&mut st, "thread/resume", json!({"threadId": thread})),
                        None => {
                            let cwd = self.cwd.clone();
                            self.call(&mut st, "thread/start", json!({"cwd": cwd}))
                        }
                    }
                    self.call(&mut st, "model/list", json!({}));
                    let cwd = self.cwd.clone();
                    self.call(&mut st, "skills/list", json!({"cwds": [cwd]}));
                }
                "thread/start" | "thread/resume" => {
                    let Some(thread) = r["thread"]["id"].as_str().filter(|id| !id.trim().is_empty()) else {
                        self.fail_open(&mut st, "Missing conversation id.");
                        return st;
                    };
                    if self.resume.as_ref().is_some_and(|expected| expected != thread) {
                        self.fail_open(&mut st, "Unexpected conversation id.");
                        return st;
                    }
                    self.thread = Some(thread.to_string());
                    self.model_id = s(r, "model");
                    let mut f = json!({"agent_session": self.thread.clone().unwrap_or_default(), "model": self.label(self.selected_model())});
                    let policy = s(r, "approvalPolicy");
                    let sandbox = r.get("sandbox").map(|x| s(x, "type")).unwrap_or_default();
                    // the thread's own mode when it is one of ours; any other (Codex's config) shows as the agent's
                    f["mode"] = Value::String(codex_mode_of(&policy, &sandbox).unwrap_or("").into());
                    if !policy.is_empty() {
                        f["approval"] = Value::String(policy);
                    }
                    if !sandbox.is_empty() {
                        f["sandbox"] = Value::String(sandbox);
                    }
                    let effort = s(r, "reasoningEffort");
                    if self.model.is_none() && !effort.is_empty() {
                        f["effort"] = Value::String(effort);
                    }
                    // a resumed thread carries the name Codex (or the person) gave it
                    let name = title_of(&s(&r["thread"], "name"));
                    if !name.is_empty() {
                        f["title"] = Value::String(name);
                    }
                    st.emit(ev("session.info", f));
                    if let Some(e) = self.efforts_event(self.selected_model()) {
                        st.emit(e);
                    }
                    for (text, images, id) in std::mem::take(&mut self.queued) {
                        self.turn_start(&mut st, text, &images, &id);
                    }
                }
                "turn/start" => {
                    if let Some(t) = r["turn"].get("id").and_then(Value::as_str) {
                        if let Some(id) = self.steers.remove(&n) {
                            self.waiting.take_id(&mut st, &id);
                        } else if self.turn && self.turn_id.as_deref().is_none_or(|id| id == t) {
                            self.named(&mut st, t);
                        }
                    }
                }
                // the thread is back to before the person's last turn (its files stay as they are)
                // the steer was taken: its request is done (the message's own userMessage item says so)
                "turn/steer" => {
                    if self.turn_id.is_some() && r["turnId"].as_str() == self.turn_id.as_deref() {
                        if let Some(id) = self.steers.remove(&n) {
                            self.waiting.take_id(&mut st, &id);
                        }
                    }
                }
                "thread/revert" => {
                    self.turns.pop();
                    st.emit(ev("rewound", json!({})));
                    st.emit(ev("session.info", json!({"rewind": !self.turns.is_empty()})));
                }
                "model/list" => {
                    let had_levels = self.efforts_event(self.selected_model()).is_some();
                    self.efforts.clear();
                    self.labels.clear();
                    let list: Vec<&Value> = r.get("data").and_then(Value::as_array).into_iter().flatten().filter(|m| !m.get("hidden").and_then(Value::as_bool).unwrap_or(false)).collect();
                    for m in &list {
                        let label = s(m, "displayName");
                        if !label.is_empty() {
                            self.labels.insert(s(m, "model"), label);
                        }
                    }
                    for m in &list {
                        let levels: Vec<Value> = m.get("supportedReasoningEfforts").and_then(Value::as_array).into_iter().flatten().map(|e| Value::String(s(e, "reasoningEffort"))).filter(|e| e != "").collect();
                        self.efforts.insert(s(m, "model"), Value::Array(levels));
                    }
                    let options: Vec<Value> = list.iter().map(|m| json!({"id": s(m, "model"), "label": s(m, "displayName"), "detail": s(m, "description")})).collect();
                    st.emit(ev("session.models", json!({"options": options})));
                    if !self.selected_model().is_empty() {
                        self.refresh_model(&mut st, had_levels);
                    }
                }
                "skills/list" => {
                    // Codex's skills, typed as `$name`
                    let mut commands = Vec::new();
                    for sk in r.get("data").and_then(Value::as_array).into_iter().flatten().flat_map(|d| d.get("skills").and_then(Value::as_array).into_iter().flatten()) {
                        let name = s(sk, "name");
                        if name.is_empty() || sk.get("enabled").and_then(Value::as_bool) == Some(false) || self.skills.contains_key(&name) {
                            continue;
                        }
                        self.skills.insert(name.clone(), s(sk, "path"));
                        let d = if s(sk, "shortDescription").is_empty() { s(sk, "description") } else { s(sk, "shortDescription") };
                        commands.push(command_entry(&name, &d, "", "skill", "$"));
                    }
                    if !commands.is_empty() {
                        st.emit(ev("session.commands", json!({"commands": commands})));
                    }
                }
                _ => {}
            }
            return st;
        }
        let p = v.get("params").cloned().unwrap_or(Value::Null);
        // a request from the server (approvals, questions); anything we do not handle is answered with an error
        let thread = s(&p, "threadId");
        if let Some(rpc_id) = id {
            let key = format!("codex-{}", rpc_id);
            if self.pending.contains_key(&key) {
                self.expire_request(&mut st, &key);
                st.out(json!({"id":rpc_id,"error":{"code":-32600,"message":"request id already pending"}}));
                return st;
            }
            let n = st.events.len();
            match method.as_str() {
                "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                    self.approval(&key, rpc_id, &p, method == "item/fileChange/requestApproval", &mut st);
                }
                "item/tool/requestUserInput" => {
                    let mut qids = Vec::new();
                    let mut qs = Vec::new();
                    for q in p.get("questions").and_then(Value::as_array).into_iter().flatten() {
                        let choices: Vec<String> = q.get("options").and_then(Value::as_array).into_iter().flatten().map(|o| s(o, "label")).filter(|l| !l.is_empty()).collect();
                        let text = if s(q, "question").is_empty() { s(q, "header") } else { s(q, "question") };
                        qids.push(s(q, "id"));
                        qs.push((s(q, "id"), text, choices, false));
                    }
                    let mut unique = std::collections::HashSet::new();
                    if !self.accepts_request(&p) || qs.is_empty() || qids.iter().any(|id| id.trim().is_empty() || !unique.insert(id)) {
                        st.out(json!({"id": rpc_id, "result": {"answers": {}}}));
                    } else {
                        self.pending.insert(key.clone(), CodexAsk::Input(rpc_id, qids));
                        st.emit(clarify_event(&key, &qs));
                    }
                }
                _ => st.out(json!({"id": rpc_id, "error": {"code": -32601, "message": "not supported by omher"}})),
            }
            // asked inside a sub-agent: the card says which one
            if self.pending.contains_key(&key) && self.is_helper(&thread) {
                let name = self.helper(&thread, "", "").name.clone();
                tag_asks(&mut st, n, &thread, &name);
                self.ask_helpers.insert(key, thread.clone());
            }
            return st;
        }
        self.adopt(&thread, &method, &p);
        if self.is_helper(&thread) && method != "serverRequest/resolved" {
            self.on_helper_line(&mut st, &thread, &method, &p);
            return st;
        }
        if !thread.is_empty() && self.thread.as_ref() != Some(&thread) && method != "serverRequest/resolved" {
            return st;
        }
        if matches!(method.as_str(), "turn/started" | "turn/completed") &&
            self.turn_id.as_ref().is_some_and(|id| p["turn"]["id"].as_str().is_some_and(|t| t != id)) {
            return st;
        }
        let item = p.get("item").cloned().unwrap_or(Value::Null);
        match method.as_str() {
            // the thread got a name (Codex's own, or a rename elsewhere): the session takes it
            "thread/name/updated" if self.thread.as_deref() == Some(s(&p, "threadId").as_str()) => {
                let t = title_of(&s(&p, "threadName"));
                if !t.is_empty() {
                    st.emit(ev("session.info", json!({"title": t})));
                }
            }
            "turn/started" => {
                if !self.turn {
                    self.turn = true;
                    st.emit(ev("turn.start", json!({})));
                }
                if let Some(t) = p["turn"].get("id").and_then(Value::as_str) {
                    self.named(&mut st, t);
                }
            }
            // how full the context is, as Codex counts it (the last request's tokens against the model's window)
            "thread/tokenUsage/updated" => {
                let u = &p["tokenUsage"];
                if let (Some(used), Some(max)) = (u["last"].get("totalTokens").and_then(Value::as_u64), u.get("modelContextWindow").and_then(Value::as_u64).filter(|m| *m > 0)) {
                    st.emit(ev("session.usage", json!({"used": used, "max": max})));
                }
            }
            "item/agentMessage/delta" => {
                let t = s(&p, "delta");
                if !t.is_empty() {
                    st.emit(ev("delta", json!({"text": t})));
                }
            }
            // its reasoning: the summary when Codex writes one, else the raw text
            "item/reasoning/summaryTextDelta" => {
                self.summarized.insert(s(&p, "itemId"));
                st.emit(thinking_event(&s(&p, "delta")));
            }
            "item/reasoning/summaryPartAdded" => st.emit(thinking_event("\n\n")),
            "item/reasoning/textDelta" => {
                let t = if self.summarized.contains(&s(&p, "itemId")) { String::new() } else { s(&p, "delta") };
                st.emit(thinking_event(&t));
            }
            // its plan: the whole list each time, one checklist that changes in place
            "turn/plan/updated" if self.turn => {
                let items: Vec<(String, String)> = p
                    .get("plan")
                    .and_then(Value::as_array)
                    .into_iter()
                    .flatten()
                    .map(|x| {
                        let st = match s(x, "status").as_str() {
                            "inProgress" => "in_progress",
                            "completed" => "completed",
                            _ => "pending",
                        };
                        (s(x, "step"), st.to_string())
                    })
                    .collect();
                st.emit(plan_event(&items));
            }
            // a file change's patch moved before it ran (Codex reworked it): the diff view follows
            "item/fileChange/patchUpdated" => {
                let files = codex_diff(&json!({"changes": p.get("changes").cloned().unwrap_or(Value::Null)}), &self.cwd);
                if !files.is_empty() {
                    st.emit(ev("tool.diff", json!({"tool_id": s(&p, "itemId"), "files": files})));
                }
            }
            "item/started" => {
                match s(&item, "type").as_str() {
                    // Codex recorded a message the person sent (our id as its clientId)
                    "userMessage" => {
                        let cid = s(&item, "clientId");
                        if !cid.is_empty() {
                            self.waiting.take_id(&mut st, &cid);
                            let late = self.steers.iter().find(|(n, id)| **id == cid && self.calls.get(n) == Some(&"closed/input")).map(|(n, _)| *n);
                            if let Some(n) = late {
                                self.calls.remove(&n);
                                self.steers.remove(&n);
                                st.emit(ev("message.taken", json!({"id":cid})));
                            }
                        }
                    }
                    "subAgentActivity" => self.helper_activity(&mut st, &item, false),
                    _ => {
                        if let Some((name, detail)) = self.item_step(&thread, &item) {
                            st.emit(ev("tool.start", json!({"tool_id": s(&item, "id"), "name": name, "detail": detail})));
                            // a file change carries its patch: the diff view shows it
                            if s(&item, "type") == "fileChange" {
                                let files = codex_diff(&item, &self.cwd);
                                if !files.is_empty() {
                                    st.emit(ev("tool.diff", json!({"tool_id": s(&item, "id"), "files": files})));
                                }
                            }
                        }
                    }
                }
            }
            "item/completed" => {
                let iid = s(&item, "id");
                match s(&item, "type").as_str() {
                    "subAgentActivity" => self.helper_activity(&mut st, &item, true),
                    "agentMessage" => {
                        // a question in the message: a question card instead of the bubble
                        let qs: Vec<(String, String, Vec<String>, bool)> = item
                            .get("questions")
                            .and_then(Value::as_array)
                            .into_iter()
                            .flatten()
                            .enumerate()
                            .map(|(i, q)| {
                                let choices = q.get("options").and_then(Value::as_array).into_iter().flatten().filter_map(|o| o.as_str().map(String::from)).collect();
                                (format!("q{}", i + 1), s(q, "title"), choices, false)
                            })
                            .filter(|q| !q.1.is_empty())
                            .collect();
                        if !qs.is_empty() {
                            let questions = qs.iter().map(|(qid, title, _, _)| (qid.clone(), title.clone())).collect();
                            self.pending.insert(iid.clone(), CodexAsk::Message(questions));
                            st.emit(clarify_event(&iid, &qs));
                            return st;
                        }
                        let t = s(&item, "text");
                        if !t.trim().is_empty() {
                            st.emit(ev("message", json!({"id": iid, "text": t})));
                        }
                    }
                    "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" | "webSearch" | "imageView" | "sleep" => {
                        // what the change finally was (it may differ from what it asked)
                        if s(&item, "type") == "fileChange" {
                            let files = codex_diff(&item, &self.cwd);
                            if !files.is_empty() {
                                st.emit(ev("tool.diff", json!({"tool_id": iid, "files": files})));
                            }
                        }
                        let status = s(&item, "status");
                        let ok = !matches!(status.as_str(), "failed" | "declined");
                        st.emit(ev("tool.end", json!({"tool_id": iid, "name": "", "ok": ok, "ms": item.get("durationMs").and_then(Value::as_u64).unwrap_or(0)})));
                    }
                    _ => {}
                }
            }
            // a request we were asked is no longer open (Stop, or answered elsewhere)
            "serverRequest/resolved" => {
                let key = format!("codex-{}", p.get("requestId").cloned().unwrap_or(Value::Null));
                if self.ask_helpers.get(&key).or(self.thread.as_ref()) == Some(&thread) {
                    self.expire_request(&mut st, &key);
                }
            }
            "turn/completed" => {
                let t = &p["turn"];
                match s(t, "status").as_str() {
                    "interrupted" => self.end(&mut st, "interrupted", None),
                    "failed" => {
                        let e = t.get("error").map(|e| s(e, "message")).unwrap_or_default();
                        let e = if self.unauthorized || e.contains("401 Unauthorized") { CODEX_SIGNED_OUT.to_string() } else { clip(&e, 200) };
                        self.end(&mut st, "error", Some(e));
                    }
                    _ => self.end(&mut st, "done", None),
                }
                self.unauthorized = false;
            }
            "error" => {
                let e = &p["error"];
                let info = e.get("codexErrorInfo").cloned().unwrap_or(Value::Null);
                if info.to_string().contains("\"httpStatusCode\":401") {
                    self.unauthorized = true;
                }
                // a status shows only while a turn runs; outside one an error is a note under the chat
                if p.get("willRetry").and_then(Value::as_bool).unwrap_or(false) {
                    // "Reconnecting... 2/5": say it on the progress line instead of a silent wait
                    if self.turn {
                        st.emit(ev("status", json!({"text": clip(&s(e, "message"), 120)})));
                    }
                } else if !self.unauthorized {
                    let text = clip(&format!("Error: {}", s(e, "message")), 160);
                    st.emit(if self.turn { ev("status", json!({"text": text})) } else { ev("session.error", json!({"message": text})) });
                }
            }
            _ => {}
        }
        st
    }

    fn on_input(&mut self, input: Input) -> Result<Step, String> {
        let mut st = Step::default();
        match input {
            Input::Send { text, images, id } => {
                if let Some(why) = &self.open_failure { return Err(why.clone()); }
                // a message sent while a turn runs joins it once Codex records it
                self.waiting.push(&mut st, id.clone(), self.turn);
                if !self.turn {
                    self.turn = true;
                    st.emit(ev("turn.start", json!({})));
                }
                if self.thread.is_none() {
                    self.queued.push((text, images, id));
                } else {
                    self.turn_start(&mut st, text, &images, &id);
                }
            }
            Input::Interrupt => match (self.thread.clone(), self.turn_id.clone()) {
                (Some(thread), Some(turn)) => self.stop_turn(&mut st, thread, &turn),
                _ if !self.turn => return Err("nothing is running".into()),
                // the message still waits for the thread: it is never sent
                (None, _) => {
                    self.queued.clear();
                    self.waiting.all_dropped(&mut st);
                    self.end(&mut st, "interrupted", None);
                }
                // sent, but Codex has not named the turn yet
                (Some(_), None) => self.stop_asked = true,
            },
            Input::Approve { request_id, choice } => {
                let Some(CodexAsk::Approval(rpc_id, options)) = self.pending.get(&request_id) else {
                    return Err("no such approval".into());
                };
                let decision = options.decision(&choice).ok_or("choice not offered")?;
                let rpc_id = rpc_id.clone();
                self.pending.remove(&request_id);
                self.ask_helpers.remove(&request_id);
                st.out(json!({"id": rpc_id, "result": {"decision": decision}}));
            }
            Input::Clarify { request_id, answer } => match self.pending.remove(&request_id) {
                Some(CodexAsk::Input(rpc_id, qids)) => {
                    let mut answers = Map::new();
                    self.ask_helpers.remove(&request_id);
                    for (i, qid) in qids.into_iter().enumerate() {
                        let list: Vec<&str> = literal_answer(&answer, &qid, i).into_iter().collect();
                        answers.insert(qid, json!({"answers": list}));
                    }
                    st.out(json!({"id": rpc_id, "result": {"answers": answers}}));
                }
                Some(CodexAsk::Message(questions)) => {
                    let text = questions.iter().enumerate().filter_map(|(i, (qid, question))| {
                        let value = literal_answer(&answer, qid, i)?;
                        Some(if questions.len() == 1 { value.to_string() } else { format!("{question}\n{value}") })
                    }).collect::<Vec<_>>().join("\n\n");
                    if text.is_empty() {
                        self.pending.insert(request_id, CodexAsk::Message(questions));
                        return Err("no answer".into());
                    }
                    let thread = self.thread.clone().unwrap_or_default();
                    match self.turn_id.clone() {
                        // the turn is still waiting for the answer: steer it
                        Some(turn) if self.turn => self.call(&mut st, "turn/steer", json!({"threadId": thread, "input": [{"type": "text", "text": text}], "expectedTurnId": turn})),
                        _ => {
                            if !self.turn {
                                self.turn = true;
                                st.emit(ev("turn.start", json!({})));
                            }
                            self.turn_start(&mut st, text, &[], "");
                        }
                    }
                }
                Some(other) => {
                    self.pending.insert(request_id, other);
                    return Err("not a question".into());
                }
                None => return Err("no such question".into()),
            },
            // app-server's own steer: the text joins the running turn (`expectedTurnId` must be the active turn)
            Input::Steer { id, text } => match (self.thread.clone(), self.turn_id.clone()) {
                (Some(thread), Some(turn)) if self.turn => {
                    self.waiting.steer(id.clone());
                    let mut p = json!({"threadId": thread, "input": [{"type": "text", "text": text}], "expectedTurnId": turn});
                    if !id.is_empty() {
                        p["clientUserMessageId"] = Value::String(id.clone());
                    }
                    self.call(&mut st, "turn/steer", p);
                    self.steers.insert(self.seq, id);
                }
                _ => return Err("nothing is running to steer".into()),
            },
            Input::Model { model } => {
                // app-server takes the model per turn; the next turn uses it
                let had_levels = self.efforts_event(self.selected_model()).is_some();
                self.model = Some(model);
                self.refresh_model(&mut st, had_levels);
            }
            // per turn as well: approval policy and sandbox go with the next turn/start (and Codex keeps them)
            Input::Mode { mode } => {
                let m = codex_mode(&mode).ok_or_else(|| format!("not a mode omher offers: {mode}"))?;
                self.mode = Some(m);
                st.emit(ev("session.info", json!({"mode": mode})));
            }
            // Codex's own revert: the thread goes back to before the person's last turn
            Input::Rewind => {
                if self.turn {
                    return Err("wait until the turn ends".into());
                }
                let (Some(thread), Some(turn)) = (self.thread.clone(), self.turns.last().cloned()) else { return Err("nothing to take back".into()) };
                self.call(&mut st, "thread/revert", json!({"threadId": thread, "beforeTurnId": turn}));
            }
            Input::Effort { effort } => {
                let model = self.model.clone().unwrap_or_else(|| self.model_id.clone());
                let known = self.efforts.get(&model).and_then(Value::as_array).is_some_and(|l| l.iter().any(|e| e == effort.as_str()));
                if !known {
                    return Err(format!("{model} has no effort {effort}"));
                }
                self.effort = Some(effort.clone());
                st.emit(ev("session.info", json!({"effort": effort})));
            }
        }
        Ok(st)
    }
}

// ---------------------------------------------------------------------------------------------
// pi and oh-my-pi (`--mode rpc`)
// ---------------------------------------------------------------------------------------------

/// An open pi / oh-my-pi dialog.
enum PiAsk {
    Confirm,
    /// a tool approval oh-my-pi asks as a `select`: the option label for each answer
    Approve { once: String, session: Option<String>, deny: String },
    Select,
    Input,
}

#[derive(Default)]
pub struct Pi {
    cwd: String,
    label: String,
    seq: u64,
    calls: HashMap<String, &'static str>,
    turn: bool,
    streaming: bool,
    msg: u64,
    last_stop: String,
    last_error: String,
    pending: HashMap<String, PiAsk>,
    /// thinking levels it offers (`get_available_thinking_levels`)
    levels: Vec<String>,
    reads: u64,
    waiting: Waiting,
    /// OmO's subagents (`task` tool), by task id once OmO names them (`st_…`), else `<call id>:<n>`
    subs: Subagents,
    /// OmO's task id -> our subagent id; a `task` call id -> its subagents in order
    task_ids: HashMap<String, String>,
    calls_subs: HashMap<String, Vec<String>>,
    /// background work OmO says is still running (`session_lifecycle.waitingOn.background`)
    background: usize,
    /// OmO's own folder (`~/.omo`): its record of each subagent, read when a `task` result names no answer
    omo_home: Option<PathBuf>,
    /// the conversation OmO reported (`get_state`): a subagent record must belong to it
    session: String,
    /// OmO `todo` calls in flight: their list is the turn's checklist, not a step
    todo_calls: std::collections::HashSet<String>,
    /// OmO ended a run with `failure`: the turn's end waits for what OmO says next, a retry of its own
    /// (`auto_retry_start`) or its last word on it (`auto_retry_end`, or the run settling)
    held: bool,
}

/// oh-my-pi's tool approval as a select (`Allow tool: bash\nCommand: ls -la` with Approve / Approve bash for this
/// session / Deny): the card title, the command and the labels, or `None` for an ordinary select.
fn pi_approval(title: &str, options: &[String]) -> Option<(String, String, PiAsk)> {
    let mut lines = title.lines();
    let tool = lines.next()?.strip_prefix("Allow tool: ")?.trim().to_string();
    let deny = options.iter().find(|o| o.as_str() == "Deny")?.clone();
    let once = options.iter().find(|o| o.as_str() == "Approve" || o.as_str() == "Approve Once")?.clone();
    let session = options.iter().find(|o| **o == format!("Approve {tool} for this session")).cloned();
    let rest: Vec<&str> = lines.collect();
    let field = |k: &str| rest.iter().find_map(|l| l.strip_prefix(k)).map(|x| x.trim().to_string());
    let (title, command) = match tool_kind(&tool) {
        "terminal" => {
            let body = title.split_once('\n')?.1;
            let command = body.strip_prefix("Command: ").or_else(|| body.strip_prefix("Code: ")).unwrap_or(body);
            ("Run this command?".to_string(), command.to_string())
        }
        "patch" => {
            let p = field("Path:").or_else(|| field("File:")).unwrap_or_default();
            (if p.is_empty() || p == "(unknown)" { format!("Allow {tool} to change files?") } else { format!("Allow {tool} to change {p}?") }, String::new())
        }
        _ => (format!("Allow {tool}?"), rest.join("\n")),
    };
    Some((title, command, PiAsk::Approve { once, session, deny }))
}

/// OmO's own folder: `~/.omo`.
fn omo_home_dir() -> Option<PathBuf> {
    crate::user_home().ok().map(|h| h.join(".omo"))
}

/// Seconds since the epoch of an ISO time as OmO writes it (`2026-11-12T15:53:23.423Z`, UTC).
fn iso_secs(t: &str) -> Option<f64> {
    let t = t.strip_suffix('Z')?;
    let (date, time) = t.split_once('T')?;
    let d: Vec<i64> = date.split('-').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    let (hms, frac) = time.split_once('.').unwrap_or((time, "0"));
    let h: Vec<i64> = hms.split(':').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    if d.len() != 3
        || h.len() != 3
        || !(0..=9999).contains(&d[0])
        || !(1..=12).contains(&d[1])
        || !(1..=31).contains(&d[2])
        || !(0..=23).contains(&h[0])
        || !(0..=59).contains(&h[1])
        || !(0..=60).contains(&h[2])
    {
        return None;
    }
    let (y, m) = if d[1] <= 2 { (d[0] - 1, d[1] + 9) } else { (d[0], d[1] - 3) };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * m + 2) / 5 + d[2] - 1;
    let days = era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
    Some((days * 86400 + h[0] * 3600 + h[1] * 60 + h[2]) as f64 + format!("0.{frac}").parse::<f64>().ok()?)
}

/// OmO's todo list as its `todo` result states it (`details.phases[].tasks[] {content, status}`), in order.
fn omo_todo(d: &Value) -> Option<Vec<(String, String)>> {
    let phases = d.get("phases")?.as_array()?;
    Some(
        phases
            .iter()
            .flat_map(|p| p.get("tasks").and_then(Value::as_array).into_iter().flatten())
            .map(|t| {
                let st = match s(t, "status").as_str() {
                    "in_progress" => "in_progress",
                    "completed" => "completed",
                    _ => "pending",
                };
                (s(t, "content"), st.to_string())
            })
            .collect(),
    )
}

impl Pi {
    pub fn new(cwd: &str, label: &str) -> Pi {
        let agent = match label {
            "OmO" => "omo",
            "oh-my-pi" => "omp",
            _ => "pi",
        };
        let omo_home = if agent == "omo" { omo_home_dir() } else { None };
        Pi { cwd: cwd.into(), label: label.into(), subs: Subagents::new(agent), omo_home, ..Pi::default() }
    }
    /// OmO's own record of subagent `task_id` (`st_…`), read-only: the same `senpi-task/tasks/st_*.json` files the
    /// Plans reader reads (BOUNDARY rule 16), under `<omo>/agent/projects/*/` or this session's own folder's `.omo`,
    /// never through a link, and only a record of this session. `None` when there is none or it does not parse.
    fn omo_record(&self, task_id: &str) -> Option<Value> {
        let ok = task_id.len() <= 67 && task_id.strip_prefix("st_").is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-'));
        if !ok || self.session.is_empty() {
            return None;
        }
        let file = format!("{task_id}.json");
        let mut stores: Vec<PathBuf> = vec![];
        let real_dir = |p: &Path| std::fs::symlink_metadata(p).is_ok_and(|m| m.is_dir());
        if !self.cwd.is_empty() {
            let dot = Path::new(&self.cwd).join(".omo");
            if real_dir(&dot) && real_dir(&dot.join("senpi-task")) {
                stores.push(dot.join("senpi-task").join("tasks"));
            }
        }
        if let Some(root) = self.omo_home.as_ref().filter(|h| real_dir(h)).map(|h| h.join("agent"))
            .filter(|agent| real_dir(agent)).map(|agent| agent.join("projects")).filter(|r| real_dir(r)) {
            for e in std::fs::read_dir(&root).into_iter().flatten().flatten() {
                if e.file_type().is_ok_and(|t| t.is_dir()) && real_dir(&e.path().join("senpi-task")) {
                    stores.push(e.path().join("senpi-task").join("tasks"));
                }
            }
        }
        stores.into_iter().filter(|d| real_dir(d)).find_map(|d| {
            let p = d.join(&file);
            let m = std::fs::symlink_metadata(&p).ok()?;
            if !m.is_file() || m.len() > 1 << 20 {
                return None;
            }
            let mut opts = std::fs::File::options();
            opts.read(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
            }
            let file = opts.open(&p).ok()?;
            if !file.metadata().ok()?.is_file() { return None; }
            let mut buf = Vec::new();
            file.take((1 << 20) + 1).read_to_end(&mut buf).ok()?;
            if buf.len() > 1 << 20 { return None; }
            let rec: Value = serde_json::from_slice(&buf).ok()?;
            (s(&rec, "task_id") == task_id && s(&rec, "root_session_id") == self.session).then_some(rec)
        })
    }
    /// A `task` call: one subagent per entry of `tasks` (or the call itself with one task), one fan-out per call.
    fn task_start(&mut self, st: &mut Step, call: &str, args: &Value) {
        let one = [args.clone()];
        let tasks: &[Value] = args.get("tasks").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&one);
        let kind = s(args, "subagent_type");
        let mut ids = vec![];
        for (i, t) in tasks.iter().enumerate() {
            let id = format!("{call}:{i}");
            let name = [s(t, "name"), s(t, "subagent_type"), kind.clone()].into_iter().find(|x| !x.is_empty()).unwrap_or_default();
            let goal = [s(t, "task_summary"), s(t, "description"), s(t, "prompt")].into_iter().find(|x| !x.is_empty()).unwrap_or_default();
            self.subs.add(&id, &format!("pi-{call}"), &name, &goal, "");
            st.events.extend(self.subs.event(&id, "queued", json!({})));
            ids.push(id);
        }
        self.calls_subs.insert(call.to_string(), ids);
    }
    /// The `task` call's result names each subagent's task id, model and state (a background one runs on).
    fn task_end(&mut self, st: &mut Step, call: &str, v: &Value) {
        let Some(ids) = self.calls_subs.remove(call) else { return };
        let d = &v["result"]["details"];
        let one = [d.clone()];
        let items: &[Value] = d.get("items").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&one);
        let failed = v.get("isError").and_then(Value::as_bool).unwrap_or(false);
        for (i, id) in ids.iter().enumerate() {
            let it = items.get(i).cloned().unwrap_or(Value::Null);
            let tid = s(&it, "task_id");
            if !tid.is_empty() {
                self.task_ids.insert(tid, id.clone());
            }
            let status = s(&it, "status");
            // a foreground result (OmO 5.1.56) names no answer: OmO's own record of that task id has it, with the
            // model it ran on and its times, as Plans reads them
            let own = if status == "completed" { "final_response" } else { "error" };
            let rec = if !failed && matches!(status.as_str(), "completed" | "failed" | "error") && s(&it, own).is_empty() { self.omo_record(&s(&it, "task_id")) } else { None };
            let rec = rec.filter(|r| s(r, "status") == status);
            let mut model = it.get("resolved_model").map(|m| s(m, "model_id")).unwrap_or_default();
            let mut secs = None;
            if let Some(r) = &rec {
                let m = r.get("effective_model").map(|m| s(m, "model_id")).filter(|m| !m.is_empty()).unwrap_or_else(|| s(r, "model"));
                if !m.is_empty() {
                    model = m.rsplit('/').next().unwrap_or(&m).to_string();
                }
                if let (Some(a), Some(b)) = (iso_secs(&s(r, "started_at")), iso_secs(&s(r, "terminal_at"))) {
                    secs = (b >= a).then_some(b - a);
                }
            }
            if let Some(x) = self.subs.subs.get_mut(id) {
                if !model.is_empty() {
                    x.model = model;
                }
            }
            let answer = |k: &str| if s(&it, k).is_empty() { rec.as_ref().map(|r| s(r, k)).unwrap_or_default() } else { s(&it, k) };
            match status.as_str() {
                _ if failed => {
                    let e = v["result"]["content"].as_array().and_then(|a| a.first()).map(|b| s(b, "text")).unwrap_or_default();
                    self.subs.end(st, id, "failed", if e.is_empty() { "failed" } else { &e }, None)
                }
                "completed" => self.subs.end(st, id, "done", &answer("final_response"), secs),
                "failed" | "error" => {
                    let e = answer("error");
                    self.subs.end(st, id, "failed", if e.is_empty() { "failed" } else { &e }, secs)
                }
                "cancelled" | "aborted" => self.subs.end(st, id, "cancelled", "", None),
                _ => st.events.extend(self.subs.event(id, "running", json!({}))),
            }
        }
    }
    /// OmO's notice that a background subagent finished (`senpi-task.completion` in a wake message's details).
    fn task_done(&mut self, st: &mut Step, m: &Value) {
        for p in m["details"].get("producerDetails").and_then(Value::as_array).into_iter().flatten() {
            if s(p, "customType") != "senpi-task.completion" {
                continue;
            }
            for d in p.get("details").and_then(Value::as_array).into_iter().flatten() {
                let Some(id) = self.task_ids.get(&s(d, "task_id")).cloned() else { continue };
                let model = s(d, "model");
                if let Some(x) = self.subs.subs.get_mut(&id) {
                    if !model.is_empty() {
                        x.model = model.rsplit('/').next().unwrap_or(&model).to_string();
                    }
                }
                let secs = d.get("duration_ms").and_then(Value::as_u64).map(|ms| ms as f64 / 1000.0);
                let state = match s(d, "status").as_str() {
                    "completed" => "done",
                    "cancelled" | "aborted" => "cancelled",
                    _ => "failed",
                };
                let answer = if state == "failed" { s(d, "error") } else { s(d, "final_response") };
                self.subs.end(st, &id, state, if state == "failed" && answer.is_empty() { "failed" } else { &answer }, secs);
            }
        }
    }
    fn cmd(&mut self, st: &mut Step, kind: &'static str, fields: Value) {
        self.seq += 1;
        let id = format!("omher-{}", self.seq);
        self.send_cmd(st, kind, id, fields);
    }
    /// A read on the side (levels, commands, usage): its own ids, so the person's commands keep theirs.
    fn read(&mut self, st: &mut Step, kind: &'static str) {
        self.reads += 1;
        let id = format!("omher-r{}", self.reads);
        self.send_cmd(st, kind, id, json!({}));
    }
    fn send_cmd(&mut self, st: &mut Step, kind: &'static str, id: String, mut fields: Value) {
        self.calls.insert(id.clone(), kind);
        fields["id"] = Value::String(id);
        fields["type"] = Value::String(kind.into());
        st.out(fields);
    }
    fn end(&mut self, st: &mut Step) {
        self.held = false;
        if self.turn {
            self.turn = false;
            self.streaming = false;
            self.pending.clear();
            // a run takes its follow-ups before it ends; what is left was cleared by Stop
            self.waiting.all_dropped(st);
            // how full the context is now
            self.read(st, "get_session_stats");
            let (outcome, err) = match self.last_stop.as_str() {
                "aborted" => ("interrupted", String::new()),
                "error" => ("error", self.last_error.clone()),
                _ => ("done", String::new()),
            };
            let mut f = json!({"outcome": outcome});
            if !err.is_empty() {
                f["error"] = Value::String(self.friendly(&err));
            }
            st.emit(ev("turn.end", f));
        }
        self.last_stop.clear();
        self.last_error.clear();
    }
    /// A calm line for an error: a missing login names where to sign in, a provider's raw reply
    /// (`400 {"type":"error","error":{"message":…}}`) its message, anything else its first line.
    fn friendly(&self, err: &str) -> String {
        let who = if self.label.is_empty() { "pi" } else { &self.label };
        if err.contains("No API key") || err.contains("/login") || err.contains("No default model") {
            return format!("{who} is not signed in. Open Terminal and run /login, then Restart.");
        }
        let line = last_line(err);
        clip(&provider_message(line).unwrap_or_else(|| line.to_string()), 200)
    }
    /// What OmO said after a run that ended with `failure`, while its end waits (`held`). True when the line was
    /// taken here (a retry starts, or its last word ends the turn).
    fn after_failure(&mut self, st: &mut Step, v: &Value) -> bool {
        match s(v, "type").as_str() {
            // OmO tries again by itself: the same turn goes on, and its line says which try this is
            "auto_retry_start" => {
                self.held = false;
                self.last_stop.clear();
                self.last_error.clear();
                let n = v.get("attempt").and_then(Value::as_u64).unwrap_or(1);
                let max = v.get("maxAttempts").and_then(Value::as_u64).unwrap_or(0);
                st.emit(ev("status", json!({"text": format!("Retrying {n} of {max}"), "retry": {"attempt": n, "max": max}})));
                true
            }
            // the retries are over: the turn ends once, with OmO's own words for why
            "auto_retry_end" => {
                self.held = false;
                let why = s(v, "finalError");
                if v.get("success").and_then(Value::as_bool) != Some(true) && !why.is_empty() {
                    self.last_stop = "error".into();
                    self.last_error = why;
                }
                self.end(st);
                true
            }
            // no retry came: the run settled (or the next one starts) on that failure
            "agent_settled" | "agent_idle" | "agent_start" | "model_config_error" | "prompt_result" => {
                self.held = false;
                self.end(st);
                false
            }
            _ => false,
        }
    }
}

/// The message of a provider's raw error reply, `400 {"type":"error","error":{"message":"…"}}`.
fn provider_message(line: &str) -> Option<String> {
    let body: Value = serde_json::from_str(line[line.find('{')?..].trim()).ok()?;
    let m = body.get("error").map(|e| if e.is_string() { e.as_str().unwrap_or_default().to_string() } else { s(e, "message") }).unwrap_or_else(|| s(&body, "message"));
    (!m.trim().is_empty()).then_some(m)
}

/// `session.usage` from an rpc `contextUsage` (`{tokens, contextWindow}`), when it has both.
fn pi_usage(u: &Value) -> Option<Event> {
    let used = u.get("tokens").and_then(Value::as_u64)?;
    let max = u.get("contextWindow").and_then(Value::as_u64).filter(|m| *m > 0)?;
    Some(ev("session.usage", json!({"used": used, "max": max})))
}

/// `session.commands` from an rpc command list: slash commands and prompts as `/name`, skills as `$skill:name`.
fn pi_commands(d: &Value) -> Event {
    let commands: Vec<Value> = d
        .get("commands")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|c| !s(c, "name").is_empty())
        .map(|c| {
            let skill = s(c, "source") == "skill";
            let prefix = if s(c, "syntax") == "dollar" { "$" } else { "/" };
            command_entry(&s(c, "name"), &s(c, "description"), "", if skill { "skill" } else { "command" }, prefix)
        })
        .collect();
    ev("session.commands", json!({"commands": commands}))
}

fn pi_model(m: &Value) -> Value {
    let provider = s(m, "provider");
    let id = s(m, "id");
    let name = if s(m, "name").is_empty() { id.clone() } else { s(m, "name") };
    json!({"id": format!("{provider}/{id}"), "label": name, "detail": provider})
}

impl Adapter for Pi {
    fn pending(&self, request: &str) -> bool {
        self.pending.contains_key(request)
    }

    fn explain(&self, err: &str) -> String {
        self.friendly(err)
    }

    fn name(&self) -> &str {
        if self.label.is_empty() {
            "pi"
        } else {
            &self.label
        }
    }

    fn start(&mut self) -> Step {
        let mut st = Step::default();
        self.cmd(&mut st, "get_state", json!({}));
        self.cmd(&mut st, "get_available_models", json!({}));
        self.read(&mut st, "get_available_thinking_levels");
        self.read(&mut st, "get_commands");
        st
    }

    fn in_turn(&self) -> bool {
        self.turn
    }

    fn on_line(&mut self, line: &str) -> Step {
        let mut st = Step::default();
        let Ok(v) = serde_json::from_str::<Value>(line) else { return st };
        if self.held && self.after_failure(&mut st, &v) {
            return st;
        }
        match s(&v, "type").as_str() {
            "response" => {
                let what = self.calls.remove(&s(&v, "id")).unwrap_or("");
                let ok = v.get("success").and_then(Value::as_bool).unwrap_or(false);
                let d = &v["data"];
                if !ok {
                    let e = s(&v, "error");
                    if what == "prompt" {
                        self.last_stop = "error".into();
                        self.last_error = e;
                        self.end(&mut st);
                    } else if !what.is_empty() && !matches!(what, "get_available_thinking_levels" | "get_commands" | "get_session_stats") {
                        // (an agent without those reads simply has no levels, commands or usage)
                        st.emit(ev("session.error", json!({"message": format!("{}: {}", s(&v, "command"), self.friendly(&e))})));
                    }
                    return st;
                }
                match what {
                    "get_state" => {
                        let model = d.get("model").map(|m| s(m, "name")).filter(|n| !n.is_empty() && n != "unknown").or_else(|| d.get("model").map(|m| s(m, "id")).filter(|n| n != "unknown")).unwrap_or_default();
                        self.session = s(d, "sessionId");
                        let mut f = json!({"agent_session": s(d, "sessionId"), "model": model});
                        let level = s(d, "thinkingLevel");
                        if !level.is_empty() {
                            f["effort"] = Value::String(level);
                        }
                        st.emit(ev("session.info", f));
                        if let Some(u) = pi_usage(&d["contextUsage"]) {
                            st.emit(u);
                        }
                    }
                    "get_available_thinking_levels" => {
                        self.levels = d.get("levels").and_then(Value::as_array).into_iter().flatten().filter_map(|l| l.as_str().map(String::from)).collect();
                        if !self.levels.is_empty() {
                            st.emit(ev("session.efforts", json!({"levels": self.levels})));
                        }
                    }
                    "get_commands" => st.emit(pi_commands(d)),
                    "get_session_stats" => {
                        if let Some(u) = pi_usage(&d["contextUsage"]) {
                            st.emit(u);
                        }
                    }
                    "get_available_models" => {
                        let options: Vec<Value> = d.get("models").and_then(Value::as_array).into_iter().flatten().map(pi_model).collect();
                        st.emit(ev("session.models", json!({"options": options})));
                    }
                    "set_model" => {
                        let label = pi_model(d)["label"].clone();
                        st.emit(ev("session.info", json!({"model": label})));
                    }
                    "prompt" => {
                        if s(d, "disposition") == "handled" {
                            self.end(&mut st);
                        }
                    }
                    _ => {}
                }
            }
            "agent_start" => {
                self.streaming = true;
                if !self.turn {
                    self.turn = true;
                    st.emit(ev("turn.start", json!({})));
                }
            }
            "message_update" => {
                let e = &v["assistantMessageEvent"];
                match s(e, "type").as_str() {
                    "text_delta" => {
                        let t = s(e, "delta");
                        if !t.is_empty() {
                            st.emit(ev("delta", json!({"text": t})));
                        }
                    }
                    "thinking_delta" => st.emit(thinking_event(&s(e, "delta"))),
                    "thinking_start" => st.emit(thinking_event("")),
                    _ => {}
                }
            }
            // the agent took the person's message (a follow-up leaves its queue here)
            "message_end" if s(&v["message"], "role") == "user" => self.waiting.take(&mut st),
            "thinking_level_changed" => st.emit(ev("session.info", json!({"effort": s(&v, "level")}))),
            "commands_changed" => st.emit(pi_commands(&v)),
            "message_start" if s(&v["message"], "role") == "custom" => {
                let m = v["message"].clone();
                self.task_done(&mut st, &m);
            }
            "message_end" => {
                let m = &v["message"];
                if s(m, "role") == "assistant" {
                    self.last_stop = s(m, "stopReason");
                    self.last_error = s(m, "errorMessage");
                    let text: String = match m.get("content") {
                        Some(Value::String(t)) => t.clone(),
                        Some(Value::Array(a)) => a.iter().filter(|b| s(b, "type") == "text").map(|b| s(b, "text")).collect::<Vec<_>>().join(""),
                        _ => String::new(),
                    };
                    if !text.trim().is_empty() {
                        self.msg += 1;
                        st.emit(ev("message", json!({"id": format!("pi-m{}", self.msg), "text": text})));
                    }
                }
            }
            "tool_execution_start" => {
                let name = s(&v, "toolName");
                let args = v.get("args").cloned().unwrap_or(Value::Null);
                let call = s(&v, "toolCallId");
                if name == "todo" && self.label == "OmO" {
                    // OmO's todo list: the turn's checklist once its result says how the list stands, never a step
                    self.todo_calls.insert(call);
                } else if name == "task" {
                    // the step names its subagents, never the call's raw JSON; each one gets its own row
                    let names: Vec<String> = args.get("tasks").and_then(Value::as_array).into_iter().flatten().map(|t| s(t, "name")).filter(|n| !n.is_empty()).collect();
                    let detail = if names.is_empty() { tool_detail(&args) } else { names.join(", ") };
                    st.emit(ev("tool.start", json!({"tool_id": call, "name": "delegate_task", "detail": clip(&detail, 160)})));
                    self.task_start(&mut st, &call, &args);
                } else {
                    st.emit(ev("tool.start", json!({"tool_id": call, "name": tool_kind(&name), "detail": call_detail(&name, &args, &self.cwd)})));
                    // pi's write / edit name the text they change: the diff view shows it
                    if let Some(f) = input_diff(&name, &args, &self.cwd) {
                        st.emit(ev("tool.diff", json!({"tool_id": call, "files": [f]})));
                    }
                }
            }
            "tool_execution_end" => {
                let ok = !v.get("isError").and_then(Value::as_bool).unwrap_or(false);
                let call = s(&v, "toolCallId");
                if self.todo_calls.remove(&call) {
                    if let Some(items) = omo_todo(&v["result"]["details"]) {
                        st.emit(plan_event(&items));
                    }
                    return st;
                }
                st.emit(ev("tool.end", json!({"tool_id": call, "name": "", "ok": ok, "ms": 0})));
                self.task_end(&mut st, &call, &v);
            }
            // what still runs after the turn: background commands (subagents have their own rows)
            "session_lifecycle" => {
                let w = &v["lifecycle"]["waitingOn"];
                let n: usize = w.get("background").and_then(Value::as_array).into_iter().flatten()
                    .filter(|b| !s(b, "source").starts_with("delivery:"))
                    .map(|b| b.get("activeCount").and_then(Value::as_u64).unwrap_or(1) as usize).sum();
                if n != self.background {
                    self.background = n;
                    st.emit(ev("session.info", json!({"background": n})));
                }
            }
            // Both end a run with agent_end. oh-my-pi then adds prompt_result and session_settled, which can arrive
            // after the person's next prompt was sent, so they never end a turn, except a prompt no agent ran for.
            "agent_end" => {
                // a Stop that hit a running tool leaves the last message at stopReason "toolUse": agent_end itself
                // says the run was aborted
                if v.get("aborted").and_then(Value::as_bool) == Some(true) {
                    self.last_stop = "aborted".into();
                } else if self.turn && v.get("failure").is_some_and(Value::is_object) {
                    // OmO may retry this by itself (`auto_retry_start` comes after agent_end, whatever its
                    // `willRetry` says): one message stays one turn until OmO says how it went
                    self.held = true;
                    return st;
                }
                self.end(&mut st)
            }
            "prompt_result" if v.get("agentInvoked").and_then(Value::as_bool) == Some(false) => self.end(&mut st),
            // OmO's own retry worked (it says so before that run's agent_end): the line stops saying it retries
            "auto_retry_end" if self.turn && v.get("success").and_then(Value::as_bool) == Some(true) => {
                st.emit(ev("status", json!({"text": ""})));
            }
            "extension_ui_request" => {
                let id = s(&v, "id");
                let method = s(&v, "method");
                let title = s(&v, "title");
                if (method == "confirm" || title.starts_with("Allow tool: ")) &&
                    (!visible_decision(&title) || !visible_decision(&s(&v, "message")) || !visible_decision(&self.cwd)) {
                    st.out(json!({"type":"extension_ui_response","id":id,"cancelled":true}));
                    return st;
                }
                match method.as_str() {
                    "confirm" => {
                        let msg = s(&v, "message");
                        self.pending.insert(id.clone(), PiAsk::Confirm);
                        st.emit(ev("approval.request", with_cwd(json!({"request_id": id, "title": if title.is_empty() { "Allow this?".into() } else { title }, "command": msg, "choices": ["deny", "once"]}), &self.cwd)));
                    }
                    "select" => {
                        let options: Vec<String> = v.get("options").and_then(Value::as_array).into_iter().flatten().filter_map(|o| o.as_str().map(String::from)).collect();
                        if let Some((t, command, ask)) = pi_approval(&title, &options) {
                            let choices: Vec<&str> = if matches!(&ask, PiAsk::Approve { session: Some(_), .. }) { CHOICES.to_vec() } else { vec!["deny", "once"] };
                            self.pending.insert(id.clone(), ask);
                            st.emit(ev("approval.request", with_cwd(json!({"request_id": id, "title": t, "command": command, "choices": choices}), &self.cwd)));
                        } else {
                            self.pending.insert(id.clone(), PiAsk::Select);
                            st.emit(ev("clarify.request", json!({"request_id": id, "question": title, "choices": options})));
                        }
                    }
                    "input" => {
                        self.pending.insert(id.clone(), PiAsk::Input);
                        st.emit(ev("clarify.request", json!({"request_id": id, "question": title})));
                    }
                    "editor" => st.out(json!({"type": "extension_ui_response", "id": id, "cancelled": true})),
                    // oh-my-pi closes a dialog it opened (its own timeout)
                    "cancel" => {
                        let target = s(&v, "targetId");
                        if self.pending.remove(&target).is_some() {
                            st.emit(ev("prompt.expired", json!({"request_id": target, "reason": "timeout"})));
                        }
                    }
                    // OmO sets its own statuses (memory, goal, web search) after agent_end too: those are not a turn
                    "setStatus" => {
                        let t = s(&v, "statusText");
                        if !t.is_empty() && self.turn {
                            st.emit(ev("status", json!({"text": clip(&t, 120)})));
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
        st
    }

    fn on_input(&mut self, input: Input) -> Result<Step, String> {
        let mut st = Step::default();
        match input {
            Input::Send { text, images, id } => {
                self.waiting.push(&mut st, id, self.streaming);
                let mut f = json!({"message": text});
                // pictures as the rpc prompt's own `images` (ImageContent: base64 data and its type)
                if !images.is_empty() {
                    f["images"] = images.iter().map(|p| json!({"type": "image", "data": p.data, "mimeType": p.mime})).collect();
                }
                if self.streaming {
                    f["streamingBehavior"] = Value::String("followUp".into());
                }
                if !self.turn {
                    self.turn = true;
                    st.emit(ev("turn.start", json!({})));
                }
                self.cmd(&mut st, "prompt", f);
            }
            Input::Interrupt => self.cmd(&mut st, "abort", json!({})),
            // pi's rpc `steer` (pi, oh-my-pi and OmO's senpi docs/rpc.md): delivered after the running tool calls,
            // before the next model call
            Input::Steer { id, text } => {
                if !self.streaming {
                    return Err("nothing is running to steer".into());
                }
                self.waiting.steer(id);
                self.cmd(&mut st, "steer", json!({"message": text}));
            }
            Input::Approve { request_id, choice } => {
                let ask = self.pending.remove(&request_id).ok_or("no such request")?;
                let out = match (&ask, choice.as_str()) {
                    (PiAsk::Confirm, "deny") => json!({"confirmed": false}),
                    (PiAsk::Confirm, "once") => json!({"confirmed": true}),
                    (PiAsk::Approve { deny, .. }, "deny") => json!({"value": deny}),
                    (PiAsk::Approve { once, .. }, "once") => json!({"value": once}),
                    (PiAsk::Approve { session: Some(s), .. }, "session") => json!({"value": s}),
                    (PiAsk::Select | PiAsk::Input, _) => {
                        self.pending.insert(request_id, ask);
                        return Err("not an approval".into());
                    }
                    (_, other) => {
                        self.pending.insert(request_id, ask);
                        return Err(format!("unknown choice {other}"));
                    }
                };
                let mut out = out;
                out["type"] = Value::String("extension_ui_response".into());
                out["id"] = Value::String(request_id);
                st.out(out);
            }
            Input::Clarify { request_id, answer } => {
                let ask = self.pending.remove(&request_id).ok_or("no such request")?;
                if matches!(ask, PiAsk::Confirm | PiAsk::Approve { .. }) {
                    self.pending.insert(request_id, ask);
                    return Err("not a question".into());
                }
                st.out(json!({"type": "extension_ui_response", "id": request_id, "value": answer_text(&answer)}));
            }
            Input::Model { model } => {
                let (provider, id) = model.split_once('/').ok_or("model must be provider/id")?;
                self.cmd(&mut st, "set_model", json!({"provider": provider, "modelId": id}));
                self.read(&mut st, "get_available_thinking_levels");
            }
            Input::Mode { mode } => return Err(format!("{} has no permission mode here ({mode})", self.label)),
            Input::Rewind => return Err(format!("{} cannot take a message back here", self.label)),
            Input::Effort { effort } => {
                if !self.levels.contains(&effort) {
                    return Err(format!("unknown thinking level {effort}"));
                }
                self.cmd(&mut st, "set_thinking_level", json!({"level": effort}));
            }
        }
        Ok(st)
    }
}

// ---------------------------------------------------------------------------------------------
// Live chat processes
// ---------------------------------------------------------------------------------------------

/// What a chat session sends back: events, then once, the exit (code; `None` after a signal) with the last
/// lines the program wrote to stderr.
#[derive(Debug, Clone, PartialEq)]
pub enum ChatOut {
    Event(Event),
    Exit(Option<i32>, String),
}

type ChatCallback = Box<dyn FnMut(ChatOut) + Send>;

/// Enqueue while holding the adapter lock. A single caller then drains in order, outside both locks:
/// a slow or reentrant UI callback cannot expose a later event first or block process shutdown.
struct Output {
    sink: Option<ChatCallback>,
    pending: std::collections::VecDeque<ChatOut>,
    finished: bool,
}

type ChatSink = Arc<Mutex<Output>>;

fn enqueue(sink: &ChatSink, events: Vec<Event>, exit: Option<(Option<i32>, String)>) {
    if events.is_empty() && exit.is_none() {
        return;
    }
    let mut out = sink.lock().unwrap();
    if out.finished {
        return;
    }
    out.pending.extend(events.into_iter().map(ChatOut::Event));
    if let Some((code, err)) = exit {
        out.finished = true;
        out.pending.push_back(ChatOut::Exit(code, err));
    }
}

fn flush_output(sink: &ChatSink) {
    let mut out = sink.lock().unwrap();
    let Some(mut f) = out.sink.take() else { return };
    while let Some(event) = out.pending.pop_front() {
        drop(out);
        f(event);
        out = sink.lock().unwrap();
    }
    out.sink = Some(f);
}

type ChatInputQueue = Arc<Mutex<Option<tokio::sync::mpsc::Sender<Vec<u8>>>>>;

fn reserve_input(stdin: &ChatInputQueue) -> Result<tokio::sync::mpsc::OwnedPermit<Vec<u8>>, String> {
    use tokio::sync::mpsc::error::TrySendError;
    let tx = stdin.lock().unwrap().clone().ok_or("the session has ended")?;
    tx.try_reserve_owned().map_err(|why| match why {
        TrySendError::Full(_) => "the agent is not reading its input".to_string(),
        TrySendError::Closed(_) => "the session has ended".to_string(),
    })
}

fn frame(lines: &[String]) -> Vec<u8> {
    let mut chunk = Vec::new();
    for line in lines {
        chunk.extend_from_slice(line.as_bytes());
        chunk.push(b'\n');
    }
    chunk
}

fn write_lines(stdin: &ChatInputQueue, lines: &[String]) -> Result<(), String> {
    if !lines.is_empty() {
        reserve_input(stdin)?.send(frame(lines));
    }
    Ok(())
}

/// Protocol ids belong to the CLI. They may repeat after a reply or on process restart.
/// The page gets a separate, single-use id for each appearance of a question.
struct ActiveChat {
    adapter: Box<dyn Adapter>,
    scope: u128,
    sequence: u64,
    cards: HashMap<String, String>,
}

impl ActiveChat {
    fn on_line(&mut self, line: &str) -> Step {
        let step = self.adapter.on_line(line);
        self.scope_step(step)
    }

    fn scope_step(&mut self, mut step: Step) -> Step {
        if !step.events.iter().any(|e| matches!(e["event"].as_str(),
            Some("approval.request" | "clarify.request" | "prompt.expired" | "turn.end"))) {
            return step;
        }
        let mut events = Vec::new();
        for mut event in step.events {
            match event["event"].as_str() {
                Some("approval.request" | "clarify.request") => {
                    let wire = s(&event, "request_id");
                    self.sequence += 1;
                    let card = format!("ask-{:032x}-{}", self.scope, self.sequence);
                    if let Some(old) = self.cards.insert(wire, card.clone()) {
                        events.push(ev("prompt.expired", json!({"request_id":old,"reason":"cancelled"})));
                    }
                    event["request_id"] = Value::String(card);
                }
                Some("prompt.expired") => {
                    let Some(card) = self.cards.remove(&s(&event, "request_id")) else { continue };
                    event["request_id"] = Value::String(card);
                }
                Some("turn.end") => self.cards.retain(|wire, _| self.adapter.pending(wire)),
                _ => {}
            }
            events.push(event);
        }
        step.events = events;
        step
    }

    fn on_input(&mut self, mut input: Input) -> Result<Step, String> {
        let key = match &mut input {
            Input::Approve {request_id, ..} | Input::Clarify {request_id, ..} => request_id,
            _ => {
                let step = self.adapter.on_input(input)?;
                return Ok(self.scope_step(step));
            }
        };
        let wire = self.cards.iter().find_map(|(id, card)| (card == key).then(|| id.clone())).ok_or("no such request")?;
        *key = wire.clone();
        let reply = self.adapter.on_input(input)?;
        let scoped = self.scope_step(reply);
        self.cards.remove(&wire);
        Ok(scoped)
    }
}

struct ChatLive {
    stdin: ChatInputQueue,
    adapter: Arc<Mutex<ActiveChat>>,
    sink: ChatSink,
    child: Arc<Mutex<Child>>,
    pid: u32,
    /// the program and everything it started (`cmd.exe` and its `node.exe` on Windows)
    tree: Arc<Option<ProcessTree>>,
    exited: Arc<AtomicBool>,
}

/// Every running chat session of this app. [`ChatSessions::close_all`] runs on exit.
#[derive(Default)]
pub struct ChatSessions {
    live: Arc<Mutex<HashMap<u32, ChatLive>>>,
    /// Serializes registration with shutdown and keeps a closing chat joinable after its row disappears.
    closing: Mutex<Vec<thread::JoinHandle<()>>>,
    /// DSH chats: no process between messages, a run per message ([`DshChat`])
    dsh: Mutex<HashMap<u32, DshChat>>,
    next: AtomicU32,
    /// tests: a shorter [`START_DEADLINE`]
    start_deadline: Option<Duration>,
}

/// Adjacent `delta` events of one read window become one, so a fast token stream is a few UI messages.
fn merge_deltas(events: Vec<Event>) -> Vec<Event> {
    // streamed answer text, and streamed thinking text, each joined with the piece right before it of its own kind
    let joinable = |e: &Event| e.as_object().is_some_and(|m| m.len() == 2 && matches!(s(e, "event").as_str(), "delta" | "thinking") && m.get("text").is_some_and(Value::is_string));
    let mut out: Vec<Event> = Vec::with_capacity(events.len());
    for e in events {
        if let Some(last) = out.last_mut() {
            if joinable(last) && joinable(&e) && s(last, "event") == s(&e, "event") {
                let joined = s(last, "text") + &s(&e, "text");
                last["text"] = Value::String(joined);
                continue;
            }
        }
        out.push(e);
    }
    out
}

/// The command a chat runs: `argv` in `cwd` on pipes, with the child `PATH` and the chosen account's home
/// variable (`account_env`, empty for the CLI's own login), the same env a terminal session gets. Nothing
/// else is added.
fn command_for(argv: &[OsString], cwd: &Path, path_env: Option<OsString>, account_env: &[(String, String)]) -> Result<Command, String> {
    crate::session_end::may_start()?; // nothing new starts while omher is quitting (session_end.rs)
    let (prog, rest) = argv.split_first().ok_or("empty argv")?;
    let mut cmd = Command::new(prog);
    cmd.args(rest).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(p) = path_env {
        cmd.env("PATH", p);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0); // its own group, so close stops helpers it started too
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8");
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    for (k, v) in account_env {
        cmd.env(k, v);
    }
    crate::appimage::host_env(&mut cmd);
    Ok(cmd)
}

/// `--add-dir <dir>` with `dir` as one argument. A Windows `.cmd` shim runs through `cmd.exe /c`, which parses the
/// line itself: there the folder goes in as [`cmd_path_arg`] allows it, and a folder it refuses adds nothing (the
/// person then answers a card per read, as before).
fn add_dir_args(program: &OsString, dir: &Path) -> Vec<OsString> {
    let dir = dir.as_os_str().to_owned();
    if program == "cmd.exe" {
        return match cmd_path_arg(&dir.to_string_lossy()) {
            Ok(d) => vec!["--add-dir".into(), d.into()],
            Err(_) => vec![],
        };
    }
    vec!["--add-dir".into(), dir]
}

/// How long an agent's rule listing ([`RuleProbe`]) may take before the chat is refused.
const RULES_DEADLINE: Duration = Duration::from_secs(30);
/// One complete reply from an agent, whether a rule listing or one event line.
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

/// Only this thread can signal or reap the process. A completed read does not imply
/// a successful exit, and a descendant may hold the pipe open after the leader exits.
fn rule_listing(mut cmd: Command, timeout: Duration) -> Option<String> {
    let deadline = Instant::now() + timeout;
    cmd.stdin(Stdio::null()).stderr(Stdio::null());
    crate::session_end::may_start().ok()?;
    let mut child = cmd.spawn().ok()?;
    let tree = ProcessTree::adopt(&child);
    let mut stdout = child.stdout.take().expect("command_for pipes stdout").take(MAX_LINE_BYTES as u64 + 1);
    let (tx, rx) = mpsc::channel();
    let _ = thread::Builder::new().spawn(move || {
        let mut bytes = Vec::new();
        if stdout.read_to_end(&mut bytes).is_ok() && bytes.len() <= MAX_LINE_BYTES {
            let _ = tx.send(bytes);
        }
    });
    // Wrappers can leave a helper to finish the listing. Only a natural EOF counts.
    let remaining = || deadline.saturating_duration_since(Instant::now());
    if let Ok(bytes) = rx.recv_timeout(remaining()) {
        let mut delay = Duration::from_micros(250);
        while !remaining().is_zero() {
            if let Some(status) = ProcessTree::reap(tree.as_ref(), &mut child).ok()? {
                return status.success().then(|| String::from_utf8_lossy(&bytes).into_owned());
            }
            thread::sleep(delay.min(remaining()));
            delay = (delay * 2).min(Duration::from_millis(5));
        }
    }
    if let Some(tree) = tree {
        tree.kill();
    }
    let _ = child.kill();
    // A blocked filesystem operation can delay the exit even after a kill.
    thread::spawn(move || {
        let _ = child.wait();
    });
    None
}

/// `probe`'s variable and value for a chat of the program `argv` in `cwd`: the program's fixed rule listing runs on
/// pipes with no input, with the same `PATH` and account variable the chat gets; `probe.build` turns its output into
/// the value, and a second listing with the value set must satisfy `probe.kept`. Any doubt (the variable already set
/// in omher's own environment, a failed or slow listing, output it cannot read, rules that did not hold) is
/// [`no_rules`] (with the agent's name, `label`), and the chat does not start.
fn agent_rules(probe: &RuleProbe, label: &str, argv: &[OsString], cwd: &Path, path_env: &OsString, account_env: &[(String, String)]) -> Result<(String, String), String> {
    if !cwd.is_absolute() || !cwd.is_dir() {
        return Err(format!("not a folder: {}", cwd.display()));
    }
    if std::env::var_os(probe.var).is_some() {
        return Err(no_rules(label));
    }
    let mut argv = argv.to_vec();
    argv.extend(probe.args.iter().map(OsString::from));
    let list = |env: &[(String, String)]| -> Option<String> {
        let cmd = command_for(&argv, cwd, Some(path_env.clone()), env).ok()?;
        rule_listing(cmd, RULES_DEADLINE)
    };
    let first = list(account_env).ok_or_else(|| no_rules(label))?;
    let value = (probe.build)(&first).ok_or_else(|| no_rules(label))?;
    let mut env = account_env.to_vec();
    env.push((probe.var.to_string(), value.clone()));
    match list(&env) {
        Some(again) if (probe.kept)(&first, &value, &again) => Ok((probe.var.to_string(), value)),
        _ => Err(no_rules(label)),
    }
}

impl ChatSessions {
    pub fn new() -> Arc<ChatSessions> {
        Arc::new(ChatSessions::default())
    }

    /// Start allow-listed agent `agent_id` in its chat mode in `cwd`. `resume` (Claude Code, Codex, OmO)
    /// continues that conversation. `account_env` is `accounts::session_env` for that agent, as for a terminal session:
    /// the chosen account's home variable, or nothing. Anything not on the allow-list, or without a chat
    /// mode, is refused before a process exists.
    pub fn start_agent<F>(&self, agent_id: &str, cwd: &Path, resume: Option<&str>, account_env: &[(String, String)], files: Option<&Path>, sink: F) -> Result<u32, String>
    where
        F: FnMut(ChatOut) + Send + 'static,
    {
        let prepared = crate::session_end::prepare_start();
        // an agent the person added on Settings › Agents and confirmed on its card: read and checked again now
        if agent(agent_id).is_none() {
            if let Some(c) = crate::custom_agents::lookup(agent_id) {
                return self.start_custom(&c, &crate::sessions::host_dirs(), cwd, resume, account_env, sink);
            }
        }
        let a = agent(agent_id).ok_or_else(|| format!("unknown agent \"{agent_id}\""))?;
        if a.mode != Mode::Chat {
            return Err(format!("{} has no chat mode", a.label));
        }
        if agent_id == "dsh" {
            // DeepSeek Harness: `resume` is the `session-<uuid>` it reported (resume_args checks it)
            let _registration = self.closing.lock().unwrap();
            crate::session_end::may_start()?;
            let chat = DshChat::start(cwd, resume, sink)?;
            let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
            self.dsh.lock().unwrap().insert(id, chat);
            return Ok(id);
        }
        let args = chat_args(agent_id).ok_or("no chat mode")?;
        // Codex continues a thread over its own protocol (`thread/resume`), not by an argument; the id must
        // still be one Codex reported (a UUID). Claude Code takes `--resume <uuid>` ([`resume_args`]).
        // An ACP agent (`acp_chat`) continues over its protocol too (`session/resume`), with an id it reported.
        let acp = acp_agent(agent_id);
        let thread = match (agent_id, resume) {
            ("codex", Some(r)) if is_uuid(r) => Some(r),
            ("codex", Some(_)) => return Err("not a Codex thread id".into()),
            (_, Some(r)) if acp.is_some() && is_acp_session_id(r) => Some(r),
            (_, Some(_)) if acp.is_some() => return Err("not a conversation id".into()),
            _ => None,
        };
        let mut adapter = adapter_for(agent_id, &cwd.to_string_lossy(), thread).ok_or("no chat adapter")?;
        let (mut argv, path_env) = launch_for(agent_id)?;
        let program = argv.clone();
        if let Some(path) = unrecognized_program(agent_id) {
            adapter = Unrecognized::wrap(adapter, agent_id, &path);
        }
        if agent_id == "claude" {
            let home = crate::user_home().ok();
            if let (Some(home), Some(account)) = (home, crate::claude_usage::account_of(account_env)) {
                adapter = UsageTap::wrap(adapter, home, account);
            }
        }
        argv.extend(args.iter().map(OsString::from));
        if let Some(r) = resume.filter(|_| thread.is_none()) {
            argv.extend(resume_args(agent_id, r)?);
        }
        // Claude Code reads the files the person attached without a card: the session's own attachment folder
        // (`session_files::session_dir`, made before the start; a folder made later is not honoured) is its one
        // extra working directory, as one argument. Reads anywhere else outside `cwd` still ask.
        if let Some(dir) = files.filter(|_| agent_id == "claude") {
            argv.extend(add_dir_args(&argv[0], dir));
        }
        // an agent whose own default runs tools unasked (OpenCode) gets ask rules built from its own
        // resolved rules, so nothing the person allows runs unasked and nothing they deny becomes askable; or it does
        // not start
        let mut env = account_env.to_vec();
        if let Some((probe, label)) = acp.and_then(|a| a.rules.as_ref().map(|r| (r, a.label))) {
            env.push(agent_rules(probe, label, &program, cwd, &path_env, account_env)?);
        }
        prepared.admit()?;
        self.spawn(argv, cwd, Some(path_env), &env, adapter, sink)
    }

    /// Start custom agent `c` (Settings › Agents, confirmed on its card) as a chat through the generic ACP adapter:
    /// its program resolved now, then exactly its stored arguments ([`crate::custom_agents::launch_here`]), on pipes,
    /// through no shell, with the environment a generic ACP agent gets (`account_env`, which is empty for any agent
    /// but Claude Code, Codex and Grok) and nothing more: no rule variable, no rule check. A conversation continues
    /// only inside the protocol (`session/resume`, else `session/load`), never by an argument.
    fn start_custom<F>(&self, c: &crate::custom_agents::CustomAgent, dirs: &[PathBuf], cwd: &Path, resume: Option<&str>, account_env: &[(String, String)], sink: F) -> Result<u32, String>
    where
        F: FnMut(ChatOut) + Send + 'static,
    {
        let prepared = crate::session_end::prepare_start();
        let thread = match resume {
            Some(r) if is_acp_session_id(r) => Some(r),
            Some(_) => return Err("not a conversation id".into()),
            None => None,
        };
        let adapter: Box<dyn Adapter> = Box::new(Acp::new(crate::custom_agents::adapter_row(c), &cwd.to_string_lossy(), thread));
        let (argv, path_env) = crate::custom_agents::launch_here(c, dirs)?;
        prepared.admit()?;
        self.spawn(argv, cwd, Some(path_env), account_env, adapter, sink)
    }

    /// Start `argv` on pipes in `cwd` with `adapter`. Crate-internal: the app reaches it only through
    /// [`ChatSessions::start_agent`], so argv always comes from the allow-list (tests use it directly).
    pub(crate) fn spawn<F>(
        &self,
        argv: Vec<OsString>,
        cwd: &Path,
        path_env: Option<OsString>,
        account_env: &[(String, String)],
        mut adapter: Box<dyn Adapter>,
        sink: F,
    ) -> Result<u32, String>
    where
        F: FnMut(ChatOut) + Send + 'static,
    {
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(format!("not a folder: {}", cwd.display()));
        }
        let prepared = crate::session_end::prepare_start();
        let mut scope = [0;16];
        getrandom::fill(&mut scope).map_err(|e| format!("could not bind approval cards: {e}"))?;
        let folder_use = crate::worktrees::occupy(cwd)?;
        let registration = self.closing.lock().unwrap();
        let mut cmd = command_for(&argv, cwd, path_env, account_env)?;
        prepared.admit()?;
        let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", Path::new(&argv[0]).display()))?;
        let tree = Arc::new(ProcessTree::adopt(&child));
        let mut stdout = child.stdout.take().ok_or("no stdout")?;
        let stderr = child.stderr.take().ok_or("no stderr")?;
        let mut pipe = child.stdin.take().ok_or("no stdin")?;
        // The writer thread owns stdin, so a write to an agent that is not reading never holds a lock.
        let (tx, mut queued) = tokio::sync::mpsc::channel::<Vec<u8>>(INPUT_QUEUE);
        let stdin: ChatInputQueue = Arc::new(Mutex::new(Some(tx)));
        let pid = child.id();
        let sink = Arc::new(Mutex::new(Output { sink: Some(Box::new(sink)), pending: Default::default(), finished: false }));
        let first = adapter.start();
        let adapter = Arc::new(Mutex::new(ActiveChat {
            adapter, scope: u128::from_le_bytes(scope), sequence: 0, cards: HashMap::new(),
        }));
        let exited = Arc::new(AtomicBool::new(false));
        let child = Arc::new(Mutex::new(child));
        let tail = Arc::new(Mutex::new(String::new()));
        // the program printed a protocol message (it speaks its chat mode); until then a start deadline runs
        let answered = Arc::new(AtomicBool::new(false));
        // why omher ended the session itself (the start deadline): the exit reports this instead of stderr
        let verdict: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

        write_lines(&stdin, &first.write)?;
        enqueue(&sink, first.events, None);
        let id = self.next.fetch_add(1, Ordering::SeqCst) + 1;
        self.live.lock().unwrap().insert(id, ChatLive {
            stdin: stdin.clone(), adapter: adapter.clone(), sink: sink.clone(), child: child.clone(),
            pid, tree: tree.clone(), exited: exited.clone(),
        });
        drop(registration);
        {
            let (stdin, broken) = (stdin.clone(), verdict.clone());
            let (child, tree, exited) = (child.clone(), tree.clone(), exited.clone());
            thread::spawn(move || {
                while let Some(chunk) = queued.blocking_recv() {
                    if stdin.lock().unwrap().is_none() {
                        break;
                    }
                    if pipe.write_all(&chunk).and_then(|_| pipe.flush()).is_err() {
                        stdin.lock().unwrap().take();
                        // Some agents close input just before a normal exit. Give their final output time to arrive.
                        thread::sleep(Duration::from_millis(150));
                        if !exited.load(Ordering::SeqCst) {
                            *broken.lock().unwrap() = Some("The agent stopped reading its input.".into());
                            kill_watched(&tree, &child, &exited);
                        }
                        break;
                    }
                }
            });
        }

        let reader_done = Arc::new(AtomicBool::new(false));
        {
            // stdout: one thread reads, another merges what arrives within COALESCE_WINDOW (as PTY output is),
            // splits it on LF only (JSON strings may hold U+2028) and runs one adapter step per line.
            let (chunks, rx) = mpsc::sync_channel::<Vec<u8>>(16);
            thread::spawn(move || {
                let mut buf = [0u8; 16 * 1024];
                loop {
                    match stdout.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if chunks.send(buf[..n].to_vec()).is_err() {
                                break;
                            }
                        }
                    }
                }
            });
            let (child, tree, verdict, exited) = (child.clone(), tree.clone(), verdict.clone(), exited.clone());
            let (adapter, stdin, sink, done, answered) = (adapter.clone(), stdin.clone(), sink.clone(), reader_done.clone(), answered.clone());
            thread::spawn(move || {
                let mut pending = Vec::new();
                let fail = |why: String| {
                    if !exited.load(Ordering::SeqCst) && stdin.lock().unwrap().take().is_some() {
                        *verdict.lock().unwrap() = Some(why);
                        kill_watched(&tree, &child, &exited);
                    }
                };
                let run = |lines: &mut dyn Iterator<Item = &[u8]>| {
                    let mut out = Step::default();
                    let mut a = adapter.lock().unwrap();
                    if sink.lock().unwrap().finished {
                        return;
                    }
                    for raw in lines {
                        let line = String::from_utf8_lossy(raw);
                        for msg in protocol_lines(line.trim_end_matches(['\n', '\r'])) {
                            let step = a.on_line(msg);
                            if !answered.load(Ordering::Relaxed) && !a.adapter.opening() &&
                                (!step.events.is_empty() || !step.write.is_empty() || serde_json::from_str::<Value>(msg).is_ok_and(|v| {
                                    v["type"] == "control_response" && s(&v["response"], "request_id").starts_with("omher-init-")
                                })) {
                                answered.store(true, Ordering::SeqCst);
                            }
                            out.write.extend(step.write);
                            out.events.extend(step.events);
                        }
                    }
                    if let Err(why) = write_lines(&stdin, &out.write) {
                        fail(why);
                    }
                    enqueue(&sink, merge_deltas(out.events), None);
                    drop(a);
                    flush_output(&sink);
                };
                // A missing newline cannot grow memory indefinitely. Refuse an oversized line as a whole.
                let mut failed = false;
                coalesce(rx, COALESCE_BYTES, COALESCE_WINDOW, |b| {
                    if failed {
                        return;
                    }
                    let from = pending.len();
                    pending.extend_from_slice(&b);
                    let end = pending[from..].iter().rposition(|c| *c == b'\n').map_or(0, |i| from + i + 1);
                    if pending.len() - end > MAX_LINE_BYTES || (end > MAX_LINE_BYTES && pending[..end].split(|c| *c == b'\n').any(|l| l.len() > MAX_LINE_BYTES)) {
                        failed = true;
                        fail("The agent sent an oversized message.".into());
                        return;
                    }
                    if end != 0 {
                        run(&mut pending[..end].split(|c| *c == b'\n'));
                        pending.drain(..end);
                    }
                });
                if !failed && !pending.is_empty() {
                    run(&mut std::iter::once(&pending[..]));
                }
                done.store(true, Ordering::SeqCst);
            });
        }
        // set once stderr reached its end: the exit reason is read from all of it
        let err_done = Arc::new(AtomicBool::new(false));
        {
            let (tail, err_done) = (tail.clone(), err_done.clone());
            thread::spawn(move || {
                let mut r = stderr;
                let mut buf = [0u8; 4096];
                while let Ok(n) = r.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let mut t = tail.lock().unwrap();
                    t.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if t.len() > 4000 {
                        let cut = t.len() - 2000;
                        let cut = (cut..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(t.len());
                        t.drain(..cut);
                    }
                }
                err_done.store(true, Ordering::SeqCst);
            });
        }
        {
            // the start deadline: a program that has printed no protocol message by then is not in its chat mode (an
            // old version showing its terminal UI, a hung start), so the session ends with that reason, all of it
            let (child, exited, sink, adapter, answered, verdict, tree) = (child.clone(), exited.clone(), sink.clone(), adapter.clone(), answered.clone(), verdict.clone(), tree.clone());
            let deadline = Instant::now() + self.start_deadline.unwrap_or(START_DEADLINE);
            thread::spawn(move || {
                while Instant::now() < deadline {
                    if answered.load(Ordering::SeqCst) || exited.load(Ordering::SeqCst) {
                        return;
                    }
                    thread::sleep(Duration::from_millis(50));
                }
                if answered.load(Ordering::SeqCst) || exited.load(Ordering::SeqCst) {
                    return;
                }
                let a = adapter.lock().unwrap();
                if answered.load(Ordering::SeqCst) || exited.load(Ordering::SeqCst) {
                    return;
                }
                let why = no_chat_mode(a.adapter.name());
                *verdict.lock().unwrap() = Some(why.clone());
                enqueue(&sink, vec![ev("session.error", json!({"kind": "no_chat_mode", "message": why}))], None);
                drop(a);
                kill_watched(&tree, &child, &exited);
            });
        }
        {
            let live = Arc::downgrade(&self.live);
            let (tree, stdin) = (tree.clone(), stdin.clone());
            let (child, exited, sink, adapter, done, answered, verdict) = (child.clone(), exited.clone(), sink.clone(), adapter.clone(), reader_done.clone(), answered.clone(), verdict.clone());
            let err_done = err_done.clone();
            thread::spawn(move || {
                let code = loop {
                    if let Some(st) = watched_exit(&tree, &child, &exited) {
                        break st.code();
                    }
                    thread::sleep(Duration::from_millis(40));
                };
                stdin.lock().unwrap().take();
                drop(folder_use);
                if let Some(live) = live.upgrade() {
                    live.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                }
                // let the readers hand over what the program printed last (stdout's events, stderr's reason)
                let deadline = Instant::now() + Duration::from_millis(800);
                while !(done.load(Ordering::SeqCst) && err_done.load(Ordering::SeqCst)) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                let a = adapter.lock().unwrap();
                let (mid_turn, err, said) = {
                    // code 0 is an orderly close: what it printed at start (a config warning) is no reason
                    let raw = exit_why(code, &tail.lock().unwrap());
                    match verdict.lock().unwrap().take() {
                        // the start deadline ended it, and already said so
                        Some(why) => (a.adapter.in_turn(), why, true),
                        // it never spoke its protocol and refused omher's chat-mode arguments: an old version
                        // an orderly close (code 0) failed nothing: no reason, whatever it printed
                        None if code == Some(0) => (a.adapter.in_turn(), String::new(), true),
                        None if !answered.load(Ordering::SeqCst) && !a.adapter.unrecognized() && refused_chat_mode(&raw) => (a.adapter.in_turn(), no_chat_mode(a.adapter.name()), false),
                        None => (a.adapter.in_turn(), a.adapter.explain(&raw), true),
                    }
                };
                let mut events = Vec::new();
                if !said {
                    events.push(ev("session.error", json!({"kind": "no_chat_mode", "message": err})));
                }
                if mid_turn {
                    events.push(exit_turn_end(code, &err));
                }
                enqueue(&sink, events, Some((code, err)));
                drop(a);
                flush_output(&sink);
            });
        }
        flush_output(&sink);
        Ok(id)
    }

    /// One thing the person did in chat `id`.
    pub fn input(&self, id: u32, input: Input) -> Result<(), String> {
        let dsh = self.dsh.lock().unwrap().get(&id).cloned();
        if let Some(chat) = dsh {
            return chat.input(input);
        }
        let (adapter, stdin, sink) = {
            let g = self.live.lock().unwrap();
            let s = g.get(&id).ok_or("no such session")?;
            (s.adapter.clone(), s.stdin.clone(), s.sink.clone())
        };
        let mut a = adapter.lock().unwrap();
        let permit = reserve_input(&stdin)?;
        let step = a.on_input(input)?;
        if !step.write.is_empty() {
            permit.send(frame(&step.write));
        } else {
            drop(permit);
        }
        enqueue(&sink, step.events, None);
        drop(a);
        flush_output(&sink);
        Ok(())
    }

    /// Stop the program (stdin closed, then hang-up, then a hard kill after a grace period) and forget it.
    pub fn close(&self, id: u32) {
        let mut closing = self.closing.lock().unwrap();
        closing.retain(|h| !h.is_finished());
        if let Some(chat) = self.dsh.lock().unwrap().remove(&id) {
            closing.push(thread::spawn(move || chat.stop(Duration::from_millis(1500))));
        }
        let live = self.live.lock().unwrap().remove(&id);
        if let Some(s) = live {
            s.stdin.lock().unwrap_or_else(|e| e.into_inner()).take();
            closing.push(thread::spawn(move || stop(s, Duration::from_millis(1500))));
        }
    }

    pub fn close_all(&self) {
        // the quit path: a thread that panicked holding a table must not keep its chats running past omher
        let mut closing = self.closing.lock().unwrap_or_else(|e| e.into_inner());
        let all: Vec<ChatLive> = self.live.lock().unwrap_or_else(|e| e.into_inner()).drain().map(|(_, s)| s).collect();
        let dsh: Vec<DshChat> = self.dsh.lock().unwrap_or_else(|e| e.into_inner()).drain().map(|(_, c)| c).collect();
        let mut handles: Vec<_> = all.into_iter().map(|s| thread::spawn(move || stop(s, Duration::from_millis(400)))).collect();
        handles.extend(dsh.into_iter().map(|c| thread::spawn(move || c.stop(Duration::from_millis(400)))));
        handles.append(&mut closing);
        drop(closing);
        for h in handles {
            let _ = h.join();
        }
    }

    #[cfg(test)]
    pub fn count(&self) -> usize {
        self.live.lock().unwrap().len() + self.dsh.lock().unwrap().len()
    }

    /// A thread panicked while holding both chat tables (quit_cleanup's test).
    #[cfg(test)]
    pub(crate) fn poison_for_test(&self) {
        crate::poison_for_test(&self.live);
        crate::poison_for_test(&self.dsh);
    }
}

fn stop(s: ChatLive, grace: Duration) {
    // closing stdin is pi's and Codex's orderly shutdown; Claude Code's -p ends on EOF too. The writer
    // thread closes it once it has nothing left to write (a stuck write ends when the program does).
    drop(s.stdin.lock().unwrap_or_else(|e| e.into_inner()).take());
    let deadline = Instant::now() + Duration::from_millis(300).min(grace);
    while !s.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    if !s.exited.load(Ordering::SeqCst) {
        while_unreaped(&s.child, &s.exited, |_| signal_group(Some(s.pid), false));
        // Windows has no hang-up: the whole tree goes now (cmd.exe and the node.exe behind an npm shim)
        #[cfg(not(unix))]
        kill_watched(&s.tree, &s.child, &s.exited);
    }
    let deadline = Instant::now() + grace;
    while !s.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(25));
    }
    if !s.exited.load(Ordering::SeqCst) {
        kill_watched(&s.tree, &s.child, &s.exited);
        let deadline = Instant::now() + Duration::from_millis(400);
        while !s.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    // Private checkout only: these tests require withheld recorded CLI inputs and replay golden data.
    // - a_claude_subagents_approval_names_the_subagent
    // - a_claude_turn_stopped_with_a_subagent_out_ends_that_subagent_cancelled
    // - a_codex_helper_finishing_does_not_end_the_persons_turn
    // - a_codex_helpers_ask_outlives_the_persons_turn_while_the_helper_runs
    // - a_codex_helpers_text_is_never_codexs_own_answer
    // - an_ask_inside_a_codex_helper_names_the_helper
    // - an_edit_codex_hands_to_its_subagent_has_its_diff
    // - an_omo_foreground_batch_ends_each_row_with_its_own_answer_and_model
    // - an_omo_row_without_its_own_record_ends_with_no_answer_never_another_ones
    // - an_omo_single_foreground_task_ends_with_its_answer
    // - chat_contract_a_refused_follow_up_leaves_the_running_turn_alone
    // - chat_contract_claude_invalid_action_cannot_consume_or_expand_an_approval
    // - chat_contract_codex_free_text_is_one_answer
    // - chat_contract_codex_handshake_failures_never_lose_or_retarget_a_queued_turn
    // - chat_contract_codex_keeps_all_questions_and_literal_text
    // - chat_contract_codex_late_steer_refusal_is_not_success
    // - chat_contract_model_changes_cannot_keep_unavailable_effort
    // - chat_contract_other_adapters_reject_a_choice_the_card_did_not_offer
    // - chat_contract_terminal_approval_preserves_newlines_and_late_arguments
    // - claude_and_pi_steer_into_the_running_turn
    // - claude_mode_and_effort_use_its_own_control_requests
    // - claude_reads_an_attached_file_without_a_card_and_asks_for_anything_else
    // - claude_rewind_takes_back_the_last_message_through_its_own_rewind_conversation
    // - claude_says_how_much_still_runs_in_the_background
    // - claude_stop_with_a_queued_message_runs_it_next_as_its_own_turn
    // - claude_subagents_come_out_as_one_row_each_with_their_own_answer
    // - claude_thinking_text_is_kept_and_a_marker_without_text_stays_empty
    // - claude_two_file_edit_shows_each_change_and_one_todo_list_that_updates_in_place
    // - codex_a_message_sent_mid_turn_waits_until_codex_records_it
    // - codex_cannot_replace_a_gone_thread_and_send_what_waited
    // - codex_gets_pictures_as_local_image_items_even_when_queued_before_the_thread
    // - codex_helpers_come_out_as_subagent_lines
    // - codex_mode_and_effort_go_with_every_turn
    // - codex_new_thread_refused_ends_the_waiting_turn
    // - codex_plan_reasoning_and_file_changes_come_out_in_the_same_shapes
    // - codex_rewind_reverts_the_thread_before_the_last_turn
    // - codex_steer_is_its_own_turn_steer_on_the_running_turn
    // - codex_stop_before_the_turn_has_an_id_still_stops_it
    // - codex_stop_leaves_the_command_running_and_its_late_end_comes_after_the_turn
    // - codex_stop_while_a_helper_runs_names_the_persons_turn
    // - delete_before_taken_never_reaches_the_agent_and_a_steer_waits_until_taken
    // - modes_never_include_one_that_skips_approvals_or_lifts_the_sandbox
    // - offered_choice_approval_dies_on_stop_and_on_the_right_resolution_only
    // - offered_choice_decline_is_different_from_cancel_and_session_is_explicit
    // - offered_choice_network_scope_is_visible
    // - offered_choice_no_card_for_foreign_ended_or_obscured_requests
    // - offered_choice_only_the_advertised_authorization_and_complete_shell_text
    // - omo_failure_with_no_retry_ends_once_with_the_providers_message
    // - omo_retry_of_its_own_is_one_turn_that_ends_once_with_omos_reason
    // - omo_says_what_still_runs_in_the_background
    // - omo_status_after_its_turn_ended_is_not_shown
    // - omo_stop_during_a_command_ends_interrupted
    // - omo_subagents_come_out_as_rows_and_end_when_omo_says_they_finished
    // - omos_todo_list_is_the_turns_checklist_never_a_step_with_its_json
    // - real_agent_reads_attached_files
    // - real_claude_10_close_mid_command_has_no_turn_end_from_the_agent
    // - real_claude_11_a_model_picked_mid_turn_is_for_the_next_turn
    // - real_claude_1_plain_answer
    // - real_claude_2_bash_deny_once_session
    // - real_claude_3_write_and_edit_show_the_file_and_diff_size
    // - real_claude_4_a_background_task_finishing_does_not_end_the_next_turn
    // - real_claude_4_stop_mid_command_withdraws_the_card_and_ends_interrupted
    // - real_claude_5_ask_user_question_becomes_a_question_card
    // - real_claude_6_bad_command_is_a_calm_failed_step_not_a_failed_turn
    // - real_claude_7_model_switch_shows_the_label
    // - real_claude_8_resume_reports_the_same_session
    // - real_claude_9_a_message_sent_mid_turn_waits_until_claude_code_takes_it
    // - real_claude_9_init_reports_commands_mode_efforts_and_context
    // - real_claude_ask_a_background_subagent_left_open_at_the_turns_end_can_still_be_answered
    // - real_claude_background_subagent_row_names_its_model
    // - real_claude_init_names_models_by_their_label_and_session
    // - real_claude_late_subagent_ask_after_the_turn_is_answered_with_no_turn_running
    // - real_claude_late_subagent_ask_is_withdrawn_by_stop_and_by_the_subagents_end
    // - real_claude_signed_out_says_how_to_sign_in
    // - real_claude_stop_after_the_turn_stops_its_background_command
    // - real_codex_1_plain_answer
    // - real_codex_2_card_keeps_the_wrapper_and_the_offered_choices
    // - real_codex_3_file_change_card_and_diff_summary
    // - real_codex_4_stop_closes_the_open_card_and_ends_interrupted
    // - real_codex_5_answer_after_the_turn_ended_starts_a_new_turn
    // - real_codex_5_question_in_a_message_becomes_a_question_card
    // - real_codex_6_bad_command_fails_its_step_only
    // - real_codex_7_model_applies_to_the_next_turn
    // - real_codex_8_reopen_resumes_the_thread
    // - real_codex_init_reads_thread_model_label_and_policy
    // - real_codex_signed_out_says_how_to_sign_in
    // - real_omo_9_a_follow_up_waits_in_its_queue_until_omo_takes_it
    // - real_omo_9_reports_levels_commands_and_context
    // - real_omo_plain_answer_through_the_pi_adapter
    // - real_omp_1_plain_ends_once_and_ignores_its_own_extras
    // - real_omp_2_tool_approval_select_maps_to_deny_once_session
    // - real_omp_3_write_card_names_the_file
    // - real_omp_4_abort_ends_interrupted_once
    // - real_omp_5_6_7_question_error_and_model
    // - real_pi_1_plain_answer_ends_on_agent_end
    // - real_pi_2_bash_runs_show_the_commands
    // - real_pi_3_write_and_edit
    // - real_pi_4_abort_ends_interrupted
    // - real_pi_5_question_is_plain_text
    // - real_pi_6_bad_command_fails_its_step_only
    // - real_pi_7_model_switch
    // - real_pi_signed_out_says_how_to_sign_in
    // - real_streams_end_their_turns_and_say_nothing_outside_one
    // - send_now_is_one_stop_then_the_held_message_goes_first
    // - the_plan_approval_shows_the_plan_as_text
    use super::*;

    #[cfg(unix)]
    #[test]
    fn quitting_between_rule_preparation_and_launch_refuses_the_probe() {
        crate::tests::in_own_process("agent_chat::tests::quitting_between_rule_preparation_and_launch_refuses_the_probe", || {
            let cmd = command_for(&["/bin/echo".into(), "ready".into()], &std::env::temp_dir(), None, &[]).unwrap();
            crate::session_end::exiting();
            assert_eq!(rule_listing(cmd, Duration::from_secs(2)), None);
        });
    }

    /// The reason in a program's stderr: its last useful line ([`exit_lines`]), else nothing.
    fn exit_reason(tail: &str) -> String {
        exit_lines(tail).pop().unwrap_or_default()
    }

    /// Whether agent `id` takes [`Input::Steer`] (mirrors `STEERS` in src/sessions/controls.ts; the adapters
    /// themselves refuse it otherwise). Kept in the test module: the boundary test reads the production code as
    /// everything before the first `#[cfg(test)]`.
    fn steers(id: &str) -> bool {
        matches!(id, "claude" | "codex" | "pi" | "omp" | "omo")
    }

    /// A stand-in rule listing: `/bin/sh -c <script>` prints its first listing, or with the variable set its second.
    #[cfg(unix)]
    fn rules_with(script: &str) -> Result<(String, String), String> {
        fn build(l: &str) -> Option<String> {
            l.strip_prefix("rules:").map(|r| r.trim().to_string())
        }
        fn kept(_first: &str, rules: &str, again: &str) -> bool {
            again.trim() == format!("kept {rules}")
        }
        let probe = RuleProbe { args: &[], var: "OMHER_TEST_RULES_VAR", build, kept };
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let argv: Vec<OsString> = vec!["/bin/sh".into(), "-c".into(), script.into()];
        agent_rules(&probe, "OpenCode", &argv, &tmp, &std::env::var_os("PATH").unwrap(), &[])
    }

    #[test]
    #[cfg(unix)]
    fn a_rule_listing_requires_both_eof_and_success_before_one_deadline() {
        let run = |script: &str, timeout: Duration| {
            let args = ["/bin/sh".into(), "-c".into(), script.into()];
            let cmd = command_for(&args, &std::env::temp_dir(), None, &[]).unwrap();
            rule_listing(cmd, timeout)
        };
        let generous = Duration::from_secs(5);
        assert_eq!(run("printf rules; exec 1>&-; exit 0", generous).as_deref(), Some("rules"));
        assert_eq!(run("printf rules; exec 1>&-; exit 2", generous), None);
        assert_eq!(run("head -c 262144 /dev/zero", generous).unwrap().len(), 262144);
        assert!(run("head -c 16777217 /dev/zero", generous).is_none());
        assert_eq!(run("printf partial; (sleep 0.05; printf done) & exit 0", generous).as_deref(), Some("partialdone"));
        let short = Duration::from_millis(100);
        for script in [
            "printf rules; exec 1>&-; exec sleep 10",
            "printf rules; sleep 10 & exit 0",
        ] {
            let start = Instant::now();
            assert_eq!(run(script, short), None);
            assert!(start.elapsed() < generous, "listing exceeded its deadline");
        }
    }

    #[test]
    #[cfg(unix)]
    fn an_agent_starts_only_with_rules_it_listed_and_kept() {
        let ok = r#"if [ -n "$OMHER_TEST_RULES_VAR" ]; then echo "kept $OMHER_TEST_RULES_VAR"; else echo "rules: R1"; fi"#;
        assert_eq!(rules_with(ok), Ok(("OMHER_TEST_RULES_VAR".to_string(), "R1".to_string())));
        // each doubt refuses the start with the one plain sentence
        for bad in [
            "exit 1",                                                                                // the listing failed
            "echo 'Error: Config file is not valid JSON'",                                           // nothing it can read
            r#"if [ -n "$OMHER_TEST_RULES_VAR" ]; then echo "kept other"; else echo "rules: R1"; fi"#, // not kept
            r#"if [ -n "$OMHER_TEST_RULES_VAR" ]; then exit 1; else echo "rules: R1"; fi"#,           // second listing failed
        ] {
            assert_eq!(rules_with(bad), Err(crate::acp_chat::NO_RULES.to_string()), "{bad}");
        }
    }

    /// A listed pattern or agent name is not trusted config text: no second listing with a file/env token that
    /// the CLI would substitute before the preservation proof can run.
    #[test]
    #[cfg(unix)]
    fn a_config_token_refuses_before_the_second_listing() {
        let dir = std::env::temp_dir().join(format!("omher-token-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let absent = dir.join("not-a-file.txt");
        assert!(!absent.exists());
        for id in ["opencode"] {
            let row = acp_agent(id).unwrap();
            let probe = row.rules.as_ref().unwrap();
            let primary = "build";
            for token in [format!("${{file:{}}}", absent.display()), format!("{{file:{}}}", absent.display()), "${env:HOME}".into(), "{env:HOME}".into()] {
                let first = format!("{primary} (primary)\n{}\n", json!([{"permission":"bash", "pattern":token, "action":"deny"}]));
                // /bin/sh is a listing stand-in only: the marker would be written before the second listing's
                // config was parsed. No file named by the token exists, and no second process is started.
                let marker = dir.join("listed-again");
                let script = format!("if [ -n \"${}\" ]; then printf again > '{}'; exit 1; fi; printf '%s' '{}'", probe.var, marker.display(), first);
                let argv = ["/bin/sh".into(), "-c".into(), script.into()];
                assert_eq!(agent_rules(probe, row.label, &argv, &dir, &std::env::var_os("PATH").unwrap(), &[]), Err(no_rules(row.label)));
                assert!(!marker.exists(), "{id}: second listing ran for {token}");
                assert!(!absent.exists());
            }
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    impl Input {
        /// A message with text only.
        pub fn send(text: impl Into<String>) -> Input {
            Input::Send { text: text.into(), images: vec![], id: String::new() }
        }
    }

    fn fixture(name: &str) -> Vec<String> {
        let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join(name);
        std::fs::read_to_string(p).unwrap().lines().filter(|l| !l.trim().is_empty()).map(String::from).collect()
    }

    /// Feed every line, collecting events and what the adapter wrote back.
    fn run(a: &mut dyn Adapter, lines: &[String]) -> Step {
        let mut all = Step::default();
        for l in lines {
            let st = a.on_line(l);
            all.write.extend(st.write);
            all.events.extend(st.events);
        }
        all
    }

    fn names(events: &[Event]) -> Vec<String> {
        events.iter().map(|e| s(e, "event")).collect()
    }

    fn text_of(events: &[Event], name: &str) -> Vec<String> {
        events.iter().filter(|e| s(e, "event") == name).map(|e| s(e, "text")).collect()
    }

    // ---- Claude Code: fixtures recorded from a real `claude -p` stream-json run (2.1.319) -------

    #[test]
    fn claude_start_initializes_and_send_writes_a_user_message() {
        let mut c = Claude::default();
        let st = c.start();
        let init: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(init["type"], "control_request");
        assert_eq!(init["request"]["subtype"], "initialize");
        let st = c.on_input(Input::send("say hi")).unwrap();
        assert_eq!(names(&st.events), ["turn.start"]);
        let msg: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(msg["type"], "user");
        assert_eq!(msg["message"]["content"][0]["text"], "say hi");
        assert!(c.in_turn());
    }

    #[test]
    fn claude_say_hi_streams_deltas_then_one_message_then_done() {
        let mut c = Claude::default();
        c.start();
        c.on_input(Input::send("say hi")).unwrap();
        let st = run(&mut c, &fixture("claude-hi.jsonl"));
        let info = st.events.iter().find(|e| s(e, "event") == "session.info").unwrap();
        assert_eq!(s(info, "agent_session"), "eee5079a-c52e-4526-b633-f3d8cb7d6394");
        assert_eq!(text_of(&st.events, "delta").concat(), "Hi. Ready when you are.");
        assert_eq!(text_of(&st.events, "message"), ["Hi. Ready when you are."]);
        let end = st.events.last().unwrap();
        assert_eq!((s(end, "event"), s(end, "outcome")), ("turn.end".into(), "done".into()));
        assert!(!c.in_turn());
        // nothing to answer in a plain turn; only the context read after it
        let w: Vec<Value> = st.write.iter().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!(w.iter().map(|v| v["request"]["subtype"].clone()).collect::<Vec<_>>(), [json!("get_context_usage")], "{:?}", st.write);
    }

    #[test]
    fn claude_approval_round_trip_from_a_real_write_tool_call() {
        let mut c = Claude::new("/w/t14");
        c.start();
        c.on_input(Input::send("write note.txt")).unwrap();
        let lines = fixture("claude-approve.jsonl");
        let at = lines.iter().position(|l| l.contains("\"can_use_tool\"")).unwrap();
        let st = run(&mut c, &lines[..=at]);
        // the tool shows on the progress line before the card
        let tool = st.events.iter().find(|e| s(e, "event") == "tool.start").unwrap();
        assert_eq!(s(tool, "name"), "patch");
        // the file relative to the session folder, with its line count
        assert_eq!(s(tool, "detail"), "note.txt +1");
        let card = st.events.last().unwrap();
        assert_eq!(s(card, "event"), "approval.request");
        assert_eq!(s(card, "title"), "Allow Write to change note.txt?");
        assert_eq!(s(card, "cwd"), "/w/t14");
        assert_eq!(card["choices"], json!(["deny", "once", "session"]));
        let rid = s(card, "request_id");

        let ans = c.on_input(Input::Approve { request_id: rid.clone(), choice: "once".into() }).unwrap();
        let resp: Value = serde_json::from_str(&ans.write[0]).unwrap();
        assert_eq!(resp["type"], "control_response");
        assert_eq!(resp["response"]["request_id"], rid);
        assert_eq!(resp["response"]["response"]["behavior"], "allow");
        assert_eq!(resp["response"]["response"]["updatedInput"]["content"], "ok");
        // answered once only
        assert!(c.on_input(Input::Approve { request_id: rid, choice: "once".into() }).is_err());

        let rest = run(&mut c, &lines[at + 1..]);
        let ends: Vec<&Event> = rest.events.iter().filter(|e| s(e, "event") == "tool.end").collect();
        assert_eq!(ends.len(), 1);
        assert_eq!(ends[0]["ok"], true);
        assert_eq!(text_of(&rest.events, "message"), ["done"]);
        assert_eq!(s(rest.events.last().unwrap(), "outcome"), "done");
    }

    #[test]
    fn claude_deny_and_allow_for_session_answers() {
        let req = r#"{"type":"control_request","request_id":"r1","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash","input":{"command":"rm -rf build"},"permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"rm -rf build"}],"behavior":"allow","destination":"session"}],"tool_use_id":"t1"}}"#;
        let mut c = Claude::default();
        let card = c.on_line(req).events.remove(0);
        assert_eq!(s(&card, "title"), "Run this command?");
        assert_eq!(s(&card, "command"), "rm -rf build");
        let deny: Value = serde_json::from_str(&c.on_input(Input::Approve { request_id: "r1".into(), choice: "deny".into() }).unwrap().write[0]).unwrap();
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        c.on_line(req);
        let sess: Value = serde_json::from_str(&c.on_input(Input::Approve { request_id: "r1".into(), choice: "session".into() }).unwrap().write[0]).unwrap();
        assert_eq!(sess["response"]["response"]["behavior"], "allow");
        assert_eq!(sess["response"]["response"]["updatedPermissions"][0]["destination"], "session");
        c.on_line(req);
        assert!(c.on_input(Input::Approve { request_id: "r1".into(), choice: "always".into() }).is_err());
    }

    #[test]
    fn claude_esc_sends_its_own_interrupt_and_the_turn_ends_interrupted() {
        let mut c = Claude::default();
        c.start();
        c.on_input(Input::send("write a long story")).unwrap();
        let st = c.on_input(Input::Interrupt).unwrap();
        let req: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(req["type"], "control_request");
        assert_eq!(req["request"]["subtype"], "interrupt");
        let rest = run(&mut c, &fixture("claude-interrupt.jsonl"));
        let end = rest.events.last().unwrap();
        assert_eq!((s(end, "event"), s(end, "outcome")), ("turn.end".into(), "interrupted".into()));
    }

    #[test]
    fn claude_refuses_unknown_control_requests_and_reads_models_from_initialize() {
        let mut c = Claude::default();
        let st = c.on_line(r#"{"type":"control_request","request_id":"h1","request":{"subtype":"hook_callback","callback_id":"x"}}"#);
        let r: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(r["response"]["subtype"], "error");
        assert!(st.events.is_empty());
        c.start();
        let st = c.on_line(r#"{"type":"control_response","response":{"subtype":"success","request_id":"omher-init-1","response":{"models":[{"value":"opus","displayName":"Opus 5.5","description":"x"},{"value":"haiku","displayName":"Haiku 5.5","description":"y"}]}}}"#);
        assert_eq!(st.events[0]["options"][1], json!({"id": "haiku", "label": "Haiku 5.5", "detail": "y"}));
        let m: Value = serde_json::from_str(&c.on_input(Input::Model { model: "haiku".into() }).unwrap().write[0]).unwrap();
        assert_eq!(m["request"], json!({"subtype": "set_model", "model": "haiku"}));
    }

    #[test]
    fn claude_ignores_subagent_text_and_ends_errors_with_the_reason() {
        let mut c = Claude::default();
        c.on_input(Input::send("x")).unwrap();
        let st = c.on_line(r#"{"type":"assistant","parent_tool_use_id":"toolu_1","message":{"id":"m","content":[{"type":"text","text":"inner"}]}}"#);
        assert!(st.events.is_empty());
        let st = c.on_line(r#"{"type":"result","subtype":"error_during_execution","is_error":true,"terminal_reason":"error","errors":["API Error: 529 overloaded"]}"#);
        assert_eq!(st.events[0], json!({"event": "turn.end", "outcome": "error", "error": "API Error: 529 overloaded"}));
    }

    // ---- Codex app-server (fixture from the protocol schema, codex-rs/app-server-protocol) --------

    #[test]
    fn chat_contract_diff_markers_are_content_after_a_hunk_header() {
        let diff = "--- before\n+++ after\n@@ -1 +1 @@\n---old\n+++new\n";
        assert_eq!(unified_counts(diff), (1, 1));
        let files = codex_diff(&json!({"changes":[{"path":"test","kind":{"type":"update"},"diff":diff}]}), "/");
        assert_eq!(files[0]["lines"], json!(["@@ -1 +1 @@", "---old", "+++new"]));
    }

    #[test]
    fn chat_contract_claude_shows_no_card_for_obscured_requests() {
        let rlo = "\u{202e}";
        let cases = [
            ("/w/proj", "Write", json!({"file_path": format!("/w/proj/a{rlo}txt.sh"), "content": "x"}), ""),
            ("/w/proj", "mcp__x__y", json!({"note": format!("ok{rlo}")}), ""),
            ("/w/proj", "WebFetch", json!({"url": "https://example.com/\u{1b}[2K"}), ""),
            ("/w/proj", "ExitPlanMode", json!({"plan": format!("1. keep{rlo}")}), ""),
            ("/w/proj", "Read", json!({"file_path": "/w/proj/a"}), "Read\u{202e}"),
            ("/w/pr\u{202e}oj", "Bash", json!({"command": "ls"}), ""),
        ];
        let carded: Vec<&str> = cases.into_iter().filter_map(|(cwd, name, input, shown)| {
            let mut c = Claude::new(cwd);
            let st = c.on_line(&json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool",
                "tool_name":name,"display_name":shown,"input":input}}).to_string());
            if c.pending("r") || !of(&st.events, "approval.request").is_empty() {
                return Some(name);
            }
            assert_eq!(written(&st)[0]["response"]["response"]["behavior"], "deny", "{name}");
            None
        }).collect();
        assert_eq!(carded, Vec::<&str>::new(), "a card was offered on text the person cannot see as it is");
    }

    /// The page answers a card by the id the session gave it, never by Claude Code's own request id: a request that
    /// repeats an id still waiting withdraws that card, and only the card showing the new request can allow it.
    #[test]
    fn chat_contract_claude_repeated_request_id_cannot_be_answered_through_the_card_it_replaced() {
        let mut a = ActiveChat {adapter:adapter_for("claude","/w/proj",None).unwrap(),scope:1,sequence:0,cards:HashMap::new()};
        let ask = |command: &str| json!({"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool",
            "tool_name":"Bash","input":{"command":command}}}).to_string();
        let first = s(&a.on_line(&ask("ls")).events[0], "request_id");
        let again = a.on_line(&ask("rm -rf build"));
        assert_eq!(of(&again.events, "prompt.expired")[0]["request_id"], first);
        let card = of(&again.events, "approval.request")[0];
        assert_eq!(card["command"], "rm -rf build");
        let second = s(card, "request_id");
        assert!(a.on_input(Input::Approve { request_id: first, choice: "once".into() }).is_err());
        let allowed = a.on_input(Input::Approve { request_id: second, choice: "once".into() }).unwrap();
        assert_eq!(written(&allowed)[0]["response"]["response"]["updatedInput"]["command"], "rm -rf build");
    }

    #[test]
    fn offered_choice_pi_preserves_multiline_text_and_limits_session_grants() {
        let mut p = Pi::default();
        let st = p.on_line(&json!({"type":"extension_ui_request","id":"r","method":"select",
            "title":"Allow tool: bash\nCommand: first\n  second  \nthird",
            "options":["Approve","Approve all for this session","Deny"]}).to_string());
        assert_eq!(st.events[0]["command"],"first\n  second  \nthird");
        assert_eq!(st.events[0]["choices"],json!(["deny","once"]));
    }

    #[test]
    fn chat_contract_stop_expires_the_same_public_id_the_card_shows() {
        let mut a = ActiveChat {adapter:adapter_for("opencode","/w",None).unwrap(),scope:1,sequence:0,cards:HashMap::new()};
        a.adapter.start();
        a.on_line(r#"{"id":1,"result":{"protocolVersion":1,"agentCapabilities":{}}}"#);
        a.on_line(r#"{"id":2,"result":{"sessionId":"s"}}"#);
        a.on_input(Input::send("go")).unwrap();
        let card = a.on_line(r#"{"id":"r","method":"session/request_permission","params":{"sessionId":"s","toolCall":{"kind":"execute","rawInput":{"command":"echo hello"}},"options":[{"optionId":"n","kind":"reject_once"},{"optionId":"y","kind":"allow_once"}]}}"#);
        let id = s(&card.events[0], "request_id");
        let stopped = a.on_input(Input::Interrupt).unwrap();
        assert_eq!(of(&stopped.events, "prompt.expired")[0]["request_id"], id);
        assert!(a.cards.is_empty());
        assert!(a.on_input(Input::Approve{request_id:id,choice:"once".into()}).is_err());
    }

    #[test]
    fn chat_contract_no_omo_task_without_proof_of_session() {
        let p = omo_pi();
        assert!(p.session.is_empty());
        assert!(p.omo_record("st_01a1d076").is_none());
    }

    #[test]
    fn codex_handshake_thread_then_turn_with_command_approval() {
        let mut x = Codex::new("/w/proj", None);
        let st = x.start();
        let init: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!((init["id"].as_u64(), s(&init, "method")), (Some(1), "initialize".to_string()));
        assert_eq!(init["params"]["clientInfo"]["name"], "omher");
        // text typed before the thread exists waits for it
        let st = x.on_input(Input::send("run the tests")).unwrap();
        assert_eq!(names(&st.events), ["turn.start"]);
        assert!(st.write.is_empty());

        let lines = fixture("codex-turn.jsonl");
        let st = run(&mut x, &lines[..2]);
        let sent: Vec<Value> = st.write.iter().map(|w| serde_json::from_str(w).unwrap()).collect();
        assert_eq!(s(&sent[0], "method"), "initialized");
        assert_eq!(sent[1]["method"], "thread/start");
        assert_eq!(sent[1]["params"]["cwd"], "/w/proj");
        assert_eq!(sent[2]["method"], "model/list");
        assert_eq!(sent[3]["method"], "skills/list");
        assert_eq!(sent[4]["method"], "turn/start");
        assert_eq!(sent[4]["params"]["threadId"], "thr_1");
        assert_eq!(sent[4]["params"]["input"][0]["text"], "run the tests");
        assert_eq!(s(&st.events[0], "agent_session"), "thr_1");
        assert_eq!(s(&st.events[0], "model"), "gpt-6.1-sol");

        let at = lines.iter().position(|l| l.contains("requestApproval")).unwrap();
        let st = run(&mut x, &lines[2..=at]);
        let tool = st.events.iter().find(|e| s(e, "event") == "tool.start").unwrap();
        assert_eq!((s(tool, "name"), s(tool, "detail")), ("terminal".into(), "pnpm test".into()));
        let card = st.events.last().unwrap();
        assert_eq!(s(card, "title"), "Run this command?");
        assert_eq!(s(card, "command"), "pnpm test");
        let ans = x.on_input(Input::Approve { request_id: s(card, "request_id"), choice: "session".into() }).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&ans.write[0]).unwrap(), json!({"id": 90, "result": {"decision": "acceptForSession"}}));

        let st = run(&mut x, &lines[at + 1..]);
        assert_eq!(text_of(&st.events, "delta").concat(), "All 12 tests pass.");
        assert_eq!(text_of(&st.events, "message"), ["All 12 tests pass."]);
        assert_eq!(st.events.iter().find(|e| s(e, "event") == "tool.end").unwrap()["ok"], true);
        assert_eq!(st.events.last().unwrap(), &json!({"event": "turn.end", "outcome": "done"}));
    }

    #[test]
    fn codex_interrupt_decline_and_unknown_requests() {
        let mut x = Codex::new("/w", None);
        x.start();
        run(&mut x, &fixture("codex-turn.jsonl")[..2]);
        x.on_input(Input::send("go")).unwrap();
        x.on_line(r#"{"method":"turn/started","params":{"threadId":"thr_1","turn":{"id":"turn_9","status":"inProgress","items":[]}}}"#);
        let st = x.on_input(Input::Interrupt).unwrap();
        let req: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(req["method"], "turn/interrupt");
        assert_eq!(req["params"], json!({"threadId": "thr_1", "turnId": "turn_9"}));
        let st = x.on_line(r#"{"method":"turn/completed","params":{"threadId":"thr_1","turn":{"id":"turn_9","status":"interrupted","items":[],"error":null}}}"#);
        assert_eq!(st.events[0], json!({"event": "turn.end", "outcome": "interrupted"}));

        let late = x.on_line(r#"{"id":"late","method":"item/fileChange/requestApproval","params":{"threadId":"thr_1","turnId":"turn_9","itemId":"i9"}}"#);
        assert!(late.events.is_empty());
        assert_eq!(written(&late)[0]["result"]["decision"], "decline");
        x.on_input(Input::send("edit")).unwrap();
        x.on_line(r#"{"method":"turn/started","params":{"threadId":"thr_1","turn":{"id":"t"}}}"#);
        let st = x.on_line(r#"{"id":"77","method":"item/fileChange/requestApproval","params":{"threadId":"thr_1","turnId":"t","itemId":"i9","startedAtMs":1}}"#);
        let rid = s(&st.events[0], "request_id");
        let ans: Value = serde_json::from_str(&x.on_input(Input::Approve { request_id: rid, choice: "deny".into() }).unwrap().write[0]).unwrap();
        assert_eq!(ans, json!({"id": "77", "result": {"decision": "decline"}}));
        let st = x.on_line(r#"{"id":5,"method":"item/tool/requestUserInput","params":{}}"#);
        assert_eq!(serde_json::from_str::<Value>(&st.write[0]).unwrap(), json!({"id": 5, "result": {"answers": {}}}));
        let st = x.on_line(r#"{"id":6,"method":"item/permissions/requestApproval","params":{}}"#);
        assert_eq!(serde_json::from_str::<Value>(&st.write[0]).unwrap()["error"]["code"], -32601);
    }

    // ---- pi / oh-my-pi `--mode rpc` (fixture from pi-mono docs/rpc*.md, docs/json.md) -------------

    #[test]
    fn pi_prompt_streams_tools_and_settles() {
        let mut p = Pi::default();
        let st = p.start();
        let w: Vec<Value> = st.write.iter().map(|l| serde_json::from_str(l).unwrap()).collect();
        assert_eq!((s(&w[0], "type"), s(&w[1], "type")), ("get_state".into(), "get_available_models".into()));
        let st = p.on_input(Input::send("list the ts files")).unwrap();
        let cmd: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!((s(&cmd, "type"), s(&cmd, "message")), ("prompt".into(), "list the ts files".into()));
        assert_eq!(names(&st.events), ["turn.start"]);
        let st = run(&mut p, &fixture("pi-turn.jsonl"));
        assert_eq!(s(&st.events[0], "model"), "Claude Sonnet 4");
        assert_eq!(st.events[1]["options"][0]["id"], "anthropic/claude-sonnet-4-20250514");
        let tool = st.events.iter().find(|e| s(e, "event") == "tool.start").unwrap();
        assert_eq!((s(tool, "name"), s(tool, "detail")), ("terminal".into(), "ls src/*.ts".into()));
        assert_eq!(text_of(&st.events, "delta").concat(), "Two files: a.ts and b.ts.");
        assert_eq!(text_of(&st.events, "message"), ["Two files: a.ts and b.ts."]);
        assert_eq!(st.events.iter().filter(|e| s(e, "event") == "turn.end").count(), 1, "agent_end then agent_settled end one turn");
        assert_eq!(st.events.last().unwrap(), &json!({"event": "turn.end", "outcome": "done"}));
    }

    #[test]
    fn pi_dialogs_become_cards_and_abort_is_its_interrupt() {
        let mut p = Pi::default();
        p.on_input(Input::send("x")).unwrap();
        let st = p.on_line(r#"{"type":"extension_ui_request","id":"u1","method":"confirm","title":"Run rm -rf dist?","message":"bash: rm -rf dist"}"#);
        assert_eq!(st.events[0]["choices"], json!(["deny", "once"]));
        let ans: Value = serde_json::from_str(&p.on_input(Input::Approve { request_id: "u1".into(), choice: "deny".into() }).unwrap().write[0]).unwrap();
        assert_eq!(ans, json!({"type": "extension_ui_response", "id": "u1", "confirmed": false}));
        let st = p.on_line(r#"{"type":"extension_ui_request","id":"u2","method":"select","title":"Which branch?","options":["main","dev"]}"#);
        assert_eq!(s(&st.events[0], "event"), "clarify.request");
        let ans: Value = serde_json::from_str(&p.on_input(Input::Clarify { request_id: "u2".into(), answer: "dev".into() }).unwrap().write[0]).unwrap();
        assert_eq!(ans, json!({"type": "extension_ui_response", "id": "u2", "value": "dev"}));
        let ab: Value = serde_json::from_str(&p.on_input(Input::Interrupt).unwrap().write[0]).unwrap();
        assert_eq!(s(&ab, "type"), "abort");
        p.on_line(r#"{"type":"message_end","message":{"role":"assistant","content":[],"stopReason":"aborted"}}"#);
        let st = p.on_line(r#"{"type":"agent_end"}"#);
        assert_eq!(st.events[0], json!({"event": "turn.end", "outcome": "interrupted"}));
        // oh-my-pi's prompt_result for a run that already ended draws nothing; for a prompt no agent ran (a
        // command it handled itself) it ends the turn
        assert!(p.on_line(r#"{"type":"prompt_result","id":"omher-3","agentInvoked":true}"#).events.is_empty());
        p.on_input(Input::send("y")).unwrap();
        let st = p.on_line(r#"{"type":"prompt_result","id":"omher-9","agentInvoked":false}"#);
        assert_eq!(s(&st.events[0], "outcome"), "done");
        let m: Value = serde_json::from_str(&p.on_input(Input::Model { model: "anthropic/claude-x".into() }).unwrap().write[0]).unwrap();
        assert_eq!((s(&m, "provider"), s(&m, "modelId")), ("anthropic".into(), "claude-x".into()));
    }

    #[test]
    fn the_attachment_folder_is_one_add_dir_argument() {
        // one argv element, spaces and all, exactly the folder given: never split, never a parent
        let dir = Path::new("/Users/me/.omher/session-files/s12");
        assert_eq!(add_dir_args(&OsString::from("/opt/bin/claude"), dir), [OsString::from("--add-dir"), OsString::from("/Users/me/.omher/session-files/s12")]);
        let spaced = Path::new("/Users/Jane Doe/.omher/session-files/s3");
        assert_eq!(add_dir_args(&OsString::from("/opt/bin/claude"), spaced), [OsString::from("--add-dir"), OsString::from("/Users/Jane Doe/.omher/session-files/s3")]);
        // through `cmd.exe /c` (a Windows .cmd shim) the folder goes as cmd allows it, or not at all
        assert_eq!(add_dir_args(&OsString::from("cmd.exe"), Path::new(r"C:\Users\a&b\.omher\session-files\s1")), [OsString::from("--add-dir"), OsString::from(r"C:\Users\a^&b\.omher\session-files\s1")]);
        assert!(add_dir_args(&OsString::from("cmd.exe"), Path::new(r"C:\Users\50%\.omher\session-files\s1")).is_empty());
    }

    #[test]
    fn only_chat_agents_have_adapters() {
        let generic = crate::acp_agents::ACP_LIST.iter().map(|e| e.agent.id);
        for id in ["claude", "codex", "omo", "pi", "omp", "opencode"].into_iter().chain(generic) {
            assert!(adapter_for(id, "/w", None).is_some(), "{id}");
        }
        // DSH has no adapter: its chat is a run per message (dsh_chat); Kilo Code is no longer offered
        for id in ["omh", "grok", "dsh", "sh", "", "kilo"] {
            assert!(adapter_for(id, "/w", None).is_none(), "{id}");
        }
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir();
        assert!(c.start_agent("dsh", &tmp, Some("eee5079a-c52e-4526-b633-f3d8cb7d6394"), &[], None, |_| {}).is_err());
        for bad in ["omh", "grok", "/bin/sh", "claude -p"] {
            assert!(c.start_agent(bad, &tmp, None, &[], None, |_| {}).is_err(), "{bad}");
        }
        // Kilo Code and any other id are refused as unknown, before a program is looked up
        for gone in ["kilo", "kilo acp", "Gemini", "gemini --yolo"] {
            assert_eq!(c.start_agent(gone, &tmp, None, &[], None, |_| {}).unwrap_err(), format!("unknown agent \"{gone}\""));
        }
        assert!(c.start_agent("claude", &tmp, Some("--dangerously-skip-permissions"), &[], None, |_| {}).is_err());
        assert!(c.start_agent("opencode", &tmp, Some("ses_x --yolo"), &[], None, |_| {}).is_err());
        assert_eq!(c.count(), 0);
    }

    // ---- the live process: a stand-in agent replays the real claude stream ----------------------

    #[cfg(unix)]
    fn collect() -> (Arc<Mutex<Vec<ChatOut>>>, impl FnMut(ChatOut) + Send + 'static) {
        let out = Arc::new(Mutex::new(Vec::new()));
        let o = out.clone();
        (out, move |x| o.lock().unwrap().push(x))
    }

    #[cfg(unix)]
    fn wait_for(cond: impl Fn() -> bool, secs: u64) -> bool {
        let deadline = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < deadline {
            if cond() {
                return true;
            }
            thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[cfg(unix)]
    #[test]
    fn chat_lifetime_reaps_the_row_and_helper_before_it_can_deliver_late_output() {
        let c = ChatSessions::default();
        let (out, sink) = collect();
        let cwd = std::env::temp_dir();
        let script = r#"(trap '' HUP; sleep 1.2; echo '{"type":"agent_start"}') & exit 0"#;
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &cwd, None, &[], Box::new(Pi::default()), sink).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|e| matches!(e, ChatOut::Exit(..))), 5));
        thread::sleep(Duration::from_millis(1400));
        let leftovers = c.count();
        let accepted = c.input(id, Input::send("late")).is_ok();
        c.close_all();
        assert_eq!(leftovers, 0);
        assert!(!accepted);
        let events = out.lock().unwrap();
        assert!(matches!(events.last(), Some(ChatOut::Exit(..))));
        assert_eq!(events.iter().filter(|e| matches!(e, ChatOut::Exit(..))).count(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn chat_lifetime_reused_client_id_cannot_turn_a_late_click_into_a_second_approval() {
        let c = ChatSessions::default();
        let (out, sink) = collect();
        let script = r#"read hello; for word in first second; do
            printf '{"type":"control_request","request_id":"r","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"echo %s"}}}\n' "$word"
            read response
            case "$response" in *'"request_id":"r"'*) ;; *) exit 20;; esac
        done"#;
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &std::env::temp_dir(), None, &[], Box::new(Claude::default()), sink).unwrap();
        let cards = || out.lock().unwrap().iter().filter_map(|o| match o {
            ChatOut::Event(v) if v["event"] == "approval.request" => Some(s(v, "request_id")),
            _ => None,
        }).collect::<Vec<_>>();
        let allow = |rid: &str| c.input(id, Input::Approve {request_id: rid.to_string(), choice:"once".into()});
        assert!(wait_for(|| !cards().is_empty(), 5));
        let first = cards()[0].clone();
        assert!(c.input(id, Input::Approve{request_id:first.clone(), choice:"always".into()}).is_err());
        allow(&first).unwrap();
        assert!(wait_for(|| cards().len() == 2, 5));
        let second = cards()[1].clone();
        let stale = allow(&first);
        if stale.is_err() { allow(&second).unwrap(); }
        assert!(wait_for(|| out.lock().unwrap().iter().any(|e| matches!(e, ChatOut::Exit(Some(0), _))), 5));
        assert!(stale.is_err());
        assert_ne!(first, second);
    }

    #[cfg(unix)]
    #[test]
    fn chat_lifetime_quit_joins_an_already_started_stop() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir();
        let (out, sink) = collect();
        let script = r#"trap '' HUP TERM; echo '{"type":"agent_start"}'; while :; do sleep 1; done"#;
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Pi::default()), sink).unwrap();
        assert!(wait_for(|| !out.lock().unwrap().is_empty(), 5));
        let exited = c.live.lock().unwrap()[&id].exited.clone();
        c.close(id);
        c.close_all();
        let observed = exited.load(Ordering::SeqCst);
        assert!(wait_for(|| exited.load(Ordering::SeqCst), 5));
        assert!(observed, "shutdown returned with a live chat");
    }

    #[cfg(unix)]
    #[test]
    fn chat_lifetime_full_input_pipe_does_not_consume_a_decision() {
        struct Count(Arc<AtomicU32>);
        impl Adapter for Count {
            fn start(&mut self) -> Step {
                Step { write: vec!["x".repeat(2 * 1024 * 1024)], events: vec![] }
            }
            fn in_turn(&self) -> bool { false }
            fn on_line(&mut self, _: &str) -> Step { Step::default() }
            fn on_input(&mut self, _: Input) -> Result<Step, String> {
                self.0.fetch_add(1, Ordering::SeqCst);
                Ok(Step { write: vec!["small".into()], events: vec![] })
            }
        }
        let c = ChatSessions::default();
        let handled = Arc::new(AtomicU32::new(0));
        let tmp = std::env::temp_dir();
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), "sleep 10".into()], &tmp, None, &[], Box::new(Count(handled.clone())), |_| {}).unwrap();
        let mut accepted = 0;
        for _ in 0..INPUT_QUEUE + 2 {
            match c.input(id, Input::send("fill")) {
                Ok(()) => accepted += 1,
                Err(why) => {
                    assert!(why.contains("not reading"));
                    break;
                }
            }
        }
        let refused = c.input(id, Input::Approve {request_id:"chosen".into(), choice:"once".into()});
        c.close_all();
        assert!(refused.unwrap_err().contains("not reading"));
        assert!(accepted > 0 && accepted <= INPUT_QUEUE as u32);
        assert_eq!(handled.load(Ordering::SeqCst), accepted);
    }

    #[cfg(unix)]
    #[test]
    fn chat_lifetime_unrelated_json_cannot_cancel_the_opening_deadline() {
        let c = ChatSessions { start_deadline: Some(Duration::from_millis(300)), ..Default::default() };
        let (out, sink) = collect();
        let adapter = adapter_for("opencode", "/w", None).unwrap();
        let script = r#"read line; echo '{"ignored":true}'; sleep 8"#;
        c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &std::env::temp_dir(), None, &[], adapter, sink).unwrap();
        let expired = wait_for(|| out.lock().unwrap().iter().any(|e| matches!(e, ChatOut::Exit(..))), 2);
        c.close_all();
        assert!(expired);
    }

    #[cfg(unix)]
    #[test]
    fn a_stand_in_agent_on_pipes_reaches_the_ui_and_close_kills_it() {
        let c = ChatSessions::default();
        let fx = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("claude-hi.jsonl");
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let mark = tmp.join(format!("omher-chat-stdin-{}", std::process::id()));
        // reads our initialize line (proves stdin works), prints the recorded stream, then hangs
        let script = format!("read l; printf '%s\\n' \"$l\" > '{}'; cat '{}'; trap '' HUP; while :; do sleep 1; done", mark.display(), fx.display());
        let (out, sink) = collect();
        let mut adapter: Box<dyn Adapter> = Box::new(Claude::default());
        adapter.on_input(Input::send("say hi")).unwrap();
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], adapter, sink).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "turn.end")), 10));
        let first = std::fs::read_to_string(&mark).unwrap();
        assert!(first.contains("\"initialize\""), "{first}");
        let msgs: Vec<String> = out.lock().unwrap().iter().filter_map(|o| match o { ChatOut::Event(e) if s(e, "event") == "message" => Some(s(e, "text")), _ => None }).collect();
        assert_eq!(msgs, ["Hi. Ready when you are."]);
        // input goes through the adapter to the program
        c.input(id, Input::Interrupt).unwrap();
        assert!(c.input(id, Input::Approve { request_id: "nope".into(), choice: "once".into() }).is_err());
        c.close(id);
        assert_eq!(c.count(), 0);
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10), "close did not stop a HUP-ignoring agent");
        assert!(c.input(id, Input::Interrupt).is_err());
        let _ = std::fs::remove_file(mark);
    }

    /// A custom agent (Settings › Agents) starts as exactly its program and its stored arguments, through no shell:
    /// a stub program records the argv it got and the first line omher wrote (the ACP `initialize`, with files and
    /// terminal off); a conversation id goes only into the protocol, and anything else is refused before a process.
    #[cfg(unix)]
    #[test]
    fn a_custom_agent_runs_exactly_its_program_and_arguments_with_no_shell() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().canonicalize().unwrap().join(format!("omher-custom-start-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        let rec = dir.join("argv.txt");
        let first = dir.join("stdin.txt");
        let stub = dir.join("bin").join("stub-agent");
        std::fs::write(&stub, format!("#!/bin/sh\nfor a in \"$0\" \"$@\"; do printf '%s\\n' \"$a\"; done > '{}'\nread l; printf '%s\\n' \"$l\" > '{}'\nexit 0\n", rec.display(), first.display())).unwrap();
        std::fs::set_permissions(&stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let c = crate::custom_agents::CustomAgent { id: "stub".into(), label: "Stub".into(), program: "stub-agent".into(), args: vec!["acp".into(), "--model=x:y".into(), "a/b=c".into()], install: String::new() };
        let chats = ChatSessions::default();
        let (out, sink) = collect();
        chats.start_custom(&c, &[dir.join("bin")], &dir, None, &[], sink).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let argv: Vec<String> = std::fs::read_to_string(&rec).unwrap().lines().map(String::from).collect();
        assert_eq!(argv, [stub.to_string_lossy().as_ref(), "acp", "--model=x:y", "a/b=c"]);
        let init: Value = serde_json::from_str(std::fs::read_to_string(&first).unwrap().trim()).unwrap();
        assert_eq!(init["method"], "initialize");
        assert_eq!(init["params"]["clientCapabilities"], json!({"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false}));
        // a conversation continues inside the protocol only: a checked id is accepted, anything else refused first
        let (_o, sink) = collect();
        assert_eq!(chats.start_custom(&c, &[dir.join("bin")], &dir, Some("ses 1; rm"), &[], sink).unwrap_err(), "not a conversation id");
        // not found on the folders given: refused, nothing runs
        let (_o, sink) = collect();
        assert!(chats.start_custom(&c, &[dir.join("nowhere")], &dir, None, &[], sink).unwrap_err().contains("not installed"));
        // an entry that fails a check never starts, even handed in directly
        let bad = crate::custom_agents::CustomAgent { args: vec!["-c".into(), "touch x".into()], ..c.clone() };
        let (_o, sink) = collect();
        assert!(chats.start_custom(&bad, &[dir.join("bin")], &dir, None, &[], sink).is_err());
        // a custom id the file does not hold is an unknown agent
        assert_eq!(chats.start_agent("stub-not-there", &dir, None, &[], None, |_| {}).unwrap_err(), "unknown agent \"stub-not-there\"");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_that_dies_mid_turn_ends_the_turn_with_its_stderr() {
        let c = ChatSessions::default();
        let (out, sink) = collect();
        let mut adapter: Box<dyn Adapter> = Box::new(Claude::default());
        adapter.on_input(Input::send("x")).unwrap();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        c.spawn(vec!["/bin/sh".into(), "-c".into(), "echo 'Error: not logged in' >&2; exit 2".into()], &tmp, None, &[], adapter, sink).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let got = out.lock().unwrap().clone();
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "turn.end" && s(e, "error").contains("not logged in"))), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(Some(2), e) if e.contains("not logged in"))), "{got:?}");
    }

    #[test]
    fn a_clean_exit_mid_turn_ends_the_turn_without_an_error() {
        assert_eq!(exit_turn_end(Some(0), ""), json!({"event": "turn.end", "outcome": "ended"}));
        assert_eq!(exit_turn_end(Some(0), "boom"), json!({"event": "turn.end", "outcome": "error", "error": "boom"}));
        assert_eq!(exit_turn_end(Some(1), ""), json!({"event": "turn.end", "outcome": "error", "error": "the agent stopped"}));
        assert_eq!(exit_turn_end(None, ""), json!({"event": "turn.end", "outcome": "error", "error": "the agent stopped"}));
    }

    #[cfg(unix)]
    #[test]
    fn an_agent_that_exits_cleanly_mid_turn_ends_the_turn_and_reports_code_0() {
        let c = ChatSessions::default();
        let (out, sink) = collect();
        let mut adapter: Box<dyn Adapter> = Box::new(Claude::default());
        adapter.on_input(Input::send("x")).unwrap();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        c.spawn(vec!["/bin/sh".into(), "-c".into(), "exit 0".into()], &tmp, None, &[], adapter, sink).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let got = out.lock().unwrap().clone();
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "turn.end" && s(e, "outcome") == "ended")), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(Some(0), e) if e.is_empty())), "{got:?}");
    }

    /// A temp home whose `active.json` picks `active` for claude, with that account's folder made.
    fn home_with_claude(name: &str, active: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!("omher-chat-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let root = home.join(".omher").join("accounts");
        std::fs::create_dir_all(root.join("claude").join("work")).unwrap();
        std::fs::write(root.join("active.json"), format!(r#"{{"claude":"{active}"}}"#)).unwrap();
        home
    }

    #[test]
    fn a_claude_chat_carries_the_stacked_account_home_and_this_computer_carries_none() {
        let cwd = std::env::temp_dir();
        // the argv chat_start builds for claude: the program, then the allow-list's chat arguments
        let argv: Vec<OsString> = std::iter::once(OsString::from("/x/claude")).chain(chat_args("claude").unwrap().iter().map(OsString::from)).collect();
        let envs = |cmd: &Command| -> Vec<(String, String)> {
            cmd.get_envs().filter_map(|(k, v)| Some((k.to_string_lossy().into_owned(), v?.to_string_lossy().into_owned()))).collect()
        };
        let base = envs(&command_for(&argv, &cwd, None, &[]).unwrap());

        let home = home_with_claude("stacked", "work");
        let cmd = command_for(&argv, &cwd, None, &crate::accounts::session_env(&home, "claude")).unwrap();
        let work = home.join(".omher").join("accounts").join("claude").join("work");
        assert_eq!(cmd.get_args().collect::<Vec<_>>(), argv[1..].iter().map(|a| a.as_os_str()).collect::<Vec<_>>(), "the account changes no argument");
        // the chosen account's home is the only thing added
        let added: Vec<_> = envs(&cmd).into_iter().filter(|p| !base.contains(p)).collect();
        assert_eq!(added, vec![("CLAUDE_CONFIG_DIR".to_string(), work.to_string_lossy().into_owned())]);

        let mine = home_with_claude("this-computer", "default");
        let cmd = command_for(&argv, &cwd, None, &crate::accounts::session_env(&mine, "claude")).unwrap();
        assert_eq!(envs(&cmd), base);
        assert!(!envs(&cmd).iter().any(|(k, _)| k == "CLAUDE_CONFIG_DIR"));
        let _ = (std::fs::remove_dir_all(home), std::fs::remove_dir_all(mine));
    }

    #[cfg(unix)]
    #[test]
    fn the_account_home_reaches_the_chat_program() {
        let home = home_with_claude("pipes", "work");
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let mark = tmp.join(format!("omher-chat-env-{}", std::process::id()));
        let script = format!("echo \"cfg=${{CLAUDE_CONFIG_DIR-unset}}\" > '{}'", mark.display());
        let (out, sink) = collect();
        c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &crate::accounts::session_env(&home, "claude"), Box::new(Pi::default()), sink)
            .unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let work = home.join(".omher").join("accounts").join("claude").join("work");
        assert_eq!(std::fs::read_to_string(&mark).unwrap().trim(), format!("cfg={}", work.display()));
        let _ = (std::fs::remove_file(mark), std::fs::remove_dir_all(home));
    }

    #[cfg(unix)]
    #[test]
    fn close_all_stops_every_chat() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let (out, sink) = collect();
        c.spawn(vec!["/bin/sh".into(), "-c".into(), "trap '' HUP TERM; while :; do sleep 1; done".into()], &tmp, None, &[], Box::new(Pi::default()), sink).unwrap();
        c.close_all();
        assert_eq!(c.count(), 0);
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
    }

    #[test]
    fn adjacent_deltas_merge_and_nothing_else_does() {
        let d = |t: &str| ev("delta", json!({"text": t}));
        let got = merge_deltas(vec![d("a"), d("b"), ev("thinking", json!({})), d("c"), d("d"), ev("message", json!({"id": "m", "text": "abcd"}))]);
        assert_eq!(names(&got), ["delta", "thinking", "delta", "message"]);
        assert_eq!(text_of(&got, "delta"), ["ab", "cd"]);
    }

    #[cfg(unix)]
    #[test]
    fn a_big_send_to_an_agent_that_never_reads_blocks_nothing() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let (stuck_out, stuck_sink) = collect();
        let stuck = c.spawn(vec!["/bin/sh".into(), "-c".into(), "sleep 60".into()], &tmp, None, &[], Box::new(Pi::default()), stuck_sink).unwrap();
        let (_, other_sink) = collect();
        let mark = tmp.join(format!("omher-chat-other-{}", std::process::id()));
        let script = format!("while read l; do printf '%s\\n' \"$l\" >> '{}'; done", mark.display());
        let other = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Pi::default()), other_sink).unwrap();
        // 1 MB of prompts: the pipe takes about 64 KB, the rest must not hold anything up
        let started = Instant::now();
        for _ in 0..16 {
            c.input(stuck, Input::send("x".repeat(64 * 1024))).unwrap();
        }
        // A blocked send waits on a reader that sleeps for 60 s, so any bound well short of that catches it. 500 ms
        // failed at 560-860 ms on a host at load ~100 (sixteen 64 KiB prompts are framed in a debug build), so the
        // bound leaves room for a loaded machine without hiding a real block.
        assert!(started.elapsed() < Duration::from_secs(5), "input blocked: {:?}", started.elapsed());
        // other chats keep working while that one is stuck
        c.input(other, Input::send("pong")).unwrap();
        assert!(wait_for(|| std::fs::read_to_string(&mark).is_ok_and(|t| t.contains("pong")), 10), "other chat stalled");
        let t = Instant::now();
        c.close_all();
        assert!(t.elapsed() < Duration::from_secs(3), "close_all took {:?}", t.elapsed());
        assert_eq!(c.count(), 0);
        assert!(wait_for(|| stuck_out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10), "the stuck agent survived close_all");
        let _ = std::fs::remove_file(mark);
    }

    #[cfg(unix)]
    #[test]
    fn a_fast_token_stream_arrives_in_few_messages_and_split_lines_survive() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let (out, sink) = collect();
        let line = r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","delta":"x"}}"#;
        // 2000 one-token lines, then one line written in two halves 100 ms apart, then a last line with no LF
        let script = format!(
            "i=0; while [ $i -lt 2000 ]; do printf '%s\\n' '{line}'; i=$((i+1)); done; printf '%s' '{{\"type\":\"message_update\",'; sleep 0.1; printf '%s\\n' '\"assistantMessageEvent\":{{\"type\":\"text_delta\",\"delta\":\"ab\"}}}}'; printf '%s' '{{\"type\":\"message_update\",\"assistantMessageEvent\":{{\"type\":\"text_delta\",\"delta\":\"z\"}}}}'"
        );
        c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Pi::default()), sink).unwrap();
        let want = format!("{}abz", "x".repeat(2000));
        let deltas_of = |got: &[ChatOut]| -> Vec<String> { got.iter().filter_map(|o| match o { ChatOut::Event(e) if s(e, "event") == "delta" => Some(s(e, "text")), _ => None }).collect() };
        // the exit is handed on once the readers are done or 800 ms after the program ended, whichever is first; a
        // loaded machine can take longer than that over 2000 lines, so the last events may follow the exit
        assert!(wait_for(|| { let got = out.lock().unwrap(); got.iter().any(|o| matches!(o, ChatOut::Exit(..))) && deltas_of(&got).concat() == want }, 60));
        let got = out.lock().unwrap();
        let deltas = deltas_of(&got);
        let text = deltas.concat();
        assert_eq!(text, want);
        // one event per line would be 2002
        assert!(deltas.len() < 200, "{} delta events", deltas.len());
    }

    /// The real OmO through `start_agent` (`omo --mode rpc`): "hi" gets an answer, then a second process started
    /// with the session id it reported (`--session`) still knows the first turn. Needs omo signed in.
    #[test]
    #[ignore]
    fn real_omo_chat_says_hi_and_resumes() {
        let dir = std::env::temp_dir().join(format!("omher-real-omo-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let turn = |resume: Option<&str>, text: &str| -> (String, Vec<String>) {
            let c = ChatSessions::default();
            let out = Arc::new(Mutex::new(Vec::new()));
            let o = out.clone();
            let id = c.start_agent("omo", &dir, resume, &[], None, move |x| o.lock().unwrap().push(x)).unwrap();
            c.input(id, Input::send(text)).unwrap();
            let deadline = Instant::now() + Duration::from_secs(150);
            while Instant::now() < deadline && !out.lock().unwrap().iter().any(|x| matches!(x, ChatOut::Event(e) if s(e, "event") == "turn.end")) {
                thread::sleep(Duration::from_millis(100));
            }
            let got = out.lock().unwrap().clone();
            c.close(id);
            thread::sleep(Duration::from_millis(500));
            let session = got.iter().find_map(|x| match x { ChatOut::Event(e) if s(e, "event") == "session.info" && !s(e, "agent_session").is_empty() => Some(s(e, "agent_session")), _ => None }).unwrap_or_default();
            let msgs: Vec<String> = got.iter().filter_map(|x| match x { ChatOut::Event(e) if s(e, "event") == "message" => Some(s(e, "text")), _ => None }).collect();
            println!("omo session {session} (resume {resume:?}): {msgs:?}");
            (session, msgs)
        };
        let (session, first) = turn(None, "hi. reply with just the word pineapple");
        assert!(is_uuid(&session), "{session:?}");
        assert!(first.iter().any(|m| m.to_lowercase().contains("pineapple")), "{first:?}");
        let (again, second) = turn(Some(&session), "which fruit word did you just reply with? one word");
        assert_eq!(again, session);
        assert!(second.iter().any(|m| m.to_lowercase().contains("pineapple")), "{second:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The real OmO, Claude Code and Codex, one short message each through `start_agent`: every event the chat
    /// gets (and the ones that come within 4 s after the answer) leaves no turn open and says nothing outside one.
    /// `OMHER_REAL_OUT=<dir>` keeps each agent's events as `<agent>.json` for a replay through the store.
    /// Spends one small turn per agent: `cargo test real_agents_answer_and_go_idle -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_agents_answer_and_go_idle() {
        let dir = std::env::temp_dir().join(format!("omher-real-idle-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        for agent in ["omo", "claude", "codex"] {
            let c = ChatSessions::default();
            let out = Arc::new(Mutex::new(Vec::new()));
            let o = out.clone();
            let id = c.start_agent(agent, &dir, None, &[], None, move |x| o.lock().unwrap().push(x)).unwrap();
            if agent == "omo" {
                // OmO's own default can be a model its provider refuses on this machine: pick one it serves
                thread::sleep(Duration::from_secs(3));
                c.input(id, Input::Model { model: std::env::var("OMHER_REAL_OMO_MODEL").unwrap_or("anthropic/claude-fable-5-1".into()) }).unwrap();
                thread::sleep(Duration::from_secs(1));
            }
            c.input(id, Input::Send { text: "hi. reply with just the word ok".into(), images: vec![], id: String::new() }).unwrap();
            let deadline = Instant::now() + Duration::from_secs(150);
            while Instant::now() < deadline && !out.lock().unwrap().iter().any(|x| matches!(x, ChatOut::Event(e) if s(e, "event") == "turn.end")) {
                thread::sleep(Duration::from_millis(100));
            }
            // what the agent says after its turn (OmO's setStatus, agent_settled, …)
            thread::sleep(Duration::from_secs(4));
            let events: Vec<Event> = out.lock().unwrap().iter().filter_map(|x| match x { ChatOut::Event(e) => Some(e.clone()), _ => None }).collect();
            c.close(id);
            thread::sleep(Duration::from_millis(500));
            let mut open = false;
            for e in &events {
                match s(e, "event").as_str() {
                    "turn.start" => open = true,
                    "turn.end" => open = false,
                    "status" | "thinking" | "tool.start" | "tool.end" | "delta" | "skill" => assert!(open, "{agent}: {e} outside a turn"),
                    _ => {}
                }
            }
            let msgs: Vec<String> = events.iter().filter(|e| s(e, "event") == "message").map(|e| s(e, "text")).collect();
            let after = events.iter().skip_while(|e| s(e, "event") != "turn.end").skip(1).map(|e| s(e, "event")).collect::<Vec<_>>();
            println!("{agent}: answer {msgs:?}; {} events; after turn.end: {after:?}", events.len());
            assert!(!open, "{agent}: the turn never ended");
            assert!(msgs.iter().any(|m| m.to_lowercase().contains("ok")), "{agent}: {events:?}");
            if let Some(d) = std::env::var_os("OMHER_REAL_OUT") {
                std::fs::write(Path::new(&d).join(format!("{agent}.json")), serde_json::to_string_pretty(&events).unwrap()).unwrap();
            }
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    /// The real check for a session's transcript: the agent (OMHER_REAL_AGENT, default claude) in a temp folder through
    /// omher's own start, asked for a two-file edit with its todo list; prints what the chat got (each edit's change,
    /// the todo list, the thinking text), then takes the message back with the agent's own rewind and asks whether it
    /// remembers it. Approvals for files inside the folder are answered `once`. Spends two short turns:
    /// `cargo test real_agent_shows_its_work -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_agent_shows_its_work() {
        let agent = std::env::var("OMHER_REAL_AGENT").unwrap_or_else(|_| "claude".into());
        let base = std::env::var("OMHER_REAL_DIR").map(std::path::PathBuf::from).unwrap_or_else(|_| std::env::temp_dir().join(format!("omher-real-work-{agent}-{}", std::process::id())));
        let dir = base.join("proj");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("calc.py"), "def add(a, b):\n    return a + b\n\n\ndef sub(a, b):\n    return a - b\n").unwrap();
        std::fs::write(dir.join("README.md"), "# calc\n\nTiny math helpers.\n").unwrap();
        let dir = dir.canonicalize().unwrap();
        let c = Arc::new(ChatSessions::default());
        let out = Arc::new(Mutex::new(Vec::<ChatOut>::new()));
        let (o, c2, me) = (out.clone(), c.clone(), Arc::new(Mutex::new(0u32)));
        let me2 = me.clone();
        let inside = dir.to_string_lossy().into_owned();
        let id = c
            .start_agent(&agent, &dir, None, &[], None, move |x| {
                if let ChatOut::Event(e) = &x {
                    if s(e, "event") == "approval.request" {
                        let ok = s(e, "title").contains("calc.py") || s(e, "title").contains("README.md") || s(e, "command").contains(&inside);
                        let (c3, rid, id) = (c2.clone(), s(e, "request_id"), *me2.lock().unwrap());
                        thread::spawn(move || {
                            let _ = c3.input(id, Input::Approve { request_id: rid, choice: if ok { "once".into() } else { "deny".into() } });
                        });
                    }
                }
                o.lock().unwrap().push(x);
            })
            .unwrap();
        *me.lock().unwrap() = id;
        let ends = |out: &Arc<Mutex<Vec<ChatOut>>>| out.lock().unwrap().iter().filter(|x| matches!(x, ChatOut::Event(e) if s(e, "event") == "turn.end")).count();
        let wait = |n: usize| {
            let deadline = Instant::now() + Duration::from_secs(300);
            while Instant::now() < deadline && ends(&out) < n {
                thread::sleep(Duration::from_millis(200));
            }
        };
        let text = "Make a 3-item todo list with your task tools first, then do it, updating each item as you go: in calc.py add a mul(a, b) function and give add a one-line docstring; in README.md add a line listing the functions. Think briefly first.";
        c.input(id, Input::Send { text: text.into(), images: vec![], id: "local-1".into() }).unwrap();
        wait(1);
        thread::sleep(Duration::from_millis(500));
        // the rewind, then a question about the message it took back
        let r = c.input(id, Input::Rewind);
        let deadline = Instant::now() + Duration::from_secs(60);
        while Instant::now() < deadline && !out.lock().unwrap().iter().any(|x| matches!(x, ChatOut::Event(e) if s(e, "event") == "rewound" || s(e, "event") == "session.error")) {
            thread::sleep(Duration::from_millis(200));
        }
        c.input(id, Input::Send { text: "Did I ask you for anything earlier in this conversation? Answer yes or no, then say what in five words.".into(), images: vec![], id: "local-2".into() }).unwrap();
        wait(2);
        let got: Vec<Value> = out.lock().unwrap().iter().filter_map(|x| match x { ChatOut::Event(e) => Some(e.clone()), _ => None }).collect();
        c.close(id);
        let dump = base.join("events.jsonl");
        std::fs::write(&dump, got.iter().map(|e| e.to_string() + "\n").collect::<String>()).unwrap();
        println!("rewind input: {r:?}; events: {}", dump.display());
        for e in &got {
            match s(e, "event").as_str() {
                "tool.diff" => println!("DIFF {}", e["files"]),
                "plan" => println!("PLAN {}", e["items"]),
                "rewound" | "message" | "turn.end" | "session.error" => println!("{e}"),
                _ => {}
            }
        }
        let thinking: String = got.iter().filter(|e| s(e, "event") == "thinking").map(|e| s(e, "text")).collect();
        println!("THINKING {thinking:?}");
        assert!(got.iter().any(|e| s(e, "event") == "tool.diff"), "no diff");
    }

    /// The real check: Claude Code in its chat mode in a temp folder, "reply with the word ok", through the
    /// same allow-list, adapter and pipes a session uses. Needs claude installed and signed in, and spends a
    /// tiny turn: `cargo test real_claude_chat_replies_ok -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_claude_chat_replies_ok() {
        let c = ChatSessions::default();
        let dir = std::env::temp_dir().join(format!("omher-real-chat-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let out = Arc::new(Mutex::new(Vec::new()));
        let o = out.clone();
        let id = c
            .start_agent("claude", &dir.canonicalize().unwrap(), None, &[], None, move |x| {
                if let ChatOut::Event(e) = &x {
                    if s(e, "event") != "session.models" {
                        println!("event {e}");
                    }
                } else {
                    println!("{x:?}");
                }
                o.lock().unwrap().push(x);
            })
            .unwrap();
        c.input(id, Input::send("reply with the word ok")).unwrap();
        let deadline = Instant::now() + Duration::from_secs(120);
        while Instant::now() < deadline && !out.lock().unwrap().iter().any(|x| matches!(x, ChatOut::Event(e) if s(e, "event") == "turn.end")) {
            thread::sleep(Duration::from_millis(100));
        }
        let got = out.lock().unwrap().clone();
        let msg: Vec<String> = got.iter().filter_map(|x| match x { ChatOut::Event(e) if s(e, "event") == "message" => Some(s(e, "text")), _ => None }).collect();
        println!("bubble: {msg:?}");
        assert!(msg.iter().any(|m| m.to_lowercase().contains("ok")), "{got:?}");
        c.close(id);
        thread::sleep(Duration::from_millis(500));
        let _ = std::fs::remove_dir_all(dir);
    }

    // ---- real streams: every case recorded from the CLIs themselves (tests/fixtures/real/) ---------------
    //
    // Claude Code 2.1.322 and Codex 0.167.0 signed in, in a throwaway folder; pi 0.73.1 and oh-my-pi 18.18.6 with
    // a scripted local model (no login on this machine), so their own RPC framing, tool events and dialogs are
    // real. Paths are rewritten to /w/proj. Each test feeds the agent's stdout lines and checks the events the
    // chat draws, plus what the adapter writes back for the person's answers.

    fn of<'a>(events: &'a [Event], name: &str) -> Vec<&'a Event> {
        events.iter().filter(|e| s(e, "event") == name).collect()
    }

    fn ends(events: &[Event]) -> Vec<(String, String)> {
        of(events, "turn.end").iter().map(|e| (s(e, "outcome"), s(e, "error"))).collect()
    }

    fn tools(events: &[Event]) -> Vec<(String, String)> {
        of(events, "tool.start").iter().map(|e| (s(e, "name"), s(e, "detail"))).collect()
    }

    fn written(st: &Step) -> Vec<Value> {
        st.write.iter().map(|w| serde_json::from_str(w).unwrap()).collect()
    }

    fn claude_up_raw() -> Claude {
        let mut c = Claude::new("/w/proj");
        c.start();
        c
    }

    /// The OmO records recorded with the omo-13 streams (never the person's own `~/.omo`).
    fn fixture_omo_home() -> Option<PathBuf> {
        Some(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests").join("fixtures").join("omo-home"))
    }

    fn omo_pi() -> Pi {
        Pi { omo_home: fixture_omo_home(), ..Pi::new("/w/proj", "OmO") }
    }

    // -- Claude Code --

    fn rid_of(line: &str) -> String {
        s(&serde_json::from_str::<Value>(line).unwrap(), "request_id")
    }

    // -- Codex --

    /// H11: a byte-order mark before a line, and two messages on one line, reach the adapter as protocol messages,
    /// one at a time, in order. A banner or a terminal frame is still nothing.
    #[test]
    fn protocol_lines_drop_a_bom_and_split_two_messages_on_one_line() {
        assert_eq!(protocol_lines("\u{feff}{\"a\":1}"), [r#"{"a":1}"#]);
        assert_eq!(protocol_lines(r#"{"type":"agent_end"}{"type":"agent_start"}"#), [r#"{"type":"agent_end"}"#, r#"{"type":"agent_start"}"#]);
        assert_eq!(protocol_lines(r#"{"a":1}  {"b":"}{"}"#), [r#"{"a":1}"#, r#"{"b":"}{"}"#]);
        assert!(protocol_lines("Welcome to OmO 3.0 (press q)").is_empty());
        assert!(protocol_lines("\u{1b}[?1049h\u{1b}[2J omo 3.0 interactive").is_empty());
        // a value cut short (a truncated line) yields what came before it
        assert_eq!(protocol_lines(r#"{"a":1}{"b":"#), [r#"{"a":1}"#]);
        assert!(protocol_lines("").is_empty());
    }

    /// H11 on pipes, every adapter: the QA's `pipe-bom` stub (a BOM before pi's get_state answer, agent_end and the
    /// next agent_start on one line) and the same drift in Claude Code's and Codex's first lines.
    #[cfg(unix)]
    #[test]
    fn a_bom_or_two_messages_on_one_line_do_not_hang_any_chat() {
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        // the stub answers once it has read what omher wrote at start and the person's message (`reads` lines)
        let run_stub = |adapter: Box<dyn Adapter>, reads: usize, out: &str| {
            let c = ChatSessions::default();
            let (got, sink) = collect();
            let script = format!("{}printf '{out}'; sleep 0.3", "read l; ".repeat(reads));
            let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], adapter, sink).unwrap();
            c.input(id, Input::send("hi")).unwrap();
            assert!(wait_for(|| got.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
            let events: Vec<Event> = got.lock().unwrap().iter().filter_map(|o| match o { ChatOut::Event(e) => Some(e.clone()), _ => None }).collect();
            events
        };
        // pi (the QA stub's bytes): the session id arrives, and the turn ends done at agent_end, not at the exit
        let ev = run_stub(Box::new(Pi::new("/w", "pi")), 3, r#"\357\273\277{"id":"omher-1","type":"response","command":"get_state","success":true,"data":{"model":{"id":"m","name":"M"},"sessionId":"s-bom"}}\r\n{"type":"agent_start"}\r\n{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"crlf ok"}],"stopReason":"stop"}}\r\n{"type":"agent_end"}{"type":"agent_start"}\n"#);
        assert_eq!(s(of(&ev, "session.info")[0], "agent_session"), "s-bom");
        assert_eq!(ends(&ev)[0], ("done".into(), "".into()), "{ev:?}");
        // Claude Code: its init behind a BOM, and the turn's result glued to the line before it
        let ev = run_stub(Box::new(Claude::new("/w")), 2, r#"\357\273\277{"type":"system","subtype":"init","session_id":"c-bom","model":"m"}\n{"type":"assistant","parent_tool_use_id":null,"message":{"id":"m1","content":[{"type":"text","text":"ok"}]}}{"type":"result","subtype":"success","is_error":false,"result":"ok"}\n"#);
        assert_eq!(s(of(&ev, "session.info")[0], "agent_session"), "c-bom");
        assert_eq!(ends(&ev)[0], ("done".into(), "".into()), "{ev:?}");
        // Codex: the initialize answer behind a BOM still opens the thread (the message waiting for it goes out)
        let c = ChatSessions::default();
        let (got, sink) = collect();
        let mark = tmp.join(format!("omher-chat-bom-{}", std::process::id()));
        let script = format!("read l; printf '\\357\\273\\277{{\"id\":1,\"result\":{{}}}}\\n'; while read l; do printf '%s\\n' \"$l\" >> '{}'; done", mark.display());
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Codex::new("/w", None)), sink).unwrap();
        assert!(wait_for(|| std::fs::read_to_string(&mark).is_ok_and(|t| t.contains("thread/start")), 10), "Codex's handshake stalled on a BOM");
        c.close(id);
        assert!(wait_for(|| got.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let _ = std::fs::remove_file(mark);
    }

    /// H4: the QA's `old-omo` stub (an old OmO that ignores `--mode rpc`, draws its terminal UI and waits). The start
    /// deadline ends the session with the plain reason, the message sent meanwhile ends with it, nothing stays
    /// Working, and the program (and what it started) is stopped.
    #[cfg(unix)]
    #[test]
    fn a_program_that_never_answers_in_chat_mode_ends_with_the_reason() {
        let mut c = ChatSessions::default();
        c.start_deadline = Some(Duration::from_millis(600));
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let (out, sink) = collect();
        let script = "trap '' HUP; printf '\\033[?1049h\\033[2J omo 3.0 interactive  (press q)\\n'; sleep 30 & cat >/dev/null; wait";
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Pi::new("/w", "OmO")), sink).unwrap();
        c.input(id, Input::send("hi")).unwrap();
        let started = Instant::now();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10), "still Working");
        assert!(started.elapsed() < Duration::from_secs(5), "{:?}", started.elapsed());
        let got = out.lock().unwrap().clone();
        let why = "OmO did not answer in chat mode; it may be an old version: update it, then Restart.";
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "session.error" && s(e, "kind") == "no_chat_mode" && s(e, "message") == why)), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "turn.end" && s(e, "outcome") == "error" && s(e, "error") == why)), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(_, e) if e == why)), "{got:?}");
    }

    /// H4: a slow but healthy start is not cut: an agent whose first protocol line comes after a while (within the
    /// deadline) keeps its session and answers.
    #[cfg(unix)]
    #[test]
    fn a_slow_start_within_the_deadline_still_works() {
        let mut c = ChatSessions::default();
        c.start_deadline = Some(Duration::from_millis(1500));
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let (out, sink) = collect();
        let script = r#"sleep 0.8; printf '{"id":"omher-1","type":"response","command":"get_state","success":true,"data":{"model":{"name":"M"},"sessionId":"slow"}}\n'; sleep 1.5; printf '{"type":"agent_start"}\n{"type":"agent_end"}\n'; sleep 0.2"#;
        // As in the app, start must assign omher-1 to get_state before a send can take the next id.
        let a = Box::new(Pi::new("/w", "pi"));
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], a, sink).unwrap();
        c.input(id, Input::send("hi")).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let got = out.lock().unwrap().clone();
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "agent_session") == "slow")));
        assert!(!got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "kind") == "no_chat_mode")), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "turn.end" && s(e, "outcome") == "done")), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(Some(0), e) if e.is_empty())), "{got:?}");
    }

    /// H4: the QA's `old-pi` stub (exits at once with `error: unknown option '--mode'`): the same plain reason, not
    /// the raw flag error.
    #[cfg(unix)]
    #[test]
    fn an_old_version_that_refuses_the_chat_mode_flag_says_so_plainly() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let (out, sink) = collect();
        let script = "echo \"error: unknown option '--mode'\" >&2; echo 'Usage: pi [options] [message]' >&2; exit 1";
        c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Pi::new("/w", "pi")), sink).unwrap();
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        let got = out.lock().unwrap().clone();
        let why = "pi did not answer in chat mode; it may be an old version: update it, then Restart.";
        assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "kind") == "no_chat_mode")), "{got:?}");
        assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(Some(1), e) if e == why)), "{got:?}");
        // a program that did speak its protocol keeps its own reason (a login, a crash)
        assert!(refused_chat_mode("error: unknown option '--mode'") && refused_chat_mode("error: unexpected argument 'app-server' found"));
        assert!(!refused_chat_mode("Error: not logged in"));
    }

    /// H12: closing a chat stops what its program started too (Unix: the process group; Windows: the Job Object
    /// that holds `cmd.exe` and the `node.exe` behind an npm shim). Here a child that ignores hang-up and outlives
    /// its parent stands in for node behind cmd.exe.
    #[cfg(unix)]
    #[test]
    fn closing_a_chat_stops_the_processes_its_program_started() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let mark = tmp.join(format!("omher-chat-tree-{}", std::process::id()));
        let (out, sink) = collect();
        // the grandchild writes its pid, ignores HUP and TERM, and lives on alone once the shell above it is gone
        let script = format!("sh -c 'trap \"\" HUP TERM; echo $$ > \"{}\"; while :; do sleep 1; done' & printf '{{\"type\":\"agent_start\"}}\\n'; wait", mark.display());
        let id = c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], Box::new(Pi::new("/w", "pi")), sink).unwrap();
        assert!(wait_for(|| std::fs::read_to_string(&mark).is_ok_and(|t| !t.trim().is_empty()), 10));
        let pid: i32 = std::fs::read_to_string(&mark).unwrap().trim().parse().unwrap();
        c.close(id);
        assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
        assert!(wait_for(|| unsafe { libc::kill(pid, 0) } != 0, 10), "pid {pid} kept running after close");
        let _ = std::fs::remove_file(mark);
    }

    /// H12 on Windows (runs on the Windows CI job only): a chat started through `cmd.exe /c` — as an npm `.cmd` shim
    /// is — whose child outlives cmd.exe; closing the chat ends that child too.
    #[cfg(windows)]
    #[test]
    fn closing_a_chat_stops_the_node_behind_a_cmd_shim() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir();
        let mark = tmp.join(format!("omher-chat-tree-{}.txt", std::process::id()));
        let _ = std::fs::remove_file(&mark);
        let (out, sink) = {
            let out = Arc::new(Mutex::new(Vec::new()));
            let o = out.clone();
            (out, move |x| o.lock().unwrap().push(x))
        };
        // cmd.exe starts a PowerShell that writes its own pid and sleeps; cmd.exe itself waits on it, as on node
        let ps = format!("$PID | Out-File -Encoding ascii '{}'; Start-Sleep -Seconds 120", mark.display());
        let argv: Vec<OsString> = vec!["cmd.exe".into(), "/c".into(), "powershell".into(), "-NoProfile".into(), "-Command".into(), ps.into()];
        let id = c.spawn(argv, &tmp, None, &[], Box::new(Pi::new("/w", "pi")), sink).unwrap();
        let deadline = Instant::now() + Duration::from_secs(30);
        while Instant::now() < deadline && !std::fs::read_to_string(&mark).is_ok_and(|t| !t.trim().is_empty()) {
            thread::sleep(Duration::from_millis(100));
        }
        let pid: u32 = std::fs::read_to_string(&mark).unwrap().trim().parse().unwrap();
        c.close(id);
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline && !out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))) {
            thread::sleep(Duration::from_millis(50));
        }
        let alive = || {
            let o = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output().unwrap();
            String::from_utf8_lossy(&o.stdout).contains(&pid.to_string())
        };
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline && alive() {
            thread::sleep(Duration::from_millis(100));
        }
        assert!(!alive(), "the process behind cmd.exe (pid {pid}) kept running after close");
        let _ = std::fs::remove_file(mark);
    }

    #[test]
    fn titles_the_agents_give_the_conversation_reach_the_session() {
        // Claude Code says a rename (in Claude Code, or from its own titler) as system/session_title_changed
        let mut c = Claude::new("/w");
        let st = c.on_line(r#"{"type":"system","subtype":"session_title_changed","title":"  OAuth redirect\nloop "}"#);
        assert_eq!(st.events, [json!({"event": "session.info", "title": "OAuth redirect loop"})]);
        assert!(c.on_line(r#"{"type":"system","subtype":"session_title_changed","title":"  "}"#).events.is_empty());
        let long = format!(r#"{{"type":"system","subtype":"session_title_changed","title":"{}"}}"#, "x".repeat(300));
        assert_eq!(s(&c.on_line(&long).events[0], "title").chars().count(), 80);

        // Codex names a thread with thread/name/updated; only this session's thread counts
        let mut x = Codex::new("/w/proj", None);
        x.start();
        x.on_line(r#"{"id":1,"result":{}}"#);
        let st = x.on_line(r#"{"id":2,"result":{"thread":{"id":"thr_1","name":null},"model":"gpt-6.1-sol"}}"#);
        assert!(of(&st.events, "session.info")[0].get("title").is_none());
        let st = x.on_line(r#"{"method":"thread/name/updated","params":{"threadId":"thr_1","threadName":"Harden the API"}}"#);
        assert_eq!(st.events, [json!({"event": "session.info", "title": "Harden the API"})]);
        assert!(x.on_line(r#"{"method":"thread/name/updated","params":{"threadId":"thr_other","threadName":"Other"}}"#).events.is_empty());
        assert!(x.on_line(r#"{"method":"thread/name/updated","params":{"threadId":"thr_1"}}"#).events.is_empty());

        // a resumed thread arrives with its name
        let mut r = Codex::new("/w/proj", Some("01a1c3b9-4b7f-7542-900c-c5f4dc80eefa"));
        r.start();
        r.on_line(r#"{"id":1,"result":{}}"#);
        let st = r.on_line(r#"{"id":2,"result":{"thread":{"id":"01a1c3b9-4b7f-7542-900c-c5f4dc80eefa","name":"Fix the build"},"model":"m"}}"#);
        assert_eq!(s(of(&st.events, "session.info")[0], "title"), "Fix the build");
    }

    // -- pi and oh-my-pi --

    #[test]
    fn omp_cancel_closes_its_dialog_and_an_ordinary_select_is_a_question() {
        let mut p = Pi::new("/w/proj", "oh-my-pi");
        p.on_input(Input::send("x")).unwrap();
        let st = p.on_line(r#"{"type":"extension_ui_request","id":"u9","method":"select","title":"Which branch?","options":["main","dev"]}"#);
        assert_eq!(s(&st.events[0], "event"), "clarify.request");
        let st = p.on_line(r#"{"type":"extension_ui_request","id":"c1","method":"cancel","targetId":"u9"}"#);
        assert_eq!(st.events[0], json!({"event": "prompt.expired", "request_id": "u9", "reason": "timeout"}));
        assert!(p.on_input(Input::Clarify { request_id: "u9".into(), answer: json!("dev") }).is_err());
    }

    // -- session controls: permission mode, effort, the agent's own commands, context use, queued messages --

    fn sent_with(text: &str, id: &str) -> Input {
        Input::Send { text: text.into(), images: vec![], id: id.into() }
    }

    #[test]
    fn codex_reports_its_threads_mode_effort_usage_and_skills() {
        // the shapes Codex 0.167 sent on this Mac: thread/resume after a turn ran read-only, a token usage update,
        // skills/list
        let mut x = Codex::new("/w/proj", Some("01a1cad5-b3bb-7f52-9de5-0bfc4cd293f4"));
        x.start();
        let st = run(&mut x, &[
            r#"{"id":1,"result":{}}"#.into(),
            r#"{"id":2,"result":{"thread":{"id":"01a1cad5-b3bb-7f52-9de5-0bfc4cd293f4"},"model":"gpt-6.1-sol","approvalPolicy":"untrusted","sandbox":{"type":"readOnly","networkAccess":false},"reasoningEffort":"low"}}"#.into(),
        ]);
        let info = of(&st.events, "session.info")[0];
        // untrusted + readOnly is none of omher's presets: the agent's own setting, shown as such
        assert_eq!((s(info, "mode"), s(info, "effort")), ("".into(), "low".into()));
        let st = run(&mut x, &[r#"{"id":2,"result":{"thread":{"id":"t"},"model":"m","approvalPolicy":"on-request","sandbox":{"type":"readOnly"}}}"#.into()]);
        assert!(st.events.is_empty(), "a stale resume response cannot rename the thread");
        let stale = x.on_line(r#"{"method":"thread/tokenUsage/updated","params":{"threadId":"t","tokenUsage":{"last":{"totalTokens":1},"modelContextWindow":100}}}"#);
        assert!(stale.events.is_empty());
        assert_eq!(codex_mode_of("on-request", "readOnly"), Some("read-only"));
        assert_eq!(codex_mode_of("never", "dangerFullAccess"), None);
        let st = run(&mut x, &[r#"{"method":"thread/tokenUsage/updated","params":{"threadId":"01a1cad5-b3bb-7f52-9de5-0bfc4cd293f4","turnId":"u","tokenUsage":{"last":{"totalTokens":41250,"inputTokens":41000,"cachedInputTokens":0,"outputTokens":250,"reasoningOutputTokens":0},"total":{"totalTokens":90000,"inputTokens":1,"cachedInputTokens":0,"outputTokens":1,"reasoningOutputTokens":0},"modelContextWindow":258400}}}"#.into()]);
        assert_eq!(of(&st.events, "session.usage")[0], &json!({"event": "session.usage", "used": 41250, "max": 258400}));
        let st = run(&mut x, &[r#"{"id":4,"result":{"data":[{"cwd":"/w/proj","skills":[{"name":"review","description":"Long text","shortDescription":"Review a change","enabled":true,"path":"/home/u/.codex/skills/review/SKILL.md","scope":"user"},{"name":"off","description":"x","enabled":false,"path":"/p","scope":"user"}],"errors":[]}]}}"#.into()]);
        assert_eq!(of(&st.events, "session.commands")[0]["commands"], json!([{"name": "review", "description": "Review a change", "hint": "", "kind": "skill", "prefix": "$"}]));
        // a `$name` in the message goes with it as Codex's own skill input
        let t = written(&x.on_input(Input::send("please $review this")).unwrap())[0].clone();
        assert_eq!(t["params"]["input"][1], json!({"type": "skill", "name": "review", "path": "/home/u/.codex/skills/review/SKILL.md"}));
    }

    // -- every recorded stream ends with the turn over --

    fn subs_of<'a>(events: &'a [Event], id: &str) -> Vec<&'a Event> {
        events.iter().filter(|e| s(e, "event") == "subagent" && s(e, "id").ends_with(id)).collect()
    }

    // -- one shape across agents --

    #[test]
    fn every_agent_names_its_shell_tool_terminal_and_its_file_tools_patch() {
        for name in ["Bash", "bash", "shell", "exec_command", "local_shell", "eval"] {
            assert_eq!(tool_kind(name), "terminal", "{name}");
        }
        for name in ["Write", "Edit", "MultiEdit", "write", "edit", "apply_patch", "ast_edit"] {
            assert_eq!(tool_kind(name), "patch", "{name}");
        }
        assert_eq!(unwrap_shell("/bin/zsh -lc 'mkdir -p d1'"), "mkdir -p d1");
        assert_eq!(unwrap_shell("bash -c \"echo 'hi'\""), "echo 'hi'");
        assert_eq!(unwrap_shell("/bin/zsh -lc 'echo '\\''x'\\'''"), "echo 'x'");
        assert_eq!(unwrap_shell("ls -la"), "ls -la");
        assert_eq!(unwrap_shell("python -c 'x'"), "python -c 'x'");
    }

    #[test]
    fn unknown_events_and_garbage_are_ignored_by_every_adapter() {
        let noise = [
            "",
            "not json",
            "[1,2,3]",
            r#"{"type":"brand_new_event","x":1}"#,
            r#"{"method":"thread/realtime/started","params":{}}"#,
            r#"{"type":"system","subtype":"something_new"}"#,
            r#"{"type":"extension_ui_request","id":"w","method":"setWidget","widgetKey":"k"}"#,
            r#"{"type":"control_request","request_id":"h","request":{"subtype":"mcp_message"}}"#,
            r#"{"id":"77","result":{"weird":true}}"#,
        ];
        let adapters: Vec<Box<dyn Adapter>> = vec![Box::new(Claude::new("/w")), Box::new(Codex::new("/w", None)), Box::new(Pi::new("/w", "pi"))];
        for mut a in adapters {
            for l in noise {
                let st = a.on_line(l);
                assert!(st.events.is_empty(), "{l}: {:?}", st.events);
            }
            assert!(!a.in_turn());
        }
    }

    #[test]
    fn exit_reasons_skip_log_lines_and_name_the_missing_login() {
        let codex = "2026-11-10T05:09:59.797502Z ERROR codex_api::endpoint: failed to connect\n2026-11-10T05:10:03Z ERROR again";
        assert!(exit_reason(codex).starts_with("2026-11-10T05:10:03Z"), "all log lines: the last one");
        let omp = "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.\n\nSet an API key environment variable:\n  ANTHROPIC_API_KEY";
        let raw = exit_reason(omp);
        assert!(raw.starts_with("No default model selected."), "{raw}");
        assert_eq!(Pi::new("/w", "oh-my-pi").explain(&raw), "oh-my-pi is not signed in. Open Terminal and run /login, then Restart.");
        assert_eq!(Claude::new("/w").explain("boom"), "boom");
    }

    /// H1: a same-named other program (the QA report's shadow stub) ends at once with its own usage text; the
    /// person reads that the path does not look like the agent, with the install line, not the stub's stderr.
    #[cfg(unix)]
    #[test]
    fn a_program_that_is_not_the_agent_is_named_with_the_install_line() {
        let stub = "echo \"pi: impostor program (not the agent) args: $*\" >&2; echo 'usage: pi [-v] host...' >&2; exit 64";
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let path = Path::new("/Users/k/shadow/pi");
        for (label, id) in [("pi", "pi"), ("oh-my-pi", "omp"), ("OmO", "omo")] {
            let c = ChatSessions::default();
            let (out, sink) = collect();
            let mut adapter = Unrecognized::wrap(Box::new(Pi::new("/w", label)), id, path);
            adapter.on_input(Input::send("hi")).unwrap();
            c.spawn(vec!["/bin/sh".into(), "-c".into(), stub.into(), "pi".into(), "--mode".into(), "rpc".into()], &tmp, None, &[], adapter, sink).unwrap();
            assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10));
            let got = out.lock().unwrap().clone();
            let install = crate::sessions::layout(id).unwrap().install;
            let want = format!("/Users/k/shadow/pi does not look like {label} (it is not where {label} installs, and it ended without answering in its chat mode). Install {label}: {install}");
            assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(Some(64), e) if *e == want)), "{got:?}");
            assert!(got.iter().any(|o| matches!(o, ChatOut::Event(e) if s(e, "event") == "turn.end" && s(e, "error") == want)), "{got:?}");
            assert!(!got.iter().any(|o| format!("{o:?}").contains("impostor")), "{got:?}");
        }
        // Claude Code and Codex: the same, with their own install line; and with nothing on stderr at all
        for (id, adapter) in [("claude", Box::new(Claude::new("/w")) as Box<dyn Adapter>), ("codex", Box::new(Codex::new("/w", None)))] {
            let a = Unrecognized::wrap(adapter, id, path);
            assert!(a.explain("").ends_with(crate::sessions::layout(id).unwrap().install), "{id}");
        }
        // the agent after all: it printed protocol, or it says it is not signed in
        let mut a = Unrecognized::wrap(Box::new(Pi::new("/w", "oh-my-pi")), "omp", path);
        assert_eq!(a.explain("No API key found"), "oh-my-pi is not signed in. Open Terminal and run /login, then Restart.");
        a.on_line("\u{feff}{\"type\":\"response\",\"command\":\"get_state\",\"success\":true,\"data\":{}}");
        assert_eq!(a.explain("boom"), "boom");
        // a banner is not protocol
        let mut b = Unrecognized::wrap(Box::new(Claude::new("/w")), "claude", path);
        b.on_line("Welcome to some tool v1.2");
        assert!(b.explain("boom").contains("does not look like Claude Code"));
        // DSH and oh-my-hermes have no layout row: no wrapper
        assert_eq!(Unrecognized::wrap(Box::new(Claude::new("/w")), "dsh", path).explain("boom"), "boom");
    }

    #[test]
    fn exit_reasons_drop_colour_codes_and_config_warnings() {
        // Codex 0.167 (audit O8): a coloured log line that only warns about a config setting is no reason
        let codex = "\u{1b}[2m2026-11-11T10:25:23.520926Z\u{1b}[0m \u{1b}[31mERROR\u{1b}[0m \u{1b}[2mcodex_app_server\u{1b}[2m:\u{1b}[0m Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.";
        assert_eq!(exit_reason(codex), "");
        let codex = format!("{codex}\n\u{1b}[2m2026-11-11T10:25:24Z\u{1b}[0m \u{1b}[31mERROR\u{1b}[0m codex_api: failed to connect");
        assert_eq!(exit_reason(&codex), "2026-11-11T10:25:24Z ERROR codex_api: failed to connect");
        // OmO's skills-catalog warning, then the real reason
        let omo = "Warning: The skills catalog uses one-line descriptions to limit request size (above 100 skills, 16 KiB of descriptions, or 48 KiB rendered). Remove unused skills to shrink every request.";
        assert_eq!(exit_reason(omo), "");
        assert_eq!(exit_reason(&format!("{omo}\nError: model not found")), "Error: model not found");
        assert_eq!(exit_turn_end(Some(0), &exit_reason(omo)), json!({"event": "turn.end", "outcome": "ended"}));
    }

    /// Codex 0.167's stderr at start (recorded with codex-15): a coloured config warning and, indented under it,
    /// the file it names. An orderly close (code 0) has no reason; a failure gives its last line, not that warning.
    const CODEX_START_WARNING: &str = "\u{1b}[2m2026-11-13T01:15:36.955056Z\u{1b}[0m \u{1b}[31mERROR\u{1b}[0m \u{1b}[2mcodex_app_server\u{1b}[0m\u{1b}[2m:\u{1b}[0m Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings.\n  user (/Users/me/.codex/config.toml): `mcp_servers.playwright.type` is ignored.\n";

    #[test]
    fn a_start_up_warning_is_not_why_a_session_ended() {
        // before: the indented line under the warning came through as the reason of a clean close
        assert_eq!(exit_reason(CODEX_START_WARNING), "");
        assert_eq!(exit_why(Some(0), CODEX_START_WARNING), "");
        assert_eq!(exit_why(Some(0), &format!("{CODEX_START_WARNING}Error: boom")), "", "code 0 failed nothing");
        // a real failure: its last line, not the warning at the top
        let failed = format!("{CODEX_START_WARNING}2026-11-13T01:16:00Z ERROR codex_api: failed to connect\nError: stream disconnected before completion");
        assert_eq!(exit_reason(&failed), "Error: stream disconnected before completion");
        assert_eq!(Codex::new("/w", None).explain(&exit_why(Some(1), &failed)), "Error: stream disconnected before completion");
        // help text after the reason is not the reason (clap: error, blank, Usage, For more information)
        assert_eq!(exit_reason("error: unexpected argument 'app-server' found\n\nUsage: codex [OPTIONS]\n\nFor more information, try '--help'."), "error: unexpected argument 'app-server' found");
        // a sign-in hint above other lines is still found: oh-my-pi's signed-out exit (code 1)
        let omp = "No default model selected. Use /login, set an API key environment variable, or select a local model with /model or --model.\n\nSet an API key environment variable:\n  ANTHROPIC_API_KEY, OPENAI_API_KEY, GEMINI_API_KEY, etc.\n\nOr create /Users/me/.omp/agent/models.yml";
        assert_eq!(Pi::new("/w", "oh-my-pi").explain(&exit_why(Some(1), omp)), "oh-my-pi is not signed in. Open Terminal and run /login, then Restart.");
    }

    /// A tool that is neither a command nor a file edit gets one readable line on its card, never its input as JSON.
    #[test]
    fn other_tools_ask_in_readable_lines() {
        let card = |name: &str, input: Value| {
            let mut c = Claude::new("/w/proj");
            let req = json!({"type": "control_request", "request_id": "r1", "request": {"subtype": "can_use_tool", "tool_name": name, "input": input}});
            let st = c.on_line(&req.to_string());
            let e = of(&st.events, "approval.request")[0].clone();
            (s(&e, "title"), s(&e, "command"))
        };
        assert_eq!(card("Skill", json!({"skill": "omh-plan", "args": "a todo app"})), ("Allow Skill?".into(), "omh-plan a todo app".into()));
        assert_eq!(card("WebFetch", json!({"url": "https://example.com", "prompt": "title"})), ("Allow WebFetch?".into(), "https://example.com".into()));
        assert_eq!(card("EnterWorktree", json!({"name": "fix-a"})), ("Allow EnterWorktree?".into(), "name: fix-a".into()));
        assert_eq!(card("CronCreate", json!({"cron": "0 9 * * *", "recurring": true})), ("Allow CronCreate?".into(), "cron: 0 9 * * * · recurring: true".into()));
        assert_eq!(card("mcp__x__y", json!({"ids": [1, 2], "opts": {"a": 1}})), ("Allow mcp__x__y?".into(), "ids: [1,2] · opts: {\"a\":1}".into()));
    }

    /// The same through the real exit path, for every chat agent's adapter: a program that printed a start-up warning
    /// and closed in order ends with no reason; one that failed ends with its last line.
    #[cfg(unix)]
    #[test]
    fn every_chat_agent_ends_a_clean_close_without_a_reason() {
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        let warn = "printf '\\033[31mERROR\\033[0m Codex is ignoring 1 unrecognized configuration setting.\\n  user (~/.codex/config.toml): `mcp_servers.playwright.type` is ignored.\\n' >&2";
        let adapters: Vec<(&str, fn() -> Box<dyn Adapter>)> = vec![
            ("claude", || Box::new(Claude::new("/w"))),
            ("codex", || Box::new(Codex::new("/w", None))),
            ("omo", || Box::new(Pi::new("/w", "OmO"))),
            ("pi", || Box::new(Pi::new("/w", "pi"))),
            ("opencode", || adapter_for("opencode", "/w", None).unwrap()),
        ];
        for (name, make) in adapters {
            for (script, code, want) in [(format!("{warn}; exit 0"), 0, String::new()), (format!("{warn}; echo 'Error: it broke' >&2; exit 3"), 3, "Error: it broke".to_string())] {
                let c = ChatSessions::default();
                let (out, sink) = collect();
                c.spawn(vec!["/bin/sh".into(), "-c".into(), script.into()], &tmp, None, &[], make(), sink).unwrap();
                assert!(wait_for(|| out.lock().unwrap().iter().any(|o| matches!(o, ChatOut::Exit(..))), 10), "{name}");
                let got = out.lock().unwrap().clone();
                assert!(got.iter().any(|o| matches!(o, ChatOut::Exit(Some(c), e) if *c == code && *e == want)), "{name} exit {code}: {got:?}");
            }
        }
    }

    #[test]
    fn codex_resume_takes_only_a_thread_uuid() {
        let c = ChatSessions::default();
        let tmp = std::env::temp_dir();
        for bad in ["x", "--yolo", "01a1c3b9-4b7f-7542-900c-c5f4dc80eef", "../01a1c3b9-4b7f-7542-900c-c5f4dc80eefa"] {
            assert!(c.start_agent("codex", &tmp, Some(bad), &[], None, |_| {}).is_err(), "{bad}");
        }
        assert!(c.start_agent("pi", &tmp, Some("01a1c3b9-4b7f-7542-900c-c5f4dc80eefa"), &[], None, |_| {}).is_err());
        assert_eq!(c.count(), 0);
    }

    // ---- attached files: each agent's own image input (shapes checked against claude 2.1.322, codex 0.167,
    // omo 5.0 beta on 2026-11-11: each read a word from a PNG sent this way) -----------------------------------

    fn pic() -> Picture {
        Picture { path: "/h/.omher/session-files/s1/1-word.png".into(), mime: "image/png".into(), data: "iVBORw0KGgo=".into() }
    }
    fn with_pic(text: &str) -> Input {
        Input::Send { text: text.into(), images: vec![pic()], id: String::new() }
    }

    #[test]
    fn the_ui_sends_picture_paths_and_text_only_messages_still_parse() {
        let i: Input = serde_json::from_value(json!({"kind": "send", "text": "hi"})).unwrap();
        assert_eq!(i, Input::send("hi"));
        let i: Input = serde_json::from_value(json!({"kind": "send", "text": "look", "images": ["/h/.omher/session-files/s1/1-a.png"]})).unwrap();
        let Input::Send { images, .. } = i else { panic!() };
        assert_eq!(images, [Picture { path: "/h/.omher/session-files/s1/1-a.png".into(), ..Picture::default() }]);
        // the UI cannot hand the shell bytes or a type: only a path, which resolve() checks and reads
        assert!(serde_json::from_value::<Input>(json!({"kind": "send", "text": "x", "images": [{"path": "/a", "data": "AAAA"}]})).is_err());
    }

    #[test]
    fn claude_gets_pictures_as_base64_image_blocks_before_the_text() {
        let mut c = claude_up_raw();
        let st = c.on_input(with_pic("What does it say?")).unwrap();
        let m: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(
            m["message"]["content"],
            json!([{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}}, {"type": "text", "text": "What does it say?"}])
        );
        // a picture with nothing typed: no empty text block
        let mut c = claude_up_raw();
        let st = c.on_input(with_pic("")).unwrap();
        let m: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(m["message"]["content"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn pi_and_omo_get_pictures_as_the_prompt_images() {
        let mut p = Pi::new("/w/proj", "OmO");
        p.start();
        let st = p.on_input(with_pic("What does it say?")).unwrap();
        let cmd: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert_eq!(s(&cmd, "type"), "prompt");
        assert_eq!(s(&cmd, "message"), "What does it say?");
        assert_eq!(cmd["images"], json!([{"type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png"}]));
        let st = p.on_input(Input::send("no picture")).unwrap();
        let cmd: Value = serde_json::from_str(&st.write[0]).unwrap();
        assert!(cmd.get("images").is_none());
    }

    #[test]
    fn resolve_reads_only_pictures_omher_saved() {
        let home = std::env::temp_dir().join(format!("omher-resolve-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let home = home.canonicalize().unwrap();
        let png = session_files::save(&home, "s1", "word.png", b"\x89PNG").unwrap();
        let mut i = Input::Send { text: "x".into(), images: vec![Picture::from(png.to_string_lossy().into_owned())], id: String::new() };
        i.resolve(&home).unwrap();
        let Input::Send { images, .. } = &i else { panic!() };
        assert_eq!((images[0].mime.as_str(), images[0].data.as_str()), ("image/png", "iVBORw=="));
        let txt = session_files::save(&home, "s1", "notes.txt", b"a").unwrap();
        let outside = home.join("secret.png");
        std::fs::write(&outside, b"x").unwrap();
        for bad in [txt.to_string_lossy().into_owned(), outside.to_string_lossy().into_owned(), "/etc/hosts".into(), "relative.png".into()] {
            let mut i = Input::Send { text: "x".into(), images: vec![Picture::from(bad.clone())], id: String::new() };
            assert!(i.resolve(&home).is_err(), "{bad}");
        }
        // other inputs carry no files
        assert!(Input::Interrupt.resolve(&home).is_ok());
        let _ = std::fs::remove_dir_all(&home);
    }

    // ---- what a session shows of the agent's work: diffs, its todo list, thinking, edit and resend ----

    fn of_kind<'a>(events: &'a [Event], name: &str) -> Vec<&'a Event> {
        events.iter().filter(|e| s(e, "event") == name).collect()
    }

    #[test]
    fn diff_lines_are_capped_and_counted() {
        let big: String = (0..450).map(|i| format!("line {i}\n")).collect();
        let f = input_diff("Write", &json!({"file_path": "/w/proj/big.txt", "content": big}), "/w/proj").unwrap();
        assert_eq!(f["lines"].as_array().unwrap().len(), DIFF_LINES);
        assert_eq!((f["added"].as_u64(), f["more"].as_u64()), (Some(450), Some(50)));
        assert_eq!(s(&f, "path"), "big.txt");
        // MultiEdit: one hunk per edit; a non-file tool has none
        let m = input_diff("MultiEdit", &json!({"file_path": "/w/proj/a.ts", "edits": [{"old_string": "a", "new_string": "b"}, {"old_string": "c", "new_string": "d"}]}), "/w/proj").unwrap();
        assert_eq!(m["lines"], json!(["-a", "+b", "@@", "-c", "+d"]));
        assert!(input_diff("Bash", &json!({"command": "ls"}), "/w/proj").is_none());
        // the rpc and acp agents have no rewind; DSH neither
        assert!(Pi::new("/w/proj", "OmO").on_input(Input::Rewind).is_err());
    }

    // -- steer queue: a message omher held while a turn ran, handed to the running turn or sent first --

    fn steer(text: &str, id: &str) -> Input {
        Input::Steer { id: id.into(), text: text.into() }
    }

    #[test]
    fn steer_input_reads_from_the_ui() {
        let i: Input = serde_json::from_value(json!({"kind": "steer", "id": "local-s2", "text": "also the docs"})).unwrap();
        assert_eq!(i, steer("also the docs", "local-s2"));
    }

    #[test]
    fn an_agent_without_steer_refuses_it() {
        for id in ["claude", "codex", "pi", "omp", "omo"] {
            assert!(steers(id), "{id}");
        }
        for id in ["dsh", "opencode", "gemini", "grok", ""] {
            assert!(!steers(id), "{id}");
        }
        // an ACP agent runs one prompt at a time: no mid-turn input, even with a turn running
        let mut a = Acp::new(acp_agent("opencode").unwrap(), "/w/proj", None);
        a.start();
        a.on_input(Input::send("hi")).unwrap();
        assert!(a.in_turn());
        let e = a.on_input(steer("also", "x")).unwrap_err();
        assert!(e.contains("cannot take a message into a running answer"), "{e}");
    }

    #[test]
    fn a_claude_chat_keeps_the_usage_record_of_its_account_and_sees_every_line() {
        let home = std::env::temp_dir().join(format!("omher-usage-tap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        let event = r#"{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1795420800,"rateLimitType":"seven_day","overageStatus":"rejected","unifiedWindows":{"seven_day":{"utilization":0.06,"resetsAt":1795420800,"status":"allowed"}}}}"#;
        let init = r#"{"type":"system","subtype":"init","session_id":"s1","model":"claude-opus-4-1"}"#;
        let mut plain = Claude::new("/w/proj");
        let mut tapped = UsageTap::wrap(Box::new(Claude::new("/w/proj")), home.clone(), "work".into());
        for line in [init, event] {
            assert_eq!(tapped.on_line(line).events, plain.on_line(line).events, "{line}");
        }
        let rec: Value = serde_json::from_str(&std::fs::read_to_string(home.join(".omher/usage/claude/work.json")).unwrap()).unwrap();
        assert_eq!(rec["windows"]["seven_day"], json!({"used_percent": 6.0, "resets_at": 1795420800.0}));
        assert_eq!((rec["status"].clone(), rec["source"].clone()), (json!("allowed"), json!("chat")));
        assert_eq!(tapped.name(), plain.name());
        let _ = std::fs::remove_dir_all(&home);
    }

    #[test]
    fn iso_secs_rejects_out_of_range_dates_without_overflow() {
        assert_eq!(iso_secs("9223372036854775807-01-01T00:00:00Z"), None);
        assert_eq!(iso_secs("2026-13-01T00:00:00Z"), None);
        assert_eq!(iso_secs("2026-01-32T00:00:00Z"), None);
        assert!(iso_secs("2026-11-12T15:53:23.423Z").is_some());
    }
}

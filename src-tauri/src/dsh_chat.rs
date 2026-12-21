//! DSH chats: DeepSeek Harness (deepseek-ai/deepseek-harness) as an omher chat.
//!
//! The harness ships no terminal profile and no long-lived stdio mode a person can answer approvals in, so each
//! message is one run of its headless profile, `dsh --profile headless --patch <overlay> --json [--session-id
//! session-<uuid>] -`, with the message on stdin ([`crate::sessions::dsh_turn_args`]). The first run reports the
//! harness's session id; every later message continues that session with `--session-id`. Its `--json` events
//! (`session`, `status`, `thinking`, `text`, `tool_call`, `tool_result`, `final`, `error`) become the bot chat's
//! events ([`Dsh`], pure, tested on recorded streams).
//!
//! Approvals: headless runs under the harness's own `workspace-write` sandbox (pinned with `DSH_PERMISSION_MODE`)
//! and has no approval channel, so anything that needs a person's yes (writing outside the folder, a wider
//! sandbox) is refused by the harness, never allowed. omher shows those refusals as failed steps.

use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::agent_chat::{call_detail, clip, ev, exit_turn_end, exit_why, last_line, s, tool_kind, ChatOut, Event, Input, Picture};
use crate::sessions::{dsh_patch_path, dsh_turn_args, kill_watched, launch_for, resume_args, watched_exit, while_unreaped, DSH_HEADLESS_PATCH};

/// The harness's `--json` run events for one DSH chat, across its messages. Pure: lines in, events out.
#[derive(Default)]
pub struct Dsh {
    cwd: String,
    /// `session-<uuid>`, once the harness reported it (or the one this chat continues)
    pub session: String,
    msg: u64,
    turn: bool,
    interrupted: bool,
    /// the last `turn_end` reason: kind and error message
    reason: Option<(String, String)>,
}

/// The harness's answer to `--session-id` naming a session it does not have (deleted, or another machine's).
fn is_stale(err: &str) -> bool {
    err.contains("does not exist") && err.contains("--session-id")
}

impl Dsh {
    pub fn new(cwd: &str, session: Option<&str>) -> Dsh {
        Dsh { cwd: cwd.into(), session: session.unwrap_or_default().into(), ..Dsh::default() }
    }

    /// A message was sent: a run starts.
    pub fn begin(&mut self) -> Vec<Event> {
        self.turn = true;
        self.interrupted = false;
        self.reason = None;
        vec![ev("turn.start", json!({}))]
    }

    /// The person pressed Stop; the run's end then reads as interrupted.
    pub fn interrupt(&mut self) {
        self.interrupted = true;
    }

    fn end(&mut self, kind: &str, err: &str) -> Vec<Event> {
        if !self.turn {
            return vec![];
        }
        if kind == "error" && !self.interrupted && !self.session.is_empty() && is_stale(err) {
            return self.open_failure();
        }
        self.turn = false;
        let outcome = match kind {
            _ if self.interrupted => "interrupted",
            "aborted" | "interrupted" => "interrupted",
            "error" => "error",
            _ => "done",
        };
        let mut f = json!({"outcome": outcome});
        if outcome == "error" {
            f["error"] = Value::String(if err.is_empty() { "DeepSeek Harness stopped".into() } else { friendly(err) });
        }
        vec![ev("turn.end", f)]
    }

    /// One line of the harness's stdout.
    pub fn on_line(&mut self, line: &str) -> Vec<Event> {
        if !self.turn {
            return vec![];
        }
        let Ok(v) = serde_json::from_str::<Value>(line) else { return vec![] };
        match s(&v, "type").as_str() {
            "session" => {
                let id = s(&v, "sessionId");
                if id.is_empty() || id == self.session {
                    return vec![];
                }
                if !self.session.is_empty() || resume_args("dsh", &id).is_err() {
                    return self.open_failure();
                }
                self.session = id.clone();
                vec![ev("session.info", json!({"agent_session": id}))]
            }
            "thinking" => vec![crate::agent_chat::thinking_event(&s(&v, "text"))],
            "text" => {
                let t = s(&v, "text");
                if t.trim().is_empty() {
                    return vec![];
                }
                self.msg += 1;
                vec![ev("message", json!({"id": format!("dsh-m{}", self.msg), "text": t}))]
            }
            "tool_call" => {
                let name = s(&v, "tool");
                let input = v.get("input").cloned().unwrap_or(Value::Null);
                vec![ev("tool.start", json!({"tool_id": s(&v, "callId"), "name": tool_kind(&name), "detail": call_detail(&name, &input, &self.cwd)}))]
            }
            "tool_result" => {
                let ok = s(&v, "status") == "completed" && v.get("error").is_none();
                vec![ev("tool.end", json!({"tool_id": s(&v, "callId"), "name": "", "ok": ok, "ms": 0}))]
            }
            "status" if s(&v, "phase") == "turn_end" => {
                let r = &v["reason"];
                self.reason = Some((s(r, "kind"), r.get("error").map(|e| s(e, "message")).unwrap_or_default()));
                vec![]
            }
            "final" => {
                let (kind, err) = match v.get("reason").filter(|r| r.is_object()) {
                    Some(r) => (s(r, "kind"), r.get("error").map(|e| s(e, "message")).unwrap_or_default()),
                    None => self.reason.clone().unwrap_or_else(|| ("completed".into(), String::new())),
                };
                self.end(&kind, &err)
            }
            // a failure outside a turn (an unknown session, a usage error): the stream ends without `final`
            "error" => self.end("error", &s(&v, "message")),
            _ => vec![],
        }
    }

    fn open_failure(&mut self) -> Vec<Event> {
        self.turn = false;
        let message = "DeepSeek Harness could not open this conversation.";
        vec![
            ev("session.error", json!({"kind":"open_failed", "message":message})),
            ev("turn.end", json!({"outcome":"error", "error":message})),
        ]
    }

    /// The run's process ended. A run that wrote no `final` ends here, with the reason from its stderr.
    pub fn finish(&mut self, code: Option<i32>, err: &str) -> Vec<Event> {
        if !self.turn {
            return vec![];
        }
        if self.interrupted {
            return self.end("aborted", "");
        }
        if !self.session.is_empty() && is_stale(err) {
            return self.open_failure();
        }
        self.turn = false;
        vec![exit_turn_end(code, &friendly(err))]
    }
}

/// The message with each attached picture named by its saved path (the UI's wording for attached files).
fn with_pictures(text: &str, images: &[Picture]) -> String {
    if images.is_empty() {
        return text.to_string();
    }
    let head = if images.len() == 1 { "Attached file (a copy omher saved; open it with your tools):" } else { "Attached files (copies omher saved; open them with your tools):" };
    let list: Vec<String> = images.iter().map(|p| format!("- {}", p.path)).collect();
    [text.trim().to_string(), format!("{head}\n{}", list.join("\n"))].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join("\n\n")
}

/// A calm line for a harness error: a missing key says where to add one, anything else its first line.
pub fn friendly(err: &str) -> String {
    let e = err.trim().trim_start_matches("dsh: ");
    if e.contains("MISSING_CREDENTIAL") || e.contains("no credential for provider") {
        return "DeepSeek Harness has no key for its model. Add one in the DeepSeek Harness app (Models), then send again.".into();
    }
    clip(last_line(e), 200)
}

// ---------------------------------------------------------------------------------------------
// One DSH chat: a run per message
// ---------------------------------------------------------------------------------------------

type Sink = Arc<Mutex<Box<dyn FnMut(ChatOut) + Send>>>;

struct Run {
    child: Arc<Mutex<Child>>,
    pid: u32,
    tree: Arc<Option<crate::sessions::ProcessTree>>,
    exited: Arc<AtomicBool>,
}

struct Inner {
    _folder_use: Arc<crate::worktrees::FolderUse>,
    cwd: PathBuf,
    patch: PathBuf,
    /// the harness CLI as `launch_for("dsh")` resolved it, and the child PATH
    launch: Vec<OsString>,
    path_env: OsString,
    state: Mutex<Dsh>,
    sink: Sink,
    closed: AtomicBool,
    run: Mutex<Option<Run>>,
}

/// A DSH chat. Cloning shares it.
#[derive(Clone)]
pub struct DshChat(Arc<Inner>);

fn deliver(sink: &Sink, events: Vec<Event>) {
    if events.is_empty() {
        return;
    }
    if let Ok(mut f) = sink.lock() {
        for e in events {
            f(ChatOut::Event(e));
        }
    }
}

fn patch_argument(launch: &[OsString], patch: &Path) -> Result<PathBuf, String> {
    if launch.first().is_some_and(|program| program == "cmd.exe") {
        return crate::sessions::cmd_path_arg(patch.to_str().ok_or("invalid DSH overlay path")?).map(PathBuf::from);
    }
    Ok(patch.to_owned())
}

/// Only prepare the built-in overlay beneath the user's own state directory.
fn write_patch(path: &Path) -> Result<(), String> {
    let dir = path.parent().ok_or("no DSH folder")?;
    let state = dir.parent().ok_or("no state folder")?;
    let home = state.parent().ok_or("no home folder")?;
    if !home.is_absolute() || dsh_patch_path(home) != path {
        return Err("invalid DSH overlay path".into());
    }
    #[cfg(unix)]
    {
        crate::shell_init::private_dir(state, false).ok_or("unsafe state folder")?;
        crate::shell_init::private_dir(dir, true).ok_or("unsafe DSH folder")?;
    }
    #[cfg(not(unix))]
    for folder in [state, dir] {
        match std::fs::create_dir(folder) {
            Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(e.to_string()),
            _ => {}
        }
        let m = std::fs::symlink_metadata(folder).map_err(|e| e.to_string())?;
        if !m.is_dir() || crate::layout::is_reparse_point(&m) {
            return Err("unsafe DSH folder".into());
        }
    }
    match std::fs::symlink_metadata(path) {
        Ok(m) => {
            if !m.is_file() || crate::layout::is_reparse_point(&m) {
                return Err("invalid DSH overlay file".into());
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::MetadataExt;
                // SAFETY: geteuid has no preconditions and cannot fail.
                if m.nlink() != 1 || m.uid() != unsafe { libc::geteuid() } {
                    return Err("shared DSH overlay file".into());
                }
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    #[cfg(unix)]
    crate::shell_init::ensure_private_text(path, DSH_HEADLESS_PATCH).ok_or("cannot prepare the private DSH overlay")?;
    #[cfg(not(unix))]
    crate::sessions::write_private_json_atomic(dir, "headless.patch.yml", DSH_HEADLESS_PATCH.as_bytes())?;
    Ok(())
}

fn home() -> Result<PathBuf, String> {
    crate::user_home()
}

impl DshChat {
    /// A DSH chat in `cwd`, continuing harness session `resume` (`session-<uuid>`) when given. Nothing runs yet:
    /// each message starts one run.
    pub fn start<F>(cwd: &Path, resume: Option<&str>, sink: F) -> Result<DshChat, String>
    where
        F: FnMut(ChatOut) + Send + 'static,
    {
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(format!("not a folder: {}", cwd.display()));
        }
        if let Some(r) = resume {
            resume_args("dsh", r)?;
        }
        let (launch, path_env) = launch_for("dsh")?;
        let chat = DshChat(Arc::new(Inner {
            _folder_use: crate::worktrees::occupy(cwd)?,
            cwd: cwd.to_path_buf(),
            patch: dsh_patch_path(&home()?),
            launch,
            path_env,
            state: Mutex::new(Dsh::new(&cwd.to_string_lossy(), resume)),
            sink: Arc::new(Mutex::new(Box::new(sink))),
            closed: AtomicBool::new(false),
            run: Mutex::new(None),
        }));
        if let Some(r) = resume {
            deliver(&chat.0.sink, vec![ev("session.info", json!({"agent_session": r}))]);
        }
        Ok(chat)
    }

    pub fn input(&self, input: Input) -> Result<(), String> {
        match input {
            // headless takes text only: attached pictures are named by their saved copy, as other files are
            Input::Send { text, images, .. } => self.launch(&with_pictures(&text, &images)),
            Input::Interrupt => {
                let run = self.0.run.lock().unwrap();
                let r = run.as_ref().ok_or("nothing is running")?;
                self.0.state.lock().unwrap().interrupt();
                interrupt(r);
                Ok(())
            }
            Input::Approve { .. } | Input::Clarify { .. } => Err("DeepSeek Harness asks nothing in this chat".into()),
            Input::Model { .. } => Err("DeepSeek Harness uses the model set in its own app".into()),
            Input::Mode { .. } | Input::Effort { .. } => Err("DeepSeek Harness uses the mode and effort set in its own app".into()),
            Input::Rewind => Err("DeepSeek Harness cannot take a message back here".into()),
            // one headless run per message: nothing to add to a running one
            Input::Steer { .. } => Err("DeepSeek Harness cannot take a message into a running answer".into()),
        }
    }

    /// One message launches exactly one run. A failed resume never reroutes the message.
    fn launch(&self, text: &str) -> Result<(), String> {
        let inner = &self.0;
        let mut slot = inner.run.lock().unwrap();
        if inner.closed.load(Ordering::SeqCst) {
            return Err("the session has ended".into());
        }
        if slot.is_some() {
            return Err("DeepSeek Harness is still answering; send this when it is done".into());
        }
        let prepared = crate::session_end::prepare_start();
        let patch = patch_argument(&inner.launch, &inner.patch)?;
        write_patch(&inner.patch)?;
        let session = inner.state.lock().unwrap().session.clone();
        let mut argv = inner.launch.clone();
        argv.extend(dsh_turn_args(&patch, Some(session.as_str()).filter(|s| !s.is_empty()))?);
        let mut cmd = command_for(&argv, &inner.cwd, &inner.path_env)?;
        if inner.closed.load(Ordering::SeqCst) {
            return Err("the session has ended".into());
        }
        prepared.admit()?;
        let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", Path::new(&argv[0]).display()))?;
        let mut stdin = child.stdin.take().ok_or("no stdin")?;
        let mut stdout = child.stdout.take().ok_or("no stdout")?;
        let mut stderr = child.stderr.take().ok_or("no stderr")?;
        let task = text.to_string();
        thread::spawn(move || {
            let _ = stdin.write_all(task.as_bytes());
        });
        let pid = child.id();
        let tree = Arc::new(crate::sessions::ProcessTree::adopt(&child));
        let child = Arc::new(Mutex::new(child));
        let exited = Arc::new(AtomicBool::new(false));
        *slot = Some(Run { child: child.clone(), pid, tree: tree.clone(), exited: exited.clone() });
        drop(slot);
        let events = inner.state.lock().unwrap().begin();
        deliver(&inner.sink, events);

        let tail = Arc::new(Mutex::new(String::new()));
        {
            let tail = tail.clone();
            thread::spawn(move || {
                let mut buf = [0u8; 4096];
                while let Ok(n) = stderr.read(&mut buf) {
                    if n == 0 {
                        break;
                    }
                    let mut t = tail.lock().unwrap();
                    t.push_str(&String::from_utf8_lossy(&buf[..n]));
                    if t.len() > 4000 {
                        let cut = (t.len() - 2000..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(t.len());
                        t.drain(..cut);
                    }
                }
            });
        }
        // Release the run slot before turn.end can trigger the next queued message.
        let terminal = Arc::new(Mutex::new(Vec::new()));
        let read_done = Arc::new(AtomicBool::new(false));
        {
            let (me, done) = (self.clone(), read_done.clone());
            let (terminal, tree, child, exited) = (terminal.clone(), tree.clone(), child.clone(), exited.clone());
            thread::spawn(move || {
                let mut pending: Vec<u8> = Vec::new();
                let mut buf = [0u8; 16 * 1024];
                let feed = |raw: &[u8]| {
                    let line = String::from_utf8_lossy(raw);
                    let mut end = terminal.lock().unwrap();
                    if done.load(Ordering::SeqCst) || me.0.closed.load(Ordering::SeqCst) {
                        return;
                    }
                    let events = me.0.state.lock().unwrap().on_line(line.trim_end_matches('\r'));
                    if events.iter().any(|e| e["event"] == "turn.end") {
                        *end = events;
                    } else {
                        drop(end);
                        deliver(&me.0.sink, events);
                    }
                };
                loop {
                    match stdout.read(&mut buf) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if pending.len() + n > 16 * 1024 * 1024 {
                                if tree.is_some() {
                                    kill_watched(&tree, &child, &exited);
                                }
                                pending.clear();
                                break;
                            }
                            pending.extend_from_slice(&buf[..n]);
                            while let Some(i) = pending.iter().position(|c| *c == b'\n') {
                                let rest = pending.split_off(i + 1);
                                let line = std::mem::replace(&mut pending, rest);
                                feed(&line[..line.len() - 1]);
                            }
                        }
                    }
                }
                if !pending.is_empty() {
                    feed(&pending);
                }
                done.store(true, Ordering::SeqCst);
            });
        }
        {
            let me = self.clone();
            thread::spawn(move || {
                let code = loop {
                    if let Some(st) = watched_exit(&tree, &child, &exited) {
                        break st.code();
                    }
                    thread::sleep(Duration::from_millis(40));
                };
                let deadline = Instant::now() + Duration::from_millis(800);
                while !read_done.load(Ordering::SeqCst) && Instant::now() < deadline {
                    thread::sleep(Duration::from_millis(10));
                }
                // code 0 is an orderly end: what it printed on the way is no reason
                let err = exit_why(code, &tail.lock().unwrap());
                let mut end = terminal.lock().unwrap();
                read_done.store(true, Ordering::SeqCst);
                let mut events = std::mem::take(&mut *end);
                events.extend(me.0.state.lock().unwrap().finish(code, &err));
                drop(end);
                *me.0.run.lock().unwrap() = None;
                if !me.0.closed.load(Ordering::SeqCst) {
                    deliver(&me.0.sink, events);
                }
            });
        }
        Ok(())
    }

    /// Stop a running message (interrupt, then a hard kill after `grace`). The chat itself holds no process.
    pub fn stop(&self, grace: Duration) {
        self.0.closed.store(true, Ordering::SeqCst);
        let run = self.0.run.lock().unwrap().take();
        if let Some(r) = run {
            interrupt(&r);
            let deadline = Instant::now() + grace;
            while !r.exited.load(Ordering::SeqCst) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(25));
            }
            kill_watched(&r.tree, &r.child, &r.exited);
        }
    }
}

/// SIGINT to the run's process group (the harness's own interrupt: it ends the turn as aborted); Windows has no
/// such signal for a console-less child, so the run is ended there.
fn interrupt(r: &Run) {
    while_unreaped(&r.child, &r.exited, |_child| {
        #[cfg(unix)]
        unsafe {
            if r.pid > 1 {
                libc::kill(-(r.pid as i32), libc::SIGINT);
            }
        }
        #[cfg(not(unix))]
        {
            let _ = _child.kill();
        }
    });
}

/// One run's command: `argv` in `cwd` on pipes, with the child PATH and `DSH_PERMISSION_MODE=workspace-write`
/// (the harness's own default, pinned so an inherited setting cannot widen it). Nothing else is added.
/// Inside a Linux AppImage the harness gets the host environment, not the image's library paths (#2778).
fn command_for(argv: &[OsString], cwd: &Path, path_env: &OsString) -> Result<Command, String> {
    command_with(argv, cwd, path_env, crate::appimage::host_env)
}

/// [`command_for`] with the last environment step given (`host`, run after the command's own variables).
fn command_with(argv: &[OsString], cwd: &Path, path_env: &OsString, host: impl FnOnce(&mut Command)) -> Result<Command, String> {
    let prepared = crate::session_end::prepare_start();
    crate::session_end::may_start()?; // nothing new starts while omher is quitting (session_end.rs)
    let (prog, rest) = argv.split_first().ok_or("empty argv")?;
    let mut cmd = Command::new(prog);
    cmd.args(rest).current_dir(cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    cmd.env("PATH", path_env);
    cmd.env("DSH_PERMISSION_MODE", "workspace-write");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
        if std::env::var_os("LANG").is_none() {
            cmd.env("LANG", "en_US.UTF-8");
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    host(&mut cmd);
    prepared.admit()?;
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    // Private checkout only: these tests require withheld recorded CLI inputs.
    // - a_stand_in_harness_runs_one_process_per_message
    // - a_stand_in_harness_without_the_session_gets_the_message_once
    // - real_missing_key_says_where_to_add_one
    // - real_tool_steps_and_a_refused_escalation
    // - real_two_messages_one_session
    use super::*;

    #[cfg(unix)]
    #[test]
    fn quitting_during_chat_environment_preparation_refuses_the_command() {
        crate::tests::in_own_process("dsh_chat::tests::quitting_during_chat_environment_preparation_refuses_the_command", || {
            let result = command_with(&["/bin/true".into()], &std::env::temp_dir(), &OsString::new(), |_| {
                crate::session_end::exiting();
            });
            assert_eq!(result.unwrap_err(), crate::session_end::QUITTING);
        });
    }

    #[test]
    fn dsh_patch_escapes_only_the_shim_argument_and_never_its_write_destination() {
        let launch = [OsString::from("cmd.exe"), "/c".into(), "dsh.cmd".into()];
        let path = Path::new(r"C:\a&b\patch.yml");
        assert_eq!(patch_argument(&launch, path).unwrap(), Path::new(r"C:\a^&b\patch.yml"));
        assert_eq!(patch_argument(&["dsh".into()], path).unwrap(), path);
        for bad in ["!env!", "a\rb", "a & b", "%home%", "a\"b"] {
            assert!(patch_argument(&launch, Path::new(bad)).is_err());
        }
    }

    /// The real harness, started the way omher starts it: `launch_for("dsh")` (detection, which must land on
    /// DeepSeek Harness's own CLI), then a DSH chat's own runs (the overlay, `--profile headless --json`, then
    /// `--session-id`). One message, then one that needs the first. The CLI runs under `sh -c '"$0" "$@" | tee'`
    /// only so its raw lines land in `OMHER_DSH_RECORD` for the fixtures; argv, env and stdin are the chat's own.
    /// Spends two real turns: `OMHER_DSH_RECORD=<file> cargo test real_dsh_chat -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn real_dsh_chat_continues_its_session() {
        let dir = std::env::temp_dir().join(format!("omher-real-dsh-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        let (launch, path_env) = launch_for("dsh").unwrap();
        println!("dsh = {launch:?}");
        assert!(launch[0].to_string_lossy().contains("DeepSeek Harness"), "{launch:?}");
        let rec = std::env::var("OMHER_DSH_RECORD").unwrap_or_else(|_| dir.join("rec.jsonl").to_string_lossy().into_owned());
        let mut wrapped: Vec<OsString> = vec!["/bin/sh".into(), "-c".into(), format!("\"$0\" \"$@\" | tee -a '{rec}'").into()];
        wrapped.extend(launch);
        let out = Arc::new(Mutex::new(Vec::<Event>::new()));
        let o = out.clone();
        let chat = DshChat(Arc::new(Inner {
            _folder_use: crate::worktrees::occupy(&dir).unwrap(),
            cwd: dir.clone(),
            patch: dsh_patch_path(&home().unwrap()),
            launch: wrapped,
            path_env,
            state: Mutex::new(Dsh::new(&dir.to_string_lossy(), None)),
            sink: Arc::new(Mutex::new(Box::new(move |x| {
                if let ChatOut::Event(e) = x {
                    if s(&e, "event") != "thinking" {
                        println!("event {e}");
                    }
                    o.lock().unwrap().push(e)
                }
            }))),
            closed: AtomicBool::new(false),
            run: Mutex::new(None),
        }));
        let idle = || {
            let deadline = Instant::now() + Duration::from_secs(240);
            thread::sleep(Duration::from_millis(300));
            while chat.0.run.lock().unwrap().is_some() && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(100));
            }
        };
        chat.input(Input::Send { text: "Pick one fruit and one whole number between 10 and 99. Reply with only those two, like: mango 37".into(), images: vec![], id: String::new() }).unwrap();
        idle();
        chat.input(Input::Send { text: "Multiply the number you just picked by 3. Reply with only the fruit and the result.".into(), images: vec![], id: String::new() }).unwrap();
        idle();
        let got = out.lock().unwrap().clone();
        let msgs: Vec<String> = got.iter().filter(|e| s(e, "event") == "message").map(|e| s(e, "text")).collect();
        let sessions: Vec<String> = got.iter().filter(|e| s(e, "event") == "session.info").map(|e| s(e, "agent_session")).collect();
        println!("answers {msgs:?} session {sessions:?}");
        assert_eq!(sessions.len(), 1, "{got:?}");
        assert_eq!(msgs.len(), 2, "{got:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    fn run(d: &mut Dsh, lines: &[String]) -> Vec<Event> {
        let mut out = d.begin();
        for l in lines {
            out.extend(d.on_line(l));
        }
        out
    }

    fn names(events: &[Event]) -> Vec<String> {
        events.iter().map(|e| s(e, "event")).collect()
    }

    fn of<'a>(events: &'a [Event], name: &str) -> Vec<&'a Event> {
        events.iter().filter(|e| s(e, "event") == name).collect()
    }

    #[test]
    fn an_error_event_or_a_silent_exit_ends_the_turn_once() {
        let mut d = Dsh::new("/w/proj", None);
        d.begin();
        let ev = d.on_line(r#"{"type":"error","message":"session \"session-00000000-0000-4000-8000-000000000000\" does not exist; omit --session-id to start a new Session"}"#);
        assert_eq!(s(&ev[0], "outcome"), "error");
        assert!(s(&ev[0], "error").contains("does not exist"));
        assert!(d.finish(Some(1), "x").is_empty());
        // a run that died without writing anything ends with its stderr
        d.begin();
        let ev = d.finish(Some(1), "dsh: boom");
        assert_eq!((s(&ev[0], "outcome"), s(&ev[0], "error")), ("error".into(), "boom".into()));
        // Stop: the run's end reads as interrupted, however it ended
        d.begin();
        d.interrupt();
        let ev = d.finish(Some(130), "");
        assert_eq!(s(&ev[0], "outcome"), "interrupted");
        d.begin();
        d.interrupt();
        let ev = d.on_line(r#"{"type":"final","text":"","reason":{"kind":"aborted"}}"#);
        assert_eq!(s(&ev[0], "outcome"), "interrupted");
        // garbage and unknown events are ignored
        assert!(d.on_line("not json").is_empty() && d.on_line(r#"{"type":"later"}"#).is_empty());
    }

    #[test]
    fn pictures_are_named_in_the_message() {
        assert_eq!(with_pictures("look", &[]), "look");
        let p = Picture::from("/h/.omher/sessions/s1/shot.png".to_string());
        assert_eq!(with_pictures("look", &[p.clone()]), "look\n\nAttached file (a copy omher saved; open it with your tools):\n- /h/.omher/sessions/s1/shot.png");
        assert!(with_pictures("", &[p.clone(), p]).starts_with("Attached files (copies omher saved; open them with your tools):\n- "));
    }

    fn patch_home(name: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let dir = std::env::temp_dir().join(format!("omher-dsh-{name}-{}-{stamp}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        dir
    }

    #[cfg(unix)]
    #[test]
    fn the_overlay_refuses_an_aliased_state_directory() {
        let dir = patch_home("state");
        let target = dir.join("other");
        std::fs::create_dir(&target).unwrap();
        std::os::unix::fs::symlink(&target, dir.join(".omher")).unwrap();
        assert!(write_patch(&dsh_patch_path(&dir)).is_err());
        assert!(!target.join("dsh").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn the_overlay_never_mutates_a_shared_file_or_opens_a_special_file() {
        use std::os::unix::{fs::PermissionsExt, net::UnixListener};
        let dir = patch_home("shared");
        let p = dsh_patch_path(&dir);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        let target = dir.join("other");
        std::fs::write(&target, b"existing").unwrap();
        std::fs::hard_link(&target, &p).unwrap();
        assert!(write_patch(&p).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"existing");
        std::fs::remove_file(&p).unwrap();
        let socket = UnixListener::bind(&p).unwrap();
        assert!(write_patch(&p).is_err());
        drop(socket);
        std::fs::remove_file(&p).unwrap();
        std::fs::write(&p, DSH_HEADLESS_PATCH).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_patch(&p).unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn the_overlay_is_fixed_text_and_never_written_through_a_link() {
        let dir = patch_home("patch");
        let p = dsh_patch_path(&dir);
        assert!(p.ends_with(Path::new(".omher").join("dsh").join("headless.patch.yml")));
        write_patch(&p).unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), DSH_HEADLESS_PATCH);
        std::fs::write(&p, "- id: something-else\n").unwrap();
        write_patch(&p).unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), DSH_HEADLESS_PATCH);
        // only the three credential rows, each turned on; nothing that loads code or widens the sandbox
        let ids: Vec<&str> = DSH_HEADLESS_PATCH.lines().filter_map(|l| l.strip_prefix("- id: ")).collect();
        assert_eq!(ids, ["credentials", "authorization", "deepseek-account"]);
        assert_eq!(DSH_HEADLESS_PATCH.matches("disabled: false").count(), 3);
        for bad in ["name:", "!!js", "insert", "sandbox", "config"] {
            assert!(!DSH_HEADLESS_PATCH.contains(bad), "{bad}");
        }
        #[cfg(unix)]
        {
            std::fs::remove_file(&p).unwrap();
            let link = p;
            std::os::unix::fs::symlink(dir.join("elsewhere.yml"), &link).unwrap();
            assert!(write_patch(&link).is_err());
            assert!(!dir.join("elsewhere.yml").exists());
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn inputs_other_than_send_and_stop_are_refused() {
        let tmp = std::env::temp_dir().canonicalize().unwrap();
        // a stand-in chat (no harness needed): the launch argv is never run by these inputs
        let chat = DshChat(Arc::new(Inner {
            _folder_use: crate::worktrees::occupy(&tmp).unwrap(),
            cwd: tmp.clone(),
            patch: tmp.join("p.yml"),
            launch: vec!["/nonexistent".into()],
            path_env: OsString::new(),
            state: Mutex::new(Dsh::new("/w", None)),
            sink: Arc::new(Mutex::new(Box::new(|_| {}))),
            closed: AtomicBool::new(false),
            run: Mutex::new(None),
        }));
        assert!(chat.input(Input::Interrupt).is_err());
        assert!(chat.input(Input::Approve { request_id: "a".into(), choice: "once".into() }).is_err());
        assert!(chat.input(Input::Clarify { request_id: "a".into(), answer: Value::Null }).is_err());
        assert!(chat.input(Input::Model { model: "x".into() }).is_err());
        assert!(chat.input(Input::Mode { mode: "plan".into() }).is_err());
        assert!(chat.input(Input::Effort { effort: "high".into() }).is_err());
        assert!(!chat.0.run.lock().unwrap().is_some());
        // a resume that is not a harness session id is refused before anything else
        assert!(DshChat::start(&tmp, Some("eee5079a-c52e-4526-b633-f3d8cb7d6394"), |_| {}).is_err());
        assert!(DshChat::start(&tmp, Some("session-x --yolo"), |_| {}).is_err());
    }

    #[test]
    fn a_dsh_run_gets_the_host_environment_inside_an_appimage() {
        use std::ffi::OsStr;
        const APPDIR: &str = "/tmp/.mount_omherX";
        let argv: Vec<OsString> = vec!["/opt/dsh/bin/dsh".into(), "--json".into()];
        let path = OsString::from("/tmp/.mount_omherX/usr/bin:/usr/bin");
        let cmd = command_with(&argv, Path::new("/w/proj"), &path, |c| {
            // what the AppImage's AppRun exports, then the strip command_for applies
            c.env("PYTHONHOME", "/tmp/.mount_omherX/usr/").env("LD_LIBRARY_PATH", "/tmp/.mount_omherX/usr/lib:/opt/host/lib");
            crate::appimage::host_env_in(c, OsStr::new(APPDIR));
        })
        .unwrap();
        let env: std::collections::HashMap<_, _> =
            cmd.get_envs().map(|(k, v)| (k.to_string_lossy().into_owned(), v.map(|v| v.to_string_lossy().into_owned()))).collect();
        assert_eq!(env["PYTHONHOME"], None);
        assert_eq!(env["LD_LIBRARY_PATH"].as_deref(), Some("/opt/host/lib"));
        assert_eq!(env["PATH"].as_deref(), Some("/usr/bin"));
        assert_eq!(env["DSH_PERMISSION_MODE"].as_deref(), Some("workspace-write"), "the run's own variables stay");
        assert!(env.values().flatten().all(|v| !v.contains(APPDIR)));
    }

    /// QA stream `dsh-stale.view.txt`: a message continuing a session the harness no longer has fails with
    /// `session "session-…" does not exist; omit --session-id to start a new Session`.
    const STALE: &str = r#"{"type":"error","message":"session \"session-0badbeef-0000-4000-8000-000000000003\" does not exist; omit --session-id to start a new Session"}"#;

    #[test]
    fn dsh_stale_does_not_repeat_a_message_after_a_tool_response() {
        let saved = "session-0badbeef-0000-4000-8000-000000000003";
        let mut d = Dsh::new("/w/proj", Some(saved));
        d.begin();
        let event = d.on_line(r#"{"type":"tool_result","callId":"1","status":"completed"}"#);
        assert_eq!(names(&event), ["tool.end"]);
        let failure = d.on_line(STALE);
        assert_eq!(d.session, saved);
        assert_eq!(of(&failure, "turn.end").len(), 1);
        assert!(d.finish(Some(1), "").is_empty());
    }

    #[test]
    fn a_stale_session_preserves_its_id_and_fails_the_waiting_turn() {
        let saved = "session-0badbeef-0000-4000-8000-000000000003";
        for stderr in [true, false] {
            let mut d = Dsh::new("/w/proj", Some(saved));
            let mut events = d.begin();
            if !stderr {
                events.extend(d.on_line(STALE));
            }
            events.extend(d.finish(Some(1), "session does not exist; omit --session-id"));
            assert_eq!(names(&events), ["turn.start", "session.error", "turn.end"]);
            assert_eq!(events[1]["kind"], "open_failed");
            assert_eq!(events[2]["outcome"], "error");
            assert_eq!(d.session, saved);
            assert!(!d.turn);
            assert!(d.on_line(STALE).is_empty());
            assert!(dsh_turn_args(Path::new("/h/p.yml"), Some(&d.session)).unwrap().iter().any(|a| a == "--session-id"));
        }
    }

    #[test]
    fn stop_wins_over_a_missing_session_and_no_answer_can_switch_sessions() {
        let saved = "session-0badbeef-0000-4000-8000-000000000003";
        let mut d = Dsh::new("/w/proj", Some(saved));
        d.begin();
        d.interrupt();
        assert_eq!(d.on_line(STALE)[0]["outcome"], "interrupted");
        assert!(d.finish(None, "").is_empty());
        d.begin();
        let other = d.on_line(r#"{"type":"session","sessionId":"session-0badbeef-0000-4000-8000-000000000004"}"#);
        assert_eq!(other[0]["kind"], "open_failed");
        assert_eq!(d.session, saved);
        let mut d = Dsh::new("/w/proj", None);
        d.begin();
        assert_eq!(d.on_line(STALE)[0]["outcome"], "error");
    }

}

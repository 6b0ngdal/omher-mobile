//! Supervise short-lived children that exchange data over pipes. A child can exit before
//! a descendant closes its copy of a pipe, or close its own pipes and keep running.

use crate::sessions::ProcessTree;
use std::process::{Child, Command, ExitStatus};
use std::time::{Duration, Instant};

pub(crate) fn separate_group(cmd: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = cmd;
}

pub(crate) struct PipedChild {
    pub child: Child,
    tree: Option<ProcessTree>,
    status: Option<ExitStatus>,
}

impl PipedChild {
    pub fn adopt(child: Child) -> Self {
        Self { tree: ProcessTree::adopt(&child), child, status: None }
    }

    fn stop(&mut self) {
        if self.status.is_some() {
            return;
        }
        if let Some(tree) = &self.tree {
            tree.kill();
        }
        let _ = self.child.kill();
        self.status = self.child.wait().ok();
    }

    fn exited(&mut self, drained: bool) -> Result<bool, String> {
        if self.status.is_some() {
            return Ok(true);
        }
        // Keep the leader's PID reserved until the pipes close or the drain deadline expires.
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        if !drained {
            if let Some(done) = crate::sessions::exit_observed(self.child.id(), false) {
                return Ok(done);
            }
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let _ = drained;
        self.status = self.child.try_wait().map_err(|e| e.to_string())?;
        Ok(self.status.is_some())
    }

    /// The caller processes a bounded batch at a time and reports EOF on all pipes.
    pub fn wait(
        mut self,
        limit: Duration,
        mut drain: impl FnMut() -> Result<bool, String>,
    ) -> Result<Option<i32>, String> {
        let start = Instant::now();
        let mut exited = None;
        loop {
            crate::session_end::may_start()?;
            if start.elapsed() >= limit {
                return Err("the child process timed out".into());
            }
            let drained = drain()?;
            if self.exited(drained)? {
                if drained {
                    return Ok(self.status.and_then(|status| status.code()));
                }
                if exited.get_or_insert_with(Instant::now).elapsed() >= Duration::from_millis(300) {
                    self.stop();
                    return Ok(self.status.and_then(|status| status.code()));
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

impl Drop for PipedChild {
    fn drop(&mut self) {
        self.stop();
    }
}

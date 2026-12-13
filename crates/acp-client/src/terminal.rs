use std::collections::HashMap;
use std::path::PathBuf;
use std::process::ExitStatus;
use std::process::Stdio;
use std::sync::Arc;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::sync::atomic::AtomicU64;
use std::sync::atomic::Ordering;
use std::time::Duration;

use agent_client_protocol::v1::schema as acp;
use tokio::io::AsyncRead;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::mpsc;
use tokio::sync::watch;
use tokio::task::JoinHandle;
use tokio::time::Instant;

use crate::AgentEvent;
use crate::process::Signal;
use crate::process::signal_group;

/// Fallback output cap when `outputByteLimit` is omitted.
const DEFAULT_MAX_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
/// Grace period between SIGTERM and SIGKILL when stopping a terminal's group.
const TERMINATE_GRACE: Duration = Duration::from_millis(200);
/// Upper bound on pipe draining after the leader process exits, in case a
/// background grandchild inherited stdio and stays open briefly.
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_millis(150);

struct OutputBuffer {
    text: String,
    truncated: bool,
    limit: usize,
}

impl OutputBuffer {
    fn new(limit: Option<u64>) -> Self {
        let limit = limit
            .map(|n| usize::try_from(n).unwrap_or(usize::MAX))
            .unwrap_or(DEFAULT_MAX_OUTPUT_BYTES);
        Self {
            text: String::new(),
            truncated: false,
            limit,
        }
    }

    fn append(&mut self, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.text.push_str(chunk);
        if self.text.len() > self.limit {
            self.truncated = true;
            if self.limit == 0 {
                self.text.clear();
                return;
            }
            let min_drop = self.text.len() - self.limit;
            let mut start = min_drop;
            while start < self.text.len() && !self.text.is_char_boundary(start) {
                start += 1;
            }
            if start >= self.text.len() {
                self.text.clear();
            } else {
                self.text.drain(..start);
            }
        }
    }
}

/// Incremental UTF-8 decoder that buffers up to 3 trailing incomplete bytes
/// across async read chunks so multi-byte codepoints never split into U+FFFD.
#[derive(Default)]
struct Utf8StreamDecoder {
    pending: [u8; 4],
    pending_len: usize,
}

impl Utf8StreamDecoder {
    fn push(&mut self, chunk: &[u8]) -> String {
        if chunk.is_empty() {
            return String::new();
        }
        let mut combined;
        let slice: &[u8] = if self.pending_len > 0 {
            combined = Vec::with_capacity(self.pending_len + chunk.len());
            combined.extend_from_slice(&self.pending[..self.pending_len]);
            combined.extend_from_slice(chunk);
            self.pending_len = 0;
            &combined
        } else {
            chunk
        };

        let mut out = String::new();
        let mut rest = slice;
        while !rest.is_empty() {
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    out.push_str(valid);
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        // SAFETY: `from_utf8` guarantees `rest[..valid_up_to]` is valid UTF-8.
                        if let Ok(valid) = std::str::from_utf8(&rest[..valid_up_to]) {
                            out.push_str(valid);
                        }
                    }
                    match err.error_len() {
                        Some(bad_len) => {
                            out.push('\u{FFFD}');
                            rest = &rest[valid_up_to + bad_len..];
                        }
                        None => {
                            let tail = &rest[valid_up_to..];
                            let len = tail.len().min(self.pending.len());
                            self.pending[..len].copy_from_slice(&tail[..len]);
                            self.pending_len = len;
                            break;
                        }
                    }
                }
            }
        }
        out
    }

    fn finish(&mut self) -> Option<String> {
        if self.pending_len > 0 {
            self.pending_len = 0;
            Some("\u{FFFD}".to_string())
        } else {
            None
        }
    }
}

struct TerminalEntry {
    session_id: acp::SessionId,
    terminal_id: acp::TerminalId,
    pgid: Mutex<Option<i32>>,
    output: Mutex<OutputBuffer>,
    exit_tx: watch::Sender<Option<acp::TerminalExitStatus>>,
    exit_rx: watch::Receiver<Option<acp::TerminalExitStatus>>,
    kill_tx: watch::Sender<bool>,
}

impl TerminalEntry {
    fn append_output(&self, delta: &str, events: &mpsc::UnboundedSender<AgentEvent>) {
        if delta.is_empty() {
            return;
        }
        let mut guard = self
            .output
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard.append(delta);
        let _ = events.send(AgentEvent::TerminalOutput {
            session_id: self.session_id.clone(),
            terminal_id: self.terminal_id.clone(),
            delta: delta.to_string(),
        });
    }

    fn snapshot(&self) -> (String, bool, Option<acp::TerminalExitStatus>) {
        let guard = self
            .output
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let exit_status = self.exit_rx.borrow().clone();
        (guard.text.clone(), guard.truncated, exit_status)
    }

    fn take_pgid(&self) -> Option<i32> {
        self.pgid
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }

    fn clear_pgid_if_gone(&self) {
        let mut guard = self
            .pgid
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(pgid) = *guard
            && !signal_group(pgid, Signal::Probe)
        {
            *guard = None;
        }
    }

    async fn wait_exited(&self) -> Option<acp::TerminalExitStatus> {
        let mut rx = self.exit_rx.clone();
        if let Some(status) = rx.borrow().clone() {
            return Some(status);
        }
        let _ = rx.wait_for(Option::is_some).await;
        rx.borrow().clone()
    }

    /// Kill the terminal and wait until its process group is completely gone.
    async fn terminate(&self, grace: Duration) -> Option<acp::TerminalExitStatus> {
        let _ = self.kill_tx.send(true);
        let status = self.wait_exited().await;
        if let Some(pgid) = self.take_pgid() {
            terminate_group_only(pgid, grace).await;
        }
        status
    }
}

impl Drop for TerminalEntry {
    fn drop(&mut self) {
        if let Some(pgid) = self.take_pgid()
            && signal_group(pgid, Signal::Probe)
        {
            signal_group(pgid, Signal::Kill);
        }
    }
}

pub(crate) struct TerminalManager {
    events: mpsc::UnboundedSender<AgentEvent>,
    default_cwd: Option<PathBuf>,
    env_remove: Vec<String>,
    entries: Mutex<HashMap<acp::TerminalId, Arc<TerminalEntry>>>,
    next_id: AtomicU64,
    closed: AtomicBool,
}

impl TerminalManager {
    pub(crate) fn new(
        events: mpsc::UnboundedSender<AgentEvent>,
        default_cwd: Option<PathBuf>,
        env_remove: Vec<String>,
    ) -> Self {
        Self {
            events,
            default_cwd,
            env_remove,
            entries: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        }
    }

    pub(crate) async fn create(
        &self,
        request: acp::CreateTerminalRequest,
    ) -> Result<acp::CreateTerminalResponse, agent_client_protocol::Error> {
        if self.closed.load(Ordering::Acquire) {
            return Err(
                agent_client_protocol::Error::internal_error().data("agent connection closed")
            );
        }
        if request.command.is_empty() {
            return Err(
                agent_client_protocol::Error::invalid_params().data("command must not be empty")
            );
        }
        if let Some(cwd) = &request.cwd
            && !cwd.is_absolute()
        {
            return Err(
                agent_client_protocol::Error::invalid_params().data("cwd must be an absolute path")
            );
        }

        let mut command = Command::new(&request.command);
        command.args(&request.args);
        for name in &self.env_remove {
            command.env_remove(name);
        }
        for var in &request.env {
            command.env(&var.name, &var.value);
        }
        if let Some(cwd) = request.cwd.as_ref().or(self.default_cwd.as_ref()) {
            command.current_dir(cwd);
        }
        command
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(unix)]
        {
            command.process_group(0);
        }
        #[cfg(target_os = "linux")]
        // SAFETY: prctl is async-signal-safe and touches no shared state.
        unsafe {
            command.pre_exec(|| {
                if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }

        let mut child = command
            .spawn()
            .map_err(agent_client_protocol::Error::into_internal_error)?;
        let pgid = child
            .id()
            .and_then(|pid| i32::try_from(pid).ok())
            .filter(|pgid| *pgid > 0);
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();

        let id_num = self.next_id.fetch_add(1, Ordering::Relaxed);
        let terminal_id = acp::TerminalId::new(format!("term_{id_num}"));
        let (exit_tx, exit_rx) = watch::channel(None);
        let (kill_tx, kill_rx) = watch::channel(false);
        let entry = Arc::new(TerminalEntry {
            session_id: request.session_id.clone(),
            terminal_id: terminal_id.clone(),
            pgid: Mutex::new(pgid),
            output: Mutex::new(OutputBuffer::new(request.output_byte_limit)),
            exit_tx,
            exit_rx,
            kill_tx,
        });

        {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if self.closed.load(Ordering::Acquire) {
                if let Some(pgid) = entry.take_pgid() {
                    signal_group(pgid, Signal::Kill);
                }
                return Err(
                    agent_client_protocol::Error::internal_error().data("agent connection closed")
                );
            }
            guard.insert(terminal_id.clone(), Arc::clone(&entry));
        }

        let display_command = std::iter::once(request.command.as_str())
            .chain(request.args.iter().map(String::as_str))
            .collect::<Vec<_>>()
            .join(" ");
        let _ = self.events.send(AgentEvent::TerminalCreated {
            session_id: request.session_id,
            terminal_id: terminal_id.clone(),
            command: display_command,
        });

        let events = self.events.clone();
        tokio::spawn(monitor_terminal(
            child, stdout, stderr, entry, kill_rx, events,
        ));

        Ok(acp::CreateTerminalResponse::new(terminal_id))
    }

    pub(crate) fn output(
        &self,
        request: &acp::TerminalOutputRequest,
    ) -> Result<acp::TerminalOutputResponse, agent_client_protocol::Error> {
        let entry = self.lookup(&request.session_id, &request.terminal_id)?;
        let (output, truncated, exit_status) = entry.snapshot();
        Ok(acp::TerminalOutputResponse::new(output, truncated).exit_status(exit_status))
    }

    pub(crate) async fn wait_for_exit(
        &self,
        request: acp::WaitForTerminalExitRequest,
    ) -> Result<acp::WaitForTerminalExitResponse, agent_client_protocol::Error> {
        let entry = self.lookup(&request.session_id, &request.terminal_id)?;
        let status = entry.wait_exited().await.ok_or_else(|| {
            agent_client_protocol::Error::internal_error().data("terminal closed")
        })?;
        Ok(acp::WaitForTerminalExitResponse::new(status))
    }

    pub(crate) async fn kill(
        &self,
        request: acp::KillTerminalRequest,
    ) -> Result<acp::KillTerminalResponse, agent_client_protocol::Error> {
        let entry = self.lookup(&request.session_id, &request.terminal_id)?;
        let _ = entry.terminate(TERMINATE_GRACE).await;
        Ok(acp::KillTerminalResponse::new())
    }

    pub(crate) async fn release(
        &self,
        request: acp::ReleaseTerminalRequest,
    ) -> Result<acp::ReleaseTerminalResponse, agent_client_protocol::Error> {
        let entry = {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(entry) = guard.get(&request.terminal_id) else {
                return Err(resource_not_found(&request.terminal_id));
            };
            if entry.session_id != request.session_id {
                return Err(resource_not_found(&request.terminal_id));
            }
            guard.remove(&request.terminal_id)
        };
        if let Some(entry) = entry {
            let _ = entry.terminate(TERMINATE_GRACE).await;
        }
        Ok(acp::ReleaseTerminalResponse::new())
    }

    pub(crate) async fn shutdown_all(&self) {
        self.closed.store(true, Ordering::Release);
        let entries: Vec<Arc<TerminalEntry>> = {
            let mut guard = self
                .entries
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard.drain().map(|(_, entry)| entry).collect()
        };
        let mut tasks = tokio::task::JoinSet::new();
        for entry in entries {
            tasks.spawn(async move {
                let _ = entry.terminate(TERMINATE_GRACE).await;
            });
        }
        while tasks.join_next().await.is_some() {}
    }

    fn lookup(
        &self,
        session_id: &acp::SessionId,
        terminal_id: &acp::TerminalId,
    ) -> Result<Arc<TerminalEntry>, agent_client_protocol::Error> {
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        guard
            .get(terminal_id)
            .filter(|entry| &entry.session_id == session_id)
            .cloned()
            .ok_or_else(|| resource_not_found(terminal_id))
    }
}

impl Drop for TerminalManager {
    fn drop(&mut self) {
        self.closed.store(true, Ordering::Release);
        let guard = self
            .entries
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        for entry in guard.values() {
            if let Some(pgid) = entry.take_pgid()
                && signal_group(pgid, Signal::Probe)
            {
                signal_group(pgid, Signal::Kill);
            }
        }
    }
}

fn resource_not_found(terminal_id: &acp::TerminalId) -> agent_client_protocol::Error {
    acp::Error::resource_not_found(Some(terminal_id.to_string())).into()
}

fn spawn_pipe_reader<R: AsyncRead + Unpin + Send + 'static>(
    pipe: Option<R>,
    entry: Arc<TerminalEntry>,
    events: mpsc::UnboundedSender<AgentEvent>,
) -> Option<JoinHandle<()>> {
    let mut reader = pipe?;
    Some(tokio::spawn(async move {
        let mut decoder = Utf8StreamDecoder::default();
        let mut buf = [0_u8; 16 * 1024];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) => break,
                Ok(n) => {
                    let text = decoder.push(&buf[..n]);
                    entry.append_output(&text, &events);
                }
                Err(_) => break,
            }
        }
        if let Some(tail) = decoder.finish() {
            entry.append_output(&tail, &events);
        }
    }))
}

async fn wait_for_kill(kill_rx: &mut watch::Receiver<bool>) {
    if *kill_rx.borrow() {
        return;
    }
    let _ = kill_rx.wait_for(|killed| *killed).await;
}

async fn monitor_terminal(
    mut child: tokio::process::Child,
    stdout: Option<tokio::process::ChildStdout>,
    stderr: Option<tokio::process::ChildStderr>,
    entry: Arc<TerminalEntry>,
    mut kill_rx: watch::Receiver<bool>,
    events: mpsc::UnboundedSender<AgentEvent>,
) {
    let mut stdout_task = spawn_pipe_reader(stdout, Arc::clone(&entry), events.clone());
    let mut stderr_task = spawn_pipe_reader(stderr, Arc::clone(&entry), events.clone());

    let pgid = *entry
        .pgid
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);

    let mut reaped_status = None;
    let killed = tokio::select! {
        res = child.wait() => {
            reaped_status = Some(res);
            false
        }
        () = wait_for_kill(&mut kill_rx) => true,
    };

    if killed {
        if let Some(pgid) = pgid
            && signal_group(pgid, Signal::Probe)
        {
            signal_group(pgid, Signal::Term);
            let deadline = Instant::now() + TERMINATE_GRACE;
            loop {
                if reaped_status.is_none() {
                    match child.try_wait() {
                        Ok(Some(status)) => reaped_status = Some(Ok(status)),
                        Ok(None) => {}
                        Err(err) => reaped_status = Some(Err(err)),
                    }
                }
                let alive = reaped_status.is_none() || signal_group(pgid, Signal::Probe);
                if !alive {
                    break;
                }
                if Instant::now() >= deadline {
                    signal_group(pgid, Signal::Kill);
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
        }
        if reaped_status.is_none() {
            reaped_status = Some(child.wait().await);
        }
    }

    drain_reader(&mut stdout_task).await;
    drain_reader(&mut stderr_task).await;

    entry.clear_pgid_if_gone();

    let exit_status = match reaped_status {
        Some(Ok(status)) => to_terminal_exit_status(status),
        Some(Err(err)) => {
            tracing::warn!(terminal = %entry.terminal_id, "terminal wait failed: {err}");
            acp::TerminalExitStatus::new()
        }
        None => acp::TerminalExitStatus::new(),
    };

    let _ = events.send(AgentEvent::TerminalExited {
        session_id: entry.session_id.clone(),
        terminal_id: entry.terminal_id.clone(),
        exit_status: exit_status.clone(),
    });
    let _ = entry.exit_tx.send(Some(exit_status));
}

async fn drain_reader(task: &mut Option<JoinHandle<()>>) {
    let Some(handle) = task.take() else {
        return;
    };
    let abort = handle.abort_handle();
    if tokio::time::timeout(PIPE_DRAIN_TIMEOUT, handle)
        .await
        .is_err()
    {
        abort.abort();
    }
}

async fn terminate_group_only(pgid: i32, grace: Duration) {
    if !signal_group(pgid, Signal::Probe) {
        return;
    }
    signal_group(pgid, Signal::Term);
    let deadline = Instant::now() + grace;
    loop {
        if !signal_group(pgid, Signal::Probe) {
            return;
        }
        if Instant::now() >= deadline {
            signal_group(pgid, Signal::Kill);
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

fn to_terminal_exit_status(status: ExitStatus) -> acp::TerminalExitStatus {
    let exit_code = status.code().and_then(|code| u32::try_from(code).ok());
    let signal = if exit_code.is_none() {
        unix_signal_name(status)
    } else {
        None
    };
    acp::TerminalExitStatus::new()
        .exit_code(exit_code)
        .signal(signal)
}

#[cfg(unix)]
fn unix_signal_name(status: ExitStatus) -> Option<String> {
    use std::os::unix::process::ExitStatusExt;
    let sig = status.signal()?;
    let name = match sig {
        libc::SIGHUP => "SIGHUP".to_string(),
        libc::SIGINT => "SIGINT".to_string(),
        libc::SIGQUIT => "SIGQUIT".to_string(),
        libc::SIGILL => "SIGILL".to_string(),
        libc::SIGABRT => "SIGABRT".to_string(),
        libc::SIGKILL => "SIGKILL".to_string(),
        libc::SIGSEGV => "SIGSEGV".to_string(),
        libc::SIGPIPE => "SIGPIPE".to_string(),
        libc::SIGALRM => "SIGALRM".to_string(),
        libc::SIGTERM => "SIGTERM".to_string(),
        other => format!("SIG{other}"),
    };
    Some(name)
}

#[cfg(not(unix))]
fn unix_signal_name(_status: ExitStatus) -> Option<String> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    #[test]
    fn truncates_output_at_valid_utf8_character_boundary() {
        let mut buf = OutputBuffer::new(Some(4));
        buf.append("ab🚀c");
        assert!(buf.truncated);
        assert_eq!(buf.text, "c");
        assert!(buf.text.len() <= 4);

        let mut buf2 = OutputBuffer::new(Some(5));
        buf2.append("ab🚀c");
        assert!(buf2.truncated);
        assert_eq!(buf2.text, "🚀c");
        assert_eq!(buf2.text.len(), 5);

        let mut buf3 = OutputBuffer::new(Some(6));
        buf3.append("你好世界");
        assert!(buf3.truncated);
        assert_eq!(buf3.text, "世界");
        assert_eq!(buf3.text.len(), 6);

        let mut buf4 = OutputBuffer::new(Some(0));
        buf4.append("abc");
        assert!(buf4.truncated);
        assert_eq!(buf4.text, "");
    }

    #[test]
    fn incremental_utf8_decoder_reassembles_split_codepoints() {
        let mut decoder = Utf8StreamDecoder::default();
        let bytes = "a🚀你b".as_bytes();
        let p1 = decoder.push(&bytes[..3]); // 'a' + first 2 bytes of 🚀
        let p2 = decoder.push(&bytes[3..7]); // last 2 bytes of 🚀 + first 2 bytes of 你
        let p3 = decoder.push(&bytes[7..]); // last byte of 你 + 'b'
        assert_eq!(format!("{p1}{p2}{p3}"), "a🚀你b");
        assert_eq!(decoder.finish(), None);
    }
}

#![allow(clippy::expect_used, clippy::unwrap_used)]

use std::collections::BTreeMap;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::Mutex;
use std::time::Duration;

use acp_client::AgentCommand;
use acp_client::AgentConnection;
use acp_client::AgentEvent;
use acp_client::ClientOptions;
use acp_client::FsOptions;
use acp_client::schema as acp;
use agent_client_protocol::Agent;
use agent_client_protocol::ByteStreams;
use agent_client_protocol::ErrorCode;
use agent_client_protocol::JsonRpcRequest;
use agent_client_protocol::on_receive_request;
use agent_client_protocol::schema::ProtocolVersion;
use agent_client_protocol::v1::ConnectionTo;
use agent_client_protocol::v1::Responder;
use tokio::sync::mpsc;
use tokio_util::compat::TokioAsyncReadCompatExt;
use tokio_util::compat::TokioAsyncWriteCompatExt;

const AGENT_ENV: &str = "ACP_CLIENT_CAP_TEST_AGENT";

fn main() -> ExitCode {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    if std::env::var_os(AGENT_ENV).is_some() {
        runtime.block_on(run_probe_agent());
        return ExitCode::SUCCESS;
    }

    runtime.block_on(async {
        disabled_rejects_all_seven_client_rpcs().await;
        granular_fs_options_gate_individual_methods().await;
        enabled_serves_fs_terminal_truncation_kill_and_release().await;
        disconnect_and_shutdown_kill_entire_terminal_process_group().await;
    });
    println!("client_capabilities integration tests: 4/4 passed");
    ExitCode::SUCCESS
}

fn self_probe_command() -> AgentCommand {
    let exe = std::env::current_exe().expect("current_exe");
    AgentCommand {
        command: exe.to_string_lossy().into_owned(),
        env: vec![(AGENT_ENV.to_string(), "1".to_string())],
        ..AgentCommand::default()
    }
}

async fn run_probe_agent() {
    let client_caps: Arc<Mutex<Option<acp::ClientCapabilities>>> = Arc::new(Mutex::new(None));
    let caps_init = Arc::clone(&client_caps);
    let caps_prompt = Arc::clone(&client_caps);

    let transport = ByteStreams::new(
        tokio::io::stdout().compat_write(),
        tokio::io::stdin().compat(),
    );
    Agent
        .v1()
        .name("acp-client-cap-probe")
        .on_receive_request(
            async move |req: acp::InitializeRequest, responder, _cx| {
                *caps_init.lock().expect("caps lock") = Some(req.client_capabilities);
                responder.respond(
                    acp::InitializeResponse::new(ProtocolVersion::V1)
                        .agent_capabilities(acp::AgentCapabilities::new().load_session(false)),
                )
            },
            on_receive_request!(),
        )
        .on_receive_request(
            async move |_req: acp::NewSessionRequest, responder, _cx| {
                responder.respond(acp::NewSessionResponse::new("cap_sess_1"))
            },
            on_receive_request!(),
        )
        .on_receive_request(
            async move |req: acp::PromptRequest,
                        responder: Responder<acp::PromptResponse>,
                        cx: ConnectionTo<agent_client_protocol::Client>| {
                let caps = caps_prompt
                    .lock()
                    .expect("caps lock")
                    .clone()
                    .expect("initialized before prompt");
                let task_cx = cx.clone();
                cx.spawn(async move {
                    let result = handle_agent_prompt(req, caps, task_cx).await;
                    let _ = responder.respond_with_result(result);
                    Ok(())
                })
            },
            on_receive_request!(),
        )
        .connect_to(transport)
        .await
        .expect("probe agent serve");
}

fn prompt_text(prompt: &[acp::ContentBlock]) -> String {
    prompt
        .iter()
        .filter_map(|block| match block {
            acp::ContentBlock::Text(t) => Some(t.text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

async fn send_err_code<Req: JsonRpcRequest>(
    cx: &ConnectionTo<agent_client_protocol::Client>,
    req: Req,
) -> Result<(), (i32, String)> {
    match cx.send_request(req).block_task().await {
        Ok(_) => Ok(()),
        Err(err) => Err((i32::from(err.code), err.message)),
    }
}

async fn send_text_note(
    cx: &ConnectionTo<agent_client_protocol::Client>,
    session_id: &acp::SessionId,
    text: String,
) {
    let _ = cx.send_notification(acp::SessionNotification::new(
        session_id.clone(),
        acp::SessionUpdate::AgentMessageChunk(acp::ContentChunk::new(text.into())),
    ));
}

async fn handle_agent_prompt(
    req: acp::PromptRequest,
    caps: acp::ClientCapabilities,
    cx: ConnectionTo<agent_client_protocol::Client>,
) -> Result<acp::PromptResponse, agent_client_protocol::Error> {
    let cmd = prompt_text(&req.prompt);
    let parts: Vec<&str> = cmd.split_whitespace().collect();
    let sid = req.session_id.clone();

    match parts.first().copied().unwrap_or("") {
        "CHECK_DISABLED" => {
            let path = Path::new(parts[1]).to_path_buf();
            assert!(!caps.fs.read_text_file);
            assert!(!caps.fs.write_text_file);
            assert!(!caps.terminal);
            assert!(caps.meta.is_none());

            let method_not_found = i32::from(ErrorCode::METHOD_NOT_FOUND);
            let mut codes = BTreeMap::new();
            codes.insert(
                "fs_read",
                send_err_code(
                    &cx,
                    acp::ReadTextFileRequest::new(sid.clone(), path.clone()),
                )
                .await
                .expect_err("fs/read_text_file must be -32601")
                .0,
            );
            codes.insert(
                "fs_write",
                send_err_code(
                    &cx,
                    acp::WriteTextFileRequest::new(sid.clone(), path.clone(), "blocked"),
                )
                .await
                .expect_err("fs/write_text_file must be -32601")
                .0,
            );
            codes.insert(
                "term_create",
                send_err_code(
                    &cx,
                    acp::CreateTerminalRequest::new(sid.clone(), "echo").args(vec!["x".into()]),
                )
                .await
                .expect_err("terminal/create must be -32601")
                .0,
            );
            codes.insert(
                "term_output",
                send_err_code(&cx, acp::TerminalOutputRequest::new(sid.clone(), "term_0"))
                    .await
                    .expect_err("terminal/output must be -32601")
                    .0,
            );
            codes.insert(
                "term_wait",
                send_err_code(
                    &cx,
                    acp::WaitForTerminalExitRequest::new(sid.clone(), "term_0"),
                )
                .await
                .expect_err("terminal/wait_for_exit must be -32601")
                .0,
            );
            codes.insert(
                "term_kill",
                send_err_code(&cx, acp::KillTerminalRequest::new(sid.clone(), "term_0"))
                    .await
                    .expect_err("terminal/kill must be -32601")
                    .0,
            );
            codes.insert(
                "term_release",
                send_err_code(&cx, acp::ReleaseTerminalRequest::new(sid.clone(), "term_0"))
                    .await
                    .expect_err("terminal/release must be -32601")
                    .0,
            );
            for (name, code) in &codes {
                assert_eq!(
                    *code, method_not_found,
                    "{name} expected -32601, got {code}"
                );
            }
            send_text_note(&cx, &sid, serde_json::to_string(&codes).expect("json")).await;
        }
        "CHECK_READ_ONLY" => {
            let read_path = Path::new(parts[1]).to_path_buf();
            let write_path = Path::new(parts[2]).to_path_buf();
            assert!(caps.fs.read_text_file);
            assert!(!caps.fs.write_text_file);
            assert!(!caps.terminal);
            assert!(caps.meta.is_none());

            let read = cx
                .send_request(acp::ReadTextFileRequest::new(sid.clone(), read_path))
                .block_task()
                .await
                .expect("read ok");
            let write_err = send_err_code(
                &cx,
                acp::WriteTextFileRequest::new(sid.clone(), write_path, "nope"),
            )
            .await
            .expect_err("write rejected");
            assert_eq!(write_err.0, i32::from(ErrorCode::METHOD_NOT_FOUND));
            let term_err = send_err_code(&cx, acp::CreateTerminalRequest::new(sid.clone(), "true"))
                .await
                .expect_err("terminal rejected");
            assert_eq!(term_err.0, i32::from(ErrorCode::METHOD_NOT_FOUND));
            send_text_note(&cx, &sid, read.content).await;
        }
        "CHECK_WRITE_ONLY" => {
            let write_path = Path::new(parts[1]).to_path_buf();
            let read_path = Path::new(parts[2]).to_path_buf();
            assert!(!caps.fs.read_text_file);
            assert!(caps.fs.write_text_file);

            cx.send_request(acp::WriteTextFileRequest::new(
                sid.clone(),
                write_path,
                "write-only-ok",
            ))
            .block_task()
            .await
            .expect("write ok");
            let read_err =
                send_err_code(&cx, acp::ReadTextFileRequest::new(sid.clone(), read_path))
                    .await
                    .expect_err("read rejected");
            assert_eq!(read_err.0, i32::from(ErrorCode::METHOD_NOT_FOUND));
            send_text_note(&cx, &sid, "WRITE_ONLY_DONE".to_string()).await;
        }
        "CHECK_FULL_ON" => {
            let dir = Path::new(parts[1]).to_path_buf();
            assert!(caps.fs.read_text_file);
            assert!(caps.fs.write_text_file);
            assert!(caps.terminal);
            let meta = caps
                .meta
                .as_ref()
                .expect("_meta present when terminal=true");
            assert_eq!(meta.get("terminal_output"), Some(&serde_json::json!(true)));
            assert_eq!(
                meta.get("terminal_output_delta"),
                Some(&serde_json::json!(true))
            );

            // 1. fs/write_text_file creates parent dirs & fs/read_text_file supports line/limit
            let nested = dir.join("a/b/c/lines.txt");
            cx.send_request(acp::WriteTextFileRequest::new(
                sid.clone(),
                nested.clone(),
                "第一行\n第二行\n第三行\n第四行\n",
            ))
            .block_task()
            .await
            .expect("write nested");

            let full = cx
                .send_request(acp::ReadTextFileRequest::new(sid.clone(), nested.clone()))
                .block_task()
                .await
                .expect("read full");
            assert_eq!(full.content, "第一行\n第二行\n第三行\n第四行\n");

            let slice = cx
                .send_request(
                    acp::ReadTextFileRequest::new(sid.clone(), nested.clone())
                        .line(2)
                        .limit(2),
                )
                .block_task()
                .await
                .expect("read slice");
            assert_eq!(slice.content, "第二行\n第三行\n");

            let line0 = send_err_code(
                &cx,
                acp::ReadTextFileRequest::new(sid.clone(), nested.clone()).line(0),
            )
            .await
            .expect_err("line=0 invalid params");
            assert_eq!(line0.0, i32::from(ErrorCode::INVALID_PARAMS));

            let missing = send_err_code(
                &cx,
                acp::ReadTextFileRequest::new(sid.clone(), dir.join("missing.txt")),
            )
            .await
            .expect_err("missing resource");
            assert_eq!(missing.0, -32002);

            // 2. terminal/create with UTF-8 outputByteLimit truncation
            let trunc = cx
                .send_request(
                    acp::CreateTerminalRequest::new(sid.clone(), "sh")
                        .args(vec!["-c".into(), "printf '你好世界XYZ'".into()])
                        .cwd(Some(dir.clone()))
                        .output_byte_limit(Some(6)),
                )
                .block_task()
                .await
                .expect("trunc create");
            let wait_trunc = cx
                .send_request(acp::WaitForTerminalExitRequest::new(
                    sid.clone(),
                    trunc.terminal_id.clone(),
                ))
                .block_task()
                .await
                .expect("trunc wait");
            assert_eq!(wait_trunc.exit_status.exit_code, Some(0));
            let trunc_out = cx
                .send_request(acp::TerminalOutputRequest::new(
                    sid.clone(),
                    trunc.terminal_id.clone(),
                ))
                .block_task()
                .await
                .expect("trunc output");
            assert!(trunc_out.truncated);
            assert!(trunc_out.output.len() <= 6);
            assert_eq!(trunc_out.output, "界XYZ");
            cx.send_request(acp::ReleaseTerminalRequest::new(
                sid.clone(),
                trunc.terminal_id,
            ))
            .block_task()
            .await
            .expect("trunc release");

            // 3. Multi-stage output + AgentEvent stream check
            let streamed = cx
                .send_request(
                    acp::CreateTerminalRequest::new(sid.clone(), "sh")
                        .args(vec![
                            "-c".into(),
                            "printf 'PART_A\\n'; sleep 0.05; printf 'PART_B\\n' >&2; exit 4".into(),
                        ])
                        .cwd(Some(dir.clone())),
                )
                .block_task()
                .await
                .expect("streamed create");
            let wait_stream = cx
                .send_request(acp::WaitForTerminalExitRequest::new(
                    sid.clone(),
                    streamed.terminal_id.clone(),
                ))
                .block_task()
                .await
                .expect("stream wait");
            assert_eq!(wait_stream.exit_status.exit_code, Some(4));
            cx.send_request(acp::ReleaseTerminalRequest::new(
                sid.clone(),
                streamed.terminal_id,
            ))
            .block_task()
            .await
            .expect("stream release");

            // 4. terminal/kill leaves output and wait_for_exit readable until release
            let killed = cx
                .send_request(
                    acp::CreateTerminalRequest::new(sid.clone(), "sh")
                        .args(vec![
                            "-c".into(),
                            "printf 'ALIVE_LINE\\n'; exec sleep 30".into(),
                        ])
                        .cwd(Some(dir.clone())),
                )
                .block_task()
                .await
                .expect("kill create");
            tokio::time::sleep(Duration::from_millis(80)).await;
            cx.send_request(acp::KillTerminalRequest::new(
                sid.clone(),
                killed.terminal_id.clone(),
            ))
            .block_task()
            .await
            .expect("terminal/kill");
            let after_kill_wait = cx
                .send_request(acp::WaitForTerminalExitRequest::new(
                    sid.clone(),
                    killed.terminal_id.clone(),
                ))
                .block_task()
                .await
                .expect("wait_for_exit still readable after kill");
            assert!(
                after_kill_wait.exit_status.exit_code.is_some()
                    || after_kill_wait.exit_status.signal.is_some()
            );
            let after_kill_out = cx
                .send_request(acp::TerminalOutputRequest::new(
                    sid.clone(),
                    killed.terminal_id.clone(),
                ))
                .block_task()
                .await
                .expect("output still readable after kill");
            assert!(after_kill_out.output.contains("ALIVE_LINE"));
            assert!(after_kill_out.exit_status.is_some());

            cx.send_request(acp::ReleaseTerminalRequest::new(
                sid.clone(),
                killed.terminal_id.clone(),
            ))
            .block_task()
            .await
            .expect("terminal/release");
            let after_release = send_err_code(
                &cx,
                acp::TerminalOutputRequest::new(sid.clone(), killed.terminal_id),
            )
            .await
            .expect_err("output must return -32002 after release");
            assert_eq!(after_release.0, -32002);

            send_text_note(&cx, &sid, "FULL_ON_OK".to_string()).await;
        }
        "SPAWN_ORPHAN_GROUP" => {
            let pid_file = Path::new(parts[1]).to_path_buf();
            let dir = Path::new(parts[2]).to_path_buf();
            let created = cx
                .send_request(
                    acp::CreateTerminalRequest::new(sid.clone(), "sh")
                        .args(vec![
                            "-c".into(),
                            format!(
                                "sleep 30 & child=$!; printf '%s %s\\n' \"$$\" \"$child\" > '{}'; wait",
                                pid_file.display()
                            ),
                        ])
                        .cwd(Some(dir)),
                )
                .block_task()
                .await
                .expect("spawn orphan group");
            for _ in 0..100 {
                if let Ok(raw) = std::fs::read_to_string(&pid_file)
                    && raw.split_whitespace().count() == 2
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            send_text_note(&cx, &sid, created.terminal_id.0.to_string()).await;
        }
        other => panic!("unexpected test command: {other}"),
    }

    Ok(acp::PromptResponse::new(acp::StopReason::EndTurn))
}

async fn run_prompt_and_collect(
    conn: &AgentConnection,
    events: &mut mpsc::UnboundedReceiver<AgentEvent>,
    session_id: acp::SessionId,
    text: String,
) -> (String, Vec<AgentEvent>) {
    conn.prompt(acp::PromptRequest::new(session_id, vec![text.into()]))
        .expect("prompt send");
    let mut reply = String::new();
    let mut captured = Vec::new();
    while let Some(ev) = events.recv().await {
        match &ev {
            AgentEvent::SessionUpdate(note) => {
                if let acp::SessionUpdate::AgentMessageChunk(chunk) = &note.update
                    && let acp::ContentBlock::Text(t) = &chunk.content
                {
                    reply.push_str(&t.text);
                }
            }
            AgentEvent::PromptFinished { result, .. } => {
                let resp = result.as_ref().expect("prompt finished ok");
                assert_eq!(resp.stop_reason, acp::StopReason::EndTurn);
                captured.push(ev);
                break;
            }
            AgentEvent::Exited { reason, .. } => panic!("agent exited mid-prompt: {reason}"),
            _ => {}
        }
        captured.push(ev);
    }
    (reply, captured)
}

async fn disabled_rejects_all_seven_client_rpcs() {
    let dir = tempfile::tempdir().expect("tempdir");
    let sample = dir.path().join("sample.txt");
    std::fs::write(&sample, "hello").expect("seed");

    let (conn, mut events) = AgentConnection::connect(
        self_probe_command(),
        &ClientOptions {
            name: "test".into(),
            version: "1".into(),
            ..ClientOptions::default()
        },
    )
    .await
    .expect("connect");

    let sess = conn
        .new_session(acp::NewSessionRequest::new(dir.path().to_path_buf()))
        .await
        .expect("new_session");
    let (reply, _) = run_prompt_and_collect(
        &conn,
        &mut events,
        sess.session_id,
        format!("CHECK_DISABLED {}", sample.display()),
    )
    .await;
    let parsed: BTreeMap<String, i32> = serde_json::from_str(&reply).expect("json map");
    assert_eq!(parsed.len(), 7);
    assert!(parsed.values().all(|code| *code == -32601));
    conn.shutdown().await;
}

async fn granular_fs_options_gate_individual_methods() {
    let dir = tempfile::tempdir().expect("tempdir");
    let read_file = dir.path().join("readable.txt");
    let blocked_write = dir.path().join("blocked.txt");
    let allowed_write = dir.path().join("written.txt");
    std::fs::write(&read_file, "READ_OK").expect("seed");

    // 1. Read-only FS
    {
        let (conn, mut events) = AgentConnection::connect(
            self_probe_command(),
            &ClientOptions {
                name: "test".into(),
                version: "1".into(),
                fs: FsOptions {
                    read_text_file: true,
                    write_text_file: false,
                },
                terminal: false,
                ..ClientOptions::default()
            },
        )
        .await
        .expect("connect");
        let sess = conn
            .new_session(acp::NewSessionRequest::new(dir.path().to_path_buf()))
            .await
            .expect("new_session");
        let (reply, _) = run_prompt_and_collect(
            &conn,
            &mut events,
            sess.session_id,
            format!(
                "CHECK_READ_ONLY {} {}",
                read_file.display(),
                blocked_write.display()
            ),
        )
        .await;
        assert_eq!(reply, "READ_OK");
        assert!(!blocked_write.exists());
        conn.shutdown().await;
    }

    // 2. Write-only FS
    {
        let (conn, mut events) = AgentConnection::connect(
            self_probe_command(),
            &ClientOptions {
                name: "test".into(),
                version: "1".into(),
                fs: FsOptions {
                    read_text_file: false,
                    write_text_file: true,
                },
                terminal: false,
                ..ClientOptions::default()
            },
        )
        .await
        .expect("connect");
        let sess = conn
            .new_session(acp::NewSessionRequest::new(dir.path().to_path_buf()))
            .await
            .expect("new_session");
        let (reply, _) = run_prompt_and_collect(
            &conn,
            &mut events,
            sess.session_id,
            format!(
                "CHECK_WRITE_ONLY {} {}",
                allowed_write.display(),
                read_file.display()
            ),
        )
        .await;
        assert_eq!(reply, "WRITE_ONLY_DONE");
        assert_eq!(
            std::fs::read_to_string(&allowed_write).expect("written"),
            "write-only-ok"
        );
        conn.shutdown().await;
    }
}

async fn enabled_serves_fs_terminal_truncation_kill_and_release() {
    let dir = tempfile::tempdir().expect("tempdir");
    let (conn, mut events) = AgentConnection::connect(
        self_probe_command(),
        &ClientOptions {
            name: "test".into(),
            version: "1".into(),
            fs: FsOptions::all(),
            terminal: true,
            ..ClientOptions::default()
        },
    )
    .await
    .expect("connect");

    let sess = conn
        .new_session(acp::NewSessionRequest::new(dir.path().to_path_buf()))
        .await
        .expect("new_session");
    let (reply, captured) = run_prompt_and_collect(
        &conn,
        &mut events,
        sess.session_id,
        format!("CHECK_FULL_ON {}", dir.path().display()),
    )
    .await;
    assert_eq!(reply, "FULL_ON_OK");

    let mut created_count = 0;
    let mut streamed_deltas = String::new();
    let mut saw_exit_4 = false;
    for ev in &captured {
        match ev {
            AgentEvent::TerminalCreated { .. } => created_count += 1,
            AgentEvent::TerminalOutput { delta, .. } => streamed_deltas.push_str(delta),
            AgentEvent::TerminalExited { exit_status, .. } if exit_status.exit_code == Some(4) => {
                saw_exit_4 = true;
            }
            _ => {}
        }
    }
    assert_eq!(created_count, 3);
    assert!(streamed_deltas.contains("PART_A"));
    assert!(streamed_deltas.contains("PART_B"));
    assert!(saw_exit_4);

    conn.shutdown().await;
}

fn proc_alive(pid: u32) -> bool {
    let path = format!("/proc/{pid}/stat");
    let Ok(stat) = std::fs::read_to_string(path) else {
        return false;
    };
    stat.rfind(')')
        .and_then(|idx| stat.as_bytes().get(idx + 2).copied())
        .is_some_and(|state| state != b'Z' && state != b'X')
}

async fn disconnect_and_shutdown_kill_entire_terminal_process_group() {
    let dir = tempfile::tempdir().expect("tempdir");
    let pid_file = dir.path().join("pids.txt");

    let (conn, mut events) = AgentConnection::connect(
        self_probe_command(),
        &ClientOptions {
            name: "test".into(),
            version: "1".into(),
            fs: FsOptions::all(),
            terminal: true,
            ..ClientOptions::default()
        },
    )
    .await
    .expect("connect");

    let sess = conn
        .new_session(acp::NewSessionRequest::new(dir.path().to_path_buf()))
        .await
        .expect("new_session");
    let (tid, _) = run_prompt_and_collect(
        &conn,
        &mut events,
        sess.session_id,
        format!(
            "SPAWN_ORPHAN_GROUP {} {}",
            pid_file.display(),
            dir.path().display()
        ),
    )
    .await;
    assert!(tid.starts_with("term_"));

    let raw = std::fs::read_to_string(&pid_file).expect("pid file written");
    let mut pids = raw
        .split_whitespace()
        .map(|s| s.parse::<u32>().expect("u32"));
    let leader_pid = pids.next().expect("leader pid");
    let child_pid = pids.next().expect("child pid");
    assert!(proc_alive(leader_pid));
    assert!(proc_alive(child_pid));

    conn.shutdown().await;

    let mut both_dead = false;
    for _ in 0..80 {
        if !proc_alive(leader_pid) && !proc_alive(child_pid) {
            both_dead = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(
        both_dead,
        "expected leader {leader_pid} and child {child_pid} to be terminated on shutdown"
    );
}

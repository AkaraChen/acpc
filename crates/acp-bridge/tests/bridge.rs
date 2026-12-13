//! End-to-end: app-server client ⇄ bridge ⇄ ACP mock agent.

// Fixture helpers outside #[test] fns expect well-formed JSON too.
#![allow(clippy::expect_used)]

mod common;

use std::time::Duration;

use common::Harness;
use common::HarnessConfig;
use pretty_assertions::assert_eq;
use serde_json::Value;
use serde_json::json;

fn item_type(message: &Value) -> &str {
    message["params"]["item"]["type"].as_str().unwrap_or("")
}

/// Collect `item/completed` notifications until the turn completes.
async fn completed_items(harness: &mut Harness) -> (Vec<Value>, Value) {
    let mut items = Vec::new();
    loop {
        let item = harness
            .next_any(&["item/completed", "turn/completed"])
            .await;
        if item["method"] == "turn/completed" {
            return (items, item);
        }
        items.push(item["params"]["item"].clone());
    }
}

#[tokio::test]
async fn streamed_turn_produces_items_and_completes() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    let turn = harness.send_turn(&thread_id, "hello").await;
    assert_eq!(turn["turn"]["status"], "inProgress");

    let methods = harness.methods_until("turn/completed").await;
    assert!(methods.contains(&"turn/started".to_string()), "{methods:?}");
    assert!(
        methods.contains(&"item/agentMessage/delta".to_string()),
        "{methods:?}"
    );
    let started = methods.iter().position(|m| m == "turn/started");
    let first_delta = methods.iter().position(|m| m == "item/agentMessage/delta");
    assert!(started < first_delta, "{methods:?}");

    let read = harness
        .request(
            "thread/read",
            json!({"threadId": thread_id, "includeTurns": true}),
        )
        .await
        .expect("thread/read");
    let turns = read["thread"]["turns"].as_array().expect("turns");
    assert_eq!(turns.len(), 1);
    let texts: Vec<&str> = turns[0]["items"]
        .as_array()
        .expect("items")
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .filter_map(|item| item["text"].as_str())
        .collect();
    assert!(
        texts.iter().any(|text| text.contains("You said: hello")),
        "{texts:?}"
    );
    assert_eq!(turns[0]["status"], "completed");
}

#[tokio::test]
async fn interrupt_ends_the_turn_as_interrupted() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    let turn = harness.send_turn(&thread_id, "slow").await;
    let turn_id = turn["turn"]["id"].as_str().expect("turn id").to_string();
    harness.next("item/agentMessage/delta").await;
    harness
        .request(
            "turn/interrupt",
            json!({"threadId": thread_id, "turnId": turn_id}),
        )
        .await
        .expect("turn/interrupt");
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "interrupted");
}

#[tokio::test]
async fn tool_calls_become_command_items() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "run a tool").await;
    let (items, _) = completed_items(&mut harness).await;
    let command = items
        .iter()
        .find(|item| item["type"] == "commandExecution")
        .expect("command item");
    assert_eq!(command["status"], "completed");
    assert!(
        command["aggregatedOutput"]
            .as_str()
            .is_some_and(|out| !out.is_empty())
    );
}

#[tokio::test]
async fn read_tool_calls_become_read_actions() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "read the readme").await;
    let (items, _) = completed_items(&mut harness).await;
    let read = items
        .iter()
        .find(|item| item["type"] == "commandExecution")
        .expect("read item");
    assert_eq!(read["commandActions"][0]["type"], "read");
}

#[tokio::test]
async fn edit_permission_accept_and_decline() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;

    harness.send_turn(&thread_id, "edit please").await;
    let request = harness.next("item/fileChange/requestApproval").await;
    // The file change item is announced before its approval request.
    let started = loop {
        let started = harness.next("item/started").await;
        if item_type(&started) == "fileChange" {
            break started;
        }
    };
    assert_eq!(started["params"]["item"]["id"], request["params"]["itemId"]);
    harness
        .respond(request["id"].clone(), json!({"decision": "accept"}))
        .await;
    harness.next("serverRequest/resolved").await;
    let (items, _) = completed_items(&mut harness).await;
    let change = items
        .iter()
        .find(|item| item["type"] == "fileChange")
        .expect("file change");
    assert_eq!(change["status"], "completed");
    assert!(
        change["changes"][0]["diff"]
            .as_str()
            .is_some_and(|diff| diff.contains("+c"))
    );

    harness.send_turn(&thread_id, "edit again").await;
    let request = harness.next("item/fileChange/requestApproval").await;
    harness
        .respond(request["id"].clone(), json!({"decision": "decline"}))
        .await;
    let (items, _) = completed_items(&mut harness).await;
    let change = items
        .iter()
        .find(|item| item["type"] == "fileChange")
        .expect("file change");
    assert_eq!(change["status"], "failed");
}

#[tokio::test]
async fn default_policy_is_not_yolo() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let started = harness
        .request("thread/start", json!({}))
        .await
        .expect("thread/start");
    assert_eq!(started["approvalPolicy"], "on-request");
    assert_eq!(started["sandbox"]["type"], "externalSandbox");
}

#[tokio::test]
async fn yolo_approves_permissions_but_still_asks_elicitations() {
    let mut harness = Harness::start(HarnessConfig {
        yolo: true,
        ..HarnessConfig::default()
    })
    .await;
    let started = harness
        .request("thread/start", json!({}))
        .await
        .expect("thread/start");
    assert_eq!(started["approvalPolicy"], "never");
    assert_eq!(started["sandbox"]["type"], "dangerFullAccess");
    let thread_id = started["thread"]["id"]
        .as_str()
        .expect("thread id")
        .to_string();

    harness.send_turn(&thread_id, "edit please").await;
    let methods = harness.methods_until("turn/completed").await;
    assert!(
        !methods
            .iter()
            .any(|method| method.ends_with("/requestApproval")),
        "{methods:?}"
    );
    let read = harness
        .request(
            "thread/read",
            json!({"threadId": thread_id, "includeTurns": true}),
        )
        .await
        .expect("thread/read");
    let items = read["thread"]["turns"][0]["items"]
        .as_array()
        .expect("items");
    let change = items
        .iter()
        .find(|item| item["type"] == "fileChange")
        .expect("file change");
    assert_eq!(change["status"], "completed");

    harness.send_turn(&thread_id, "ask me").await;
    let request = harness.next("mcpServer/elicitation/request").await;
    assert_eq!(request["params"]["mode"], "form");
}

#[tokio::test]
async fn interrupt_resolves_pending_permission() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    let turn = harness.send_turn(&thread_id, "edit please").await;
    let turn_id = turn["turn"]["id"].as_str().expect("turn id").to_string();
    let request = harness.next("item/fileChange/requestApproval").await;
    harness
        .request(
            "turn/interrupt",
            json!({"threadId": thread_id, "turnId": turn_id}),
        )
        .await
        .expect("interrupt");
    let resolved = harness.next("serverRequest/resolved").await;
    assert_eq!(resolved["params"]["requestId"], request["id"]);
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "interrupted");
}

fn scenario_with_models() -> Value {
    json!({
        "config_options": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": "small",
                "options": [
                    {"value": "small", "name": "Small"},
                    {"value": "large", "name": "Large"}
                ]
            },
            {
                "id": "effort",
                "name": "Effort",
                "category": "thought_level",
                "type": "select",
                "currentValue": "low",
                "options": [
                    {"value": "low", "name": "Low"},
                    {"value": "high", "name": "High"}
                ]
            }
        ]
    })
}

#[tokio::test]
async fn model_list_and_settings_follow_config_options() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_models()),
        ..HarnessConfig::default()
    })
    .await;
    let thread_id = harness.start_thread().await;
    let models = harness
        .request("model/list", json!({}))
        .await
        .expect("model/list");
    let ids: Vec<&str> = models["data"]
        .as_array()
        .expect("data")
        .iter()
        .filter_map(|model| model["id"].as_str())
        .collect();
    assert_eq!(ids, vec!["small", "large"]);
    assert_eq!(models["data"][0]["isDefault"], true);

    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "model": "large", "effort": "high"}),
        )
        .await
        .expect("settings");
    let models = harness
        .request("model/list", json!({}))
        .await
        .expect("model/list");
    assert_eq!(models["data"][1]["isDefault"], true);
    let read = harness
        .request(
            "thread/read",
            json!({"threadId": thread_id, "includeTurns": false}),
        )
        .await
        .expect("read");
    assert_eq!(read["thread"]["model"], "large");
}

#[tokio::test]
async fn default_model_saved_by_the_client_starts_later_sessions() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_models()),
        ..HarnessConfig::default()
    })
    .await;
    let first = harness
        .request("thread/start", json!({}))
        .await
        .expect("start");
    assert_eq!(first["model"], "small");

    // `/model` → "set as default" writes the TUI's config.toml.
    harness
        .request(
            "config/batchWrite",
            json!({"edits": [
                {"keyPath": "model", "value": "large", "mergeStrategy": "replace"},
                {"keyPath": "model_reasoning_effort", "value": "high", "mergeStrategy": "replace"},
                {"keyPath": "tui.theme", "value": "dracula", "mergeStrategy": "replace"},
            ]}),
        )
        .await
        .expect("config/batchWrite");
    let saved =
        std::fs::read_to_string(harness.state_dir.path().join("config.toml")).expect("config.toml");
    assert!(saved.contains("model = \"large\""), "{saved}");
    assert!(
        saved.contains("model_reasoning_effort = \"high\""),
        "{saved}"
    );
    assert!(!saved.contains("dracula"), "{saved}");

    let second = harness
        .request("thread/start", json!({}))
        .await
        .expect("start");
    assert_eq!(second["model"], "large");
    assert_eq!(second["reasoningEffort"], "high");
}

fn scenario_with_history() -> Value {
    json!({
        "sessions": [{
            "session_id": "old-1",
            "cwd": "/",
            "title": "Earlier work",
            "updated_at": "2026-01-01T00:00:00Z",
            "history": [
                {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "first question"}},
                {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "first answer"}},
                {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "second question"}},
                {"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "ls", "kind": "execute", "status": "completed"},
                {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "second answer"}}
            ]
        }]
    })
}

#[tokio::test]
async fn agent_picker_queries_list_no_sessions() {
    // The TUI's agent picker asks for a thread's spawned agents and for
    // archived threads. ACP sessions are neither; listing them there marks
    // the open conversation archived, and the TUI then refuses to send.
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_history()),
        ..HarnessConfig::default()
    })
    .await;
    let listed = |list: &serde_json::Value| list["data"].as_array().expect("data").len();
    let all = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list");
    assert!(listed(&all) > 0);
    let interactive = harness
        .request("thread/list", json!({"sourceKinds": ["cli", "vscode"]}))
        .await
        .expect("thread/list");
    assert_eq!(listed(&interactive), listed(&all));
    for params in [
        json!({"archived": true}),
        json!({"sourceKinds": ["subAgentThreadSpawn"], "archived": false}),
        json!({"ancestorThreadId": "00000000-0000-0000-0000-000000000000"}),
        json!({"parentThreadId": "00000000-0000-0000-0000-000000000000"}),
    ] {
        let list = harness
            .request("thread/list", params.clone())
            .await
            .expect("thread/list");
        assert_eq!(listed(&list), 0, "{params}");
    }
}

#[tokio::test]
async fn list_and_resume_rebuild_history() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_history()),
        ..HarnessConfig::default()
    })
    .await;
    let list = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list");
    let threads = list["data"].as_array().expect("data");
    let old = threads
        .iter()
        .find(|thread| thread["name"] == "Earlier work")
        .expect("listed session");
    let thread_id = old["id"].as_str().expect("id").to_string();
    for (cwd, listed) in [
        (json!("/"), true),
        (json!("/elsewhere"), false),
        (json!(["/elsewhere", "/"]), true),
        (json!(["/elsewhere", "/other"]), false),
    ] {
        let list = harness
            .request("thread/list", json!({"cwd": cwd}))
            .await
            .expect("thread/list");
        let found = list["data"]
            .as_array()
            .expect("data")
            .iter()
            .any(|thread| thread["id"] == thread_id.as_str());
        assert_eq!(found, listed, "cwd filter {cwd}");
    }

    let resumed = harness
        .request("thread/resume", json!({"threadId": thread_id}))
        .await
        .expect("thread/resume");
    let turns = resumed["thread"]["turns"].as_array().expect("turns");
    assert_eq!(turns.len(), 2, "{turns:#?}");
    let kinds = |turn: &Value| -> Vec<String> {
        turn["items"]
            .as_array()
            .expect("items")
            .iter()
            .map(|item| item["type"].as_str().unwrap_or("").to_string())
            .collect()
    };
    assert_eq!(kinds(&turns[0]), vec!["userMessage", "agentMessage"]);
    assert_eq!(
        kinds(&turns[1]),
        vec!["userMessage", "commandExecution", "agentMessage"]
    );

    // The resumed thread accepts new turns.
    harness.send_turn(&thread_id, "hello again").await;
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "completed");
}

#[tokio::test]
async fn elicitation_round_trip() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "ask me").await;
    let request = harness.next("mcpServer/elicitation/request").await;
    assert_eq!(request["params"]["mode"], "form");
    harness
        .respond(
            request["id"].clone(),
            json!({"action": "accept", "content": {"name": "Ada", "agree": true}, "_meta": null}),
        )
        .await;
    let (items, _) = completed_items(&mut harness).await;
    let text: String = items
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .filter_map(|item| item["text"].as_str())
        .collect();
    assert!(text.contains("Ada"), "{text}");
}

/// A form shaped like claude-agent-acp's AskUserQuestion: each question is
/// a select followed by an optional free-text "Other" field.
fn ask_user_question_scenario() -> Value {
    json!({
        "turns": [{
            "match": "ask",
            "steps": [{
                "elicitation": {
                    "mode": "form",
                    "sessionId": "{{session_id}}",
                    "message": "Please answer the following questions.",
                    "requestedSchema": {"type": "object", "properties": {
                        "question_0": {"type": "string", "title": "DB", "description": "Which database?", "oneOf": [
                            {"const": "Postgres", "title": "Postgres"},
                            {"const": "SQLite", "title": "SQLite"}
                        ]},
                        "question_0_custom": {"type": "string", "title": "Other"},
                        "question_1": {"type": "array", "title": "Features", "items": {"anyOf": [
                            {"const": "Auth", "title": "Auth"}
                        ]}},
                        "question_1_custom": {"type": "string", "title": "Other"}
                    }}
                },
                "on": {
                    "accept": [{"text": "answers {{elicitation}}"}],
                    "decline": [{"text": "declined"}],
                    "cancel": [{"text": "cancelled"}]
                }
            }]
        }]
    })
}

async fn agent_text(harness: &mut Harness) -> String {
    let (items, _) = completed_items(harness).await;
    items
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .filter_map(|item| item["text"].as_str())
        .collect()
}

#[tokio::test]
async fn ask_user_question_asks_for_other_text_only_when_other_is_picked() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(ask_user_question_scenario()),
        ..HarnessConfig::default()
    })
    .await;
    let thread_id = harness.start_thread().await;

    // A plain pick: one form, no text box.
    harness.send_turn(&thread_id, "ask").await;
    let request = harness.next("mcpServer/elicitation/request").await;
    let schema = &request["params"]["requestedSchema"];
    let properties = schema["properties"].as_object().expect("properties");
    assert_eq!(
        properties.keys().collect::<Vec<_>>(),
        vec!["question_0", "question_1"]
    );
    assert_eq!(
        properties["question_0"]["oneOf"][2],
        json!({"const": "acpc/other", "title": "Other…"})
    );
    assert_eq!(
        properties["question_1"]["items"]["anyOf"][1],
        json!({"const": "acpc/other", "title": "Other…"})
    );
    harness
        .respond(
            request["id"].clone(),
            json!({"action": "accept", "content": {"question_0": "SQLite", "question_1": ["Auth"]}, "_meta": null}),
        )
        .await;
    let text = agent_text(&mut harness).await;
    assert_eq!(
        text,
        r#"answers {"question_0":"SQLite","question_1":["Auth"]}"#
    );

    // "Other…": a second form asks for the text of those questions only.
    harness.send_turn(&thread_id, "ask").await;
    let request = harness.next("mcpServer/elicitation/request").await;
    harness
        .respond(
            request["id"].clone(),
            json!({"action": "accept", "content": {"question_0": "acpc/other", "question_1": ["Auth"]}, "_meta": null}),
        )
        .await;
    let follow_up = harness.next("mcpServer/elicitation/request").await;
    let properties = follow_up["params"]["requestedSchema"]["properties"]
        .as_object()
        .expect("properties");
    assert_eq!(
        properties.keys().collect::<Vec<_>>(),
        vec!["question_0_custom"]
    );
    assert_eq!(properties["question_0_custom"]["title"], "DB");
    assert_eq!(
        properties["question_0_custom"]["description"],
        "Which database?"
    );
    harness
        .respond(
            follow_up["id"].clone(),
            json!({"action": "accept", "content": {"question_0_custom": "MySQL"}, "_meta": null}),
        )
        .await;
    let text = agent_text(&mut harness).await;
    assert_eq!(
        text,
        r#"answers {"question_0_custom":"MySQL","question_1":["Auth"]}"#
    );

    // A multi-select keeps its picks next to the typed answer.
    harness.send_turn(&thread_id, "ask").await;
    let request = harness.next("mcpServer/elicitation/request").await;
    harness
        .respond(
            request["id"].clone(),
            json!({"action": "accept", "content": {"question_0": "Postgres", "question_1": ["Auth", "acpc/other"]}, "_meta": null}),
        )
        .await;
    let follow_up = harness.next("mcpServer/elicitation/request").await;
    harness
        .respond(
            follow_up["id"].clone(),
            json!({"action": "accept", "content": {"question_1_custom": "SSO"}, "_meta": null}),
        )
        .await;
    let text = agent_text(&mut harness).await;
    assert_eq!(
        text,
        r#"answers {"question_0":"Postgres","question_1":["Auth"],"question_1_custom":"SSO"}"#
    );

    // Cancelling the text form cancels the question.
    harness.send_turn(&thread_id, "ask").await;
    let request = harness.next("mcpServer/elicitation/request").await;
    harness
        .respond(
            request["id"].clone(),
            json!({"action": "accept", "content": {"question_0": "acpc/other"}, "_meta": null}),
        )
        .await;
    let follow_up = harness.next("mcpServer/elicitation/request").await;
    harness
        .respond(
            follow_up["id"].clone(),
            json!({"action": "cancel", "content": null, "_meta": null}),
        )
        .await;
    assert_eq!(agent_text(&mut harness).await, "cancelled");
}

#[tokio::test]
async fn refusal_completes_with_a_warning() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "refuse this").await;
    let warning = harness.next("warning").await;
    assert!(
        warning["params"]["message"]
            .as_str()
            .is_some_and(|m| m.contains("refused"))
    );
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "completed");
}

#[tokio::test]
async fn prompt_error_fails_the_turn() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "error out").await;
    let error = harness.next("error").await;
    assert!(error["params"]["error"]["message"].as_str().is_some());
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "failed");
}

#[tokio::test]
async fn ephemeral_threads_are_rejected() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let error = harness
        .request("thread/start", json!({"ephemeral": true}))
        .await
        .expect_err("ephemeral thread/start must fail");
    assert_eq!(error["code"], -32600);
}

#[tokio::test]
async fn unsupported_requests_are_method_not_found() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let error = harness
        .request("thread/rollback", json!({"threadId": "x", "numTurns": 1}))
        .await
        .expect_err("rollback is unsupported");
    assert_eq!(error["code"], -32601);
}

fn locked_scenario() -> Value {
    json!({
        "require_auth": true,
        "auth_methods": [{"id": "login", "name": "Log in"}]
    })
}

fn two_agents() -> HarnessConfig {
    HarnessConfig {
        agents: vec![
            ("mock".to_string(), "Mock".to_string()),
            ("locked".to_string(), "Locked".to_string()),
        ],
        agent_scenarios: vec![("locked".to_string(), locked_scenario())],
        ..HarnessConfig::default()
    }
}

#[tokio::test]
async fn agent_select_signs_in_then_new_threads_use_the_agent() {
    let mut harness = Harness::start(two_agents()).await;
    let list = harness
        .request("acpc/agent/list", json!({}))
        .await
        .expect("list");
    assert_eq!(list["current"], "mock");
    assert_eq!(list["agents"].as_array().map(Vec::len), Some(2));

    let select = harness
        .send_request("acpc/agent/select", json!({"slug": "locked"}))
        .await;
    let auth = harness.next("acpc/auth/select").await;
    assert_eq!(auth["params"]["agentName"], "Locked");
    assert_eq!(auth["params"]["methods"][0]["id"], "login");
    harness
        .respond(auth["id"].clone(), json!({"methodId": "login"}))
        .await;
    harness.response(select).await.expect("agent/select");
    // Earlier updates (sent after initialize) still name the old agent.
    loop {
        let updated = harness.next("acpc/agents/updated").await;
        if updated["params"]["current"] == "locked" {
            break;
        }
    }

    let started = harness
        .request("thread/start", json!({}))
        .await
        .expect("thread/start");
    assert_eq!(started["thread"]["modelProvider"], "locked");
    let thread_id = started["thread"]["id"].as_str().expect("id").to_string();
    harness.send_turn(&thread_id, "hello").await;
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "completed");
}

#[tokio::test]
async fn cancelled_sign_in_keeps_the_current_agent() {
    let mut harness = Harness::start(two_agents()).await;
    let select = harness
        .send_request("acpc/agent/select", json!({"slug": "locked"}))
        .await;
    let auth = harness.next("acpc/auth/select").await;
    harness
        .respond(auth["id"].clone(), json!({"methodId": null}))
        .await;
    let error = harness
        .response(select)
        .await
        .expect_err("sign-in was cancelled");
    assert!(
        error["message"]
            .as_str()
            .is_some_and(|m| m.contains("cancelled")),
        "{error}"
    );
    let list = harness
        .request("acpc/agent/list", json!({}))
        .await
        .expect("list");
    assert_eq!(list["current"], "mock");
}

#[tokio::test]
async fn session_options_and_commands_reach_the_client() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    let config = harness.next("acpc/sessionConfig/updated").await;
    assert_eq!(config["params"]["threadId"], thread_id.as_str());
    // The first update (right after thread/start) may predate the agent's
    // available_commands_update.
    loop {
        let commands = harness.next("acpc/availableCommands/updated").await;
        assert_eq!(commands["params"]["threadId"], thread_id.as_str());
        if commands["params"]["commands"]
            .as_array()
            .is_some_and(|commands| !commands.is_empty())
        {
            break;
        }
    }
}

/// A second agent whose "sign in" turn asks a request-scoped question
/// (as a sign-in or setup step would) after a pause.
fn with_setup_agent() -> HarnessConfig {
    let scenario = json!({
        "turns": [{
            "match": "sign in",
            "steps": [
                {"sleep_ms": 2500},
                {
                    "elicitation": {
                        "requestId": "setup",
                        "mode": "form",
                        "message": "Token?",
                        "requestedSchema": {"type": "object", "properties": {"token": {"type": "string"}}}
                    },
                    "on": {"accept": [{"text": "token {{elicitation.token}}"}]}
                }
            ]
        }]
    });
    HarnessConfig {
        agents: vec![
            ("mock".to_string(), "Mock".to_string()),
            ("setup".to_string(), "Setup".to_string()),
        ],
        agent_scenarios: vec![("setup".to_string(), scenario)],
        ..HarnessConfig::default()
    }
}

/// Thread times have one-second resolution: wait long enough that a thread
/// touched afterwards is the most recent one, which request-scoped
/// questions are shown on.
async fn next_second() {
    tokio::time::sleep(Duration::from_millis(1100)).await;
}

#[tokio::test]
async fn turn_end_keeps_another_agents_request_scoped_elicitation() {
    let mut harness = Harness::start(with_setup_agent()).await;
    let setup = harness.start_thread_on("setup").await;
    harness.send_turn(&setup, "sign in").await;
    next_second().await;
    // The question arrives while this thread runs a turn, and is shown on it.
    let mine = harness.start_thread().await;
    let turn = harness.send_turn(&mine, "slow").await;
    let turn_id = turn["turn"]["id"].as_str().expect("turn id").to_string();
    let request = harness.next("mcpServer/elicitation/request").await;

    harness
        .request(
            "turn/interrupt",
            json!({"threadId": mine, "turnId": turn_id}),
        )
        .await
        .expect("turn/interrupt");
    loop {
        let message = harness
            .next_any(&["serverRequest/resolved", "turn/completed"])
            .await;
        assert_ne!(
            message["params"]["requestId"], request["id"],
            "withdrawn: {message}"
        );
        if message["method"] == "turn/completed" && message["params"]["threadId"] == mine.as_str() {
            break;
        }
    }

    // The other agent still gets the answer.
    harness
        .respond(
            request["id"].clone(),
            json!({"action": "accept", "content": {"token": "abc"}, "_meta": null}),
        )
        .await;
    let (items, completed) = completed_items(&mut harness).await;
    assert_eq!(completed["params"]["threadId"], setup.as_str());
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    let text: String = items
        .iter()
        .filter(|item| item["type"] == "agentMessage")
        .filter_map(|item| item["text"].as_str())
        .collect();
    assert!(text.contains("token abc"), "{text}");
}

#[tokio::test]
async fn out_of_turn_elicitation_is_withdrawn_when_the_agent_withdraws_it() {
    let mut harness = Harness::start(with_setup_agent()).await;
    let setup = harness.start_thread_on("setup").await;
    let turn = harness.send_turn(&setup, "sign in").await;
    let turn_id = turn["turn"]["id"].as_str().expect("turn id").to_string();
    next_second().await;
    // Idle: the question is shown on a thread without a turn.
    harness.start_thread().await;
    let request = harness.next("mcpServer/elicitation/request").await;

    // Once its turn is cancelled, the agent withdraws the unanswered
    // question with `$/cancel_request`.
    harness
        .request(
            "turn/interrupt",
            json!({"threadId": setup, "turnId": turn_id}),
        )
        .await
        .expect("turn/interrupt");
    let resolved = harness.next("serverRequest/resolved").await;
    assert_eq!(resolved["params"]["requestId"], request["id"]);
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "interrupted");
}

#[tokio::test]
async fn duplicate_resume_while_the_agent_connects_is_refused() {
    let mut scenario = scenario_with_history();
    scenario["require_auth"] = json!(true);
    scenario["auth_methods"] = json!([
        {"type": "terminal", "id": "tlogin", "name": "Terminal login", "args": ["--login"], "env": {}}
    ]);
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario),
        terminal_auth: true,
        ..HarnessConfig::default()
    })
    .await;
    let list = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list");
    let thread_id = list["data"]
        .as_array()
        .expect("data")
        .iter()
        .find(|thread| thread["name"] == "Earlier work")
        .and_then(|thread| thread["id"].as_str())
        .expect("listed session")
        .to_string();

    // Terminal sign-in restarts the agent.
    let select = harness
        .send_request("acpc/agent/select", json!({"slug": "mock"}))
        .await;
    let auth = harness.next("acpc/auth/select").await;
    harness
        .respond(auth["id"].clone(), json!({"methodId": "tlogin"}))
        .await;
    let run = harness.next("acpc/terminal/run").await;
    // What the login command would have recorded.
    std::fs::write(harness.state_dir.path().join("mock/authenticated"), "ok\n")
        .expect("auth marker");
    harness
        .respond(run["id"].clone(), json!({"exitCode": 0}))
        .await;

    // Both wait for the restarted agent.
    let first = harness
        .send_request("thread/resume", json!({"threadId": thread_id}))
        .await;
    let second = harness
        .send_request("thread/resume", json!({"threadId": thread_id}))
        .await;
    let error = harness
        .response(second)
        .await
        .expect_err("duplicate resume");
    assert!(
        error["message"]
            .as_str()
            .is_some_and(|m| m.contains("already being opened")),
        "{error}"
    );
    let resumed = harness.response(first).await.expect("thread/resume");
    assert_eq!(resumed["thread"]["turns"].as_array().map(Vec::len), Some(2));
    harness.response(select).await.expect("agent/select");
}

#[tokio::test]
async fn only_threads_their_agent_can_reopen_are_resumable() {
    let mut harness = Harness::start(HarnessConfig {
        agents: vec![
            ("mock".to_string(), "Mock".to_string()),
            ("nolist".to_string(), "No list".to_string()),
        ],
        agent_scenarios: vec![(
            "nolist".to_string(),
            json!({"capabilities": {"list": false}}),
        )],
        ..HarnessConfig::default()
    })
    .await;
    let listed = harness.start_thread().await;
    let unlisted = harness.start_thread_on("nolist").await;
    let exit_sessions = harness.exit_sessions.lock().expect("exit_sessions").clone();
    assert!(
        exit_sessions
            .get(&listed)
            .is_some_and(|info| info.resumable && info.agent == "mock")
    );
    assert!(
        exit_sessions
            .get(&unlisted)
            .is_some_and(|info| !info.resumable && info.agent == "nolist")
    );
}

#[tokio::test]
async fn hang_up_lets_the_running_turn_finish_then_stops() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "slow").await;
    harness.hang_up().await;
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    harness.wait_closed().await;
}

#[tokio::test]
async fn prompt_that_needs_sign_in_offers_it_then_works() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(json!({
            "require_auth_for_prompts": true,
            "auth_methods": [{"id": "login", "name": "Log in"}]
        })),
        ..HarnessConfig::default()
    })
    .await;
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "hello").await;
    let failed = harness.next("turn/completed").await;
    assert_eq!(failed["params"]["turn"]["status"], "failed");
    let auth = harness.next("acpc/auth/select").await;
    assert_eq!(auth["params"]["methods"][0]["id"], "login");
    harness
        .respond(auth["id"].clone(), json!({"methodId": "login"}))
        .await;
    let notice = harness.next("acpc/notice").await;
    assert_eq!(notice["params"]["threadId"], thread_id.as_str());
    assert_eq!(
        notice["params"]["title"],
        "Signed in. Send your message again."
    );

    harness.send_turn(&thread_id, "hello").await;
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "completed");
}

#[tokio::test]
async fn switching_agents_can_bring_the_conversation() {
    let mut harness = Harness::start(HarnessConfig {
        agents: vec![
            ("mock".to_string(), "Mock".to_string()),
            ("other".to_string(), "Other".to_string()),
        ],
        ..HarnessConfig::default()
    })
    .await;
    let first = harness.start_thread().await;
    harness
        .send_turn(&first, "remember the word pineapple")
        .await;
    harness.next("turn/completed").await;

    // `/agent` → "Bring this conversation": select, then fork onto it.
    harness
        .request("acpc/agent/select", json!({"slug": "other"}))
        .await
        .expect("agent/select");
    let forked = harness
        .request("thread/fork", json!({"threadId": first}))
        .await
        .expect("thread/fork");
    assert_eq!(forked["modelProvider"], "other");
    assert_eq!(forked["thread"]["forkedFromId"], first.as_str());
    assert_eq!(
        forked["thread"]["turns"].as_array().map(Vec::len),
        Some(1),
        "{forked}"
    );
    let second = forked["thread"]["id"].as_str().expect("id").to_string();
    assert_ne!(second, first);

    harness.send_turn(&second, "what was the word?").await;
    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["turn"]["status"], "completed");

    // The fork shows the source's turn, then only what the user typed.
    let read = harness
        .request(
            "thread/read",
            json!({"threadId": second, "includeTurns": true}),
        )
        .await
        .expect("thread/read");
    let turns = read["thread"]["turns"].as_array().expect("turns");
    assert_eq!(turns.len(), 2, "{read}");
    let user = &turns[1]["items"][0];
    assert_eq!(user["content"].as_array().map(Vec::len), Some(1), "{user}");
    assert_eq!(user["content"][0]["text"], "what was the word?");
}

/// What claude-agent-acp 0.106 sends a v1 client for a Write that creates a
/// file (no permission asked), a Write that overwrites one and an Edit (both
/// asked): the call opens with no diff, the diff follows from the input, and
/// once the tool ran a hook sends the final diff, one block per hunk.
fn claude_edit_turn() -> Value {
    let call = |id: &str, name: &str| {
        json!({"update": {"sessionUpdate": "tool_call", "toolCallId": id, "name": name,
            "status": "pending", "title": if name == "Edit" { "Edit" } else { "Preparing file…" },
            "kind": "edit", "content": [], "locations": []}})
    };
    let update = |id: &str, fields: Value| {
        let mut update = json!({"sessionUpdate": "tool_call_update", "toolCallId": id});
        update
            .as_object_mut()
            .expect("object")
            .extend(fields.as_object().expect("fields").clone());
        json!({"update": update})
    };
    let diff = |file: &str, old: Value, new: &str| json!([{"type": "diff", "path": format!("{{{{cwd}}}}/{file}"), "oldText": old, "newText": new}]);
    let at = |file: &str, line: Option<u32>| match line {
        Some(line) => json!([{"path": format!("{{{{cwd}}}}/{file}"), "line": line}]),
        None => json!([{"path": format!("{{{{cwd}}}}/{file}")}]),
    };
    let completed = |id: &str| update(id, json!({"status": "completed"}));
    let permission = |id: &str, title: &str, file: &str, content: Value, on: Vec<Value>| {
        json!({"permission": {
            "tool_call": {"toolCallId": id, "title": title, "kind": "edit", "status": "pending",
                "content": content, "locations": at(file, None)},
            "on": {"allow_once": on}
        }})
    };
    json!({"turns": [{"match": "claude edits", "steps": [
        call("w1", "Write"),
        update("w1", json!({"title": "Write new.txt", "locations": at("new.txt", None)})),
        update("w1", json!({"content": diff("new.txt", Value::Null, "one\ntwo\nthree\n")})),
        update("w1", json!({"_meta": {"claudeCode": {"toolName": "Write"}}})),
        completed("w1"),
        call("w2", "Write"),
        update("w2", json!({"title": "Write old.txt", "locations": at("old.txt", None)})),
        update("w2", json!({"content": diff("old.txt", Value::Null, "a\nb\nX\nd\ne\n")})),
        permission("w2", "Write old.txt", "old.txt", diff("old.txt", Value::Null, "a\nb\nX\nd\ne\n"), vec![
            update("w2", json!({"content": diff("old.txt", json!("a\nb\nc\nd\ne"), "a\nb\nX\nd\ne"),
                "locations": at("old.txt", Some(1))})),
            completed("w2"),
        ]),
        call("e1", "Edit"),
        update("e1", json!({"title": "Edit edit.txt", "locations": at("edit.txt", None)})),
        update("e1", json!({})),
        update("e1", json!({"content": diff("edit.txt", json!("beta"), "BETA")})),
        permission("e1", "Edit edit.txt", "edit.txt", diff("edit.txt", json!("beta"), "BETA"), vec![
            completed("e1"),
            // The hook may land after the result.
            update("e1", json!({"content": diff("edit.txt", json!("beta\ngamma"), "BETA\ngamma"),
                "locations": at("edit.txt", Some(2))})),
        ]),
        {"text": "done"}
    ]}]})
}

/// The `+N -M` the TUI draws for a change.
fn change_counts(change: &Value) -> (usize, usize) {
    let diff = change["diff"].as_str().expect("diff");
    match change["kind"]["type"].as_str() {
        Some("add") => (diff.lines().count(), 0),
        _ => (
            diff.lines().filter(|line| line.starts_with('+')).count(),
            diff.lines().filter(|line| line.starts_with('-')).count(),
        ),
    }
}

#[tokio::test]
async fn claude_edits_start_with_their_final_diff() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(claude_edit_turn()),
        ..HarnessConfig::default()
    })
    .await;
    let cwd = harness.cwd.path().to_path_buf();
    std::fs::write(cwd.join("old.txt"), "a\nb\nc\nd\ne\n").expect("write");
    std::fs::write(cwd.join("edit.txt"), "alpha\nbeta\ngamma\n").expect("write");
    let thread_id = harness.start_thread().await;
    harness.send_turn(&thread_id, "claude edits").await;

    let mut started = Vec::new();
    let mut completed = Vec::new();
    loop {
        let message = harness
            .next_any(&[
                "item/started",
                "item/completed",
                "item/fileChange/requestApproval",
                "turn/completed",
            ])
            .await;
        match message["method"].as_str() {
            Some("turn/completed") => break,
            Some("item/fileChange/requestApproval") => {
                let item = message["params"]["itemId"].clone();
                assert!(
                    started.iter().any(|started: &Value| started["id"] == item),
                    "the change is shown before its approval"
                );
                harness
                    .respond(message["id"].clone(), json!({"decision": "accept"}))
                    .await;
            }
            Some("item/started") if item_type(&message) == "fileChange" => {
                started.push(message["params"]["item"].clone());
            }
            Some("item/completed") if item_type(&message) == "fileChange" => {
                completed.push(message["params"]["item"].clone());
            }
            _ => {}
        }
    }
    assert_eq!(started.len(), 3, "{started:#?}");
    let created = &started[0]["changes"][0];
    assert_eq!(created["kind"]["type"], "add");
    assert_eq!(created["diff"], "one\ntwo\nthree\n");
    // The overwrite is read against the file before it is written.
    let overwrite = &started[1]["changes"][0];
    assert_eq!(overwrite["kind"]["type"], "update");
    assert_eq!(
        overwrite["diff"],
        "@@ -1,5 +1,5 @@\n a\n b\n-c\n+X\n d\n e\n"
    );
    let edit = &started[2]["changes"][0];
    assert_eq!(
        edit["diff"],
        "@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n"
    );

    assert_eq!(completed.len(), 3);
    let counts: Vec<_> = completed
        .iter()
        .map(|item| {
            assert_eq!(item["status"], "completed");
            assert_eq!(item["changes"].as_array().map(Vec::len), Some(1));
            change_counts(&item["changes"][0])
        })
        .collect();
    assert_eq!(counts, vec![(3, 0), (1, 1), (1, 1)]);
    assert_eq!(
        completed[1]["changes"][0]["diff"],
        "@@ -1,5 +1,5 @@\n a\n b\n-c\n+X\n d\n e\n"
    );

    // The late hook diff reaches the stored turn, at its line.
    let read = harness
        .request(
            "thread/read",
            json!({"threadId": thread_id, "includeTurns": true}),
        )
        .await
        .expect("thread/read");
    let items = read["thread"]["turns"][0]["items"]
        .as_array()
        .expect("items");
    let edit = items
        .iter()
        .filter(|item| item["type"] == "fileChange")
        .nth(2)
        .expect("edit item");
    assert_eq!(
        edit["changes"][0]["diff"],
        "@@ -2,2 +2,2 @@\n-beta\n+BETA\n gamma\n"
    );
}

/// What claude-agent-acp replays for those calls on `session/load`: the
/// diffs from the input, never the hook's.
fn claude_edit_history() -> Value {
    let call = |id: &str, title: &str, file: &str, old: Value, new: &str| {
        json!({"sessionUpdate": "tool_call", "toolCallId": id, "status": "pending", "title": title,
            "kind": "edit",
            "content": [{"type": "diff", "path": format!("/w/{file}"), "oldText": old, "newText": new}],
            "locations": [{"path": format!("/w/{file}")}]})
    };
    let completed = |id: &str| json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed"});
    json!({"sessions": [{"session_id": "claude-1", "cwd": "/", "title": "Claude edits",
    "updated_at": "2026-01-01T00:00:00Z",
    "history": [
        {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "edit"}},
        call("w1", "Write new.txt", "new.txt", Value::Null, "one\ntwo\nthree\n"),
        completed("w1"),
        call("e1", "Edit edit.txt", "edit.txt", json!("beta"), "BETA"),
        completed("e1"),
        {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "done"}}
    ]}]})
}

#[tokio::test]
async fn resumed_claude_edits_keep_their_diffs() {
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(claude_edit_history()),
        ..HarnessConfig::default()
    })
    .await;
    let list = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list");
    let thread_id = list["data"]
        .as_array()
        .expect("data")
        .iter()
        .find(|thread| thread["name"] == "Claude edits")
        .and_then(|thread| thread["id"].as_str())
        .expect("listed session")
        .to_string();
    let resumed = harness
        .request("thread/resume", json!({"threadId": thread_id}))
        .await
        .expect("thread/resume");
    let changes: Vec<Value> = resumed["thread"]["turns"][0]["items"]
        .as_array()
        .expect("items")
        .iter()
        .filter(|item| item["type"] == "fileChange")
        .map(|item| {
            assert_eq!(item["status"], "completed");
            item["changes"][0].clone()
        })
        .collect();
    assert_eq!(changes.len(), 2);
    assert_eq!(changes[0]["diff"], "one\ntwo\nthree\n");
    assert_eq!(change_counts(&changes[0]), (3, 0));
    assert_eq!(changes[1]["diff"], "@@ -1 +1 @@\n-beta\n+BETA\n");
    assert_eq!(change_counts(&changes[1]), (1, 1));
}

#[tokio::test]
async fn model_list_before_thread_start_uses_prepared_options_and_image_cap() {
    let mut prepared = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_models()),
        prepare_initial_session: true,
        ..HarnessConfig::default()
    })
    .await;
    let models = prepared
        .request("model/list", json!({}))
        .await
        .expect("model/list");
    let data = models["data"].as_array().expect("data");
    let ids: Vec<&str> = data.iter().filter_map(|m| m["id"].as_str()).collect();
    assert_eq!(ids, vec!["small", "large"]);
    assert_eq!(data[0]["inputModalities"], json!(["text", "image"]));

    let mut no_image = Harness::start(HarnessConfig {
        scenario: Some(json!({
            "capabilities": { "image": false },
            "config_options": []
        })),
        prepare_initial_session: true,
        ..HarnessConfig::default()
    })
    .await;
    let fallback = no_image
        .request("model/list", json!({}))
        .await
        .expect("model/list without image cap");
    assert_eq!(fallback["data"][0]["id"], "agent-default");
    assert_eq!(fallback["data"][0]["inputModalities"], json!(["text"]));
}

#[tokio::test]
async fn shell_command_warns_and_completes_noop_turn_when_idle() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;
    let response = harness
        .request(
            "thread/shellCommand",
            json!({ "threadId": thread_id, "command": "ls" }),
        )
        .await
        .expect("thread/shellCommand");
    assert_eq!(response, json!({}));

    let warning = harness.next("warning").await;
    assert_eq!(warning["params"]["threadId"], thread_id);
    assert_eq!(
        warning["params"]["message"],
        "acpc does not run shell commands; ask the agent instead."
    );

    let started = harness.next("turn/started").await;
    assert_eq!(started["params"]["threadId"], thread_id);
    assert_eq!(started["params"]["turn"]["status"], "inProgress");

    let completed = harness.next("turn/completed").await;
    assert_eq!(completed["params"]["threadId"], thread_id);
    assert_eq!(completed["params"]["turn"]["status"], "completed");
    assert_eq!(
        completed["params"]["turn"]["items"]
            .as_array()
            .map(Vec::len),
        Some(0)
    );
}

#[tokio::test]
async fn thread_set_name_calls_acp_and_echoes_normalized_title() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;

    let response = harness
        .request(
            "thread/name/set",
            json!({
                "threadId": thread_id,
                "name": "  Normalized   Session\nTitle  "
            }),
        )
        .await
        .expect("thread/name/set");
    assert_eq!(response, json!({}));

    let updated = harness.next("thread/name/updated").await;
    assert_eq!(updated["params"]["threadId"], thread_id);
    assert_eq!(updated["params"]["threadName"], "Normalized Session Title");

    let exit_info = harness
        .exit_sessions
        .lock()
        .expect("exit_sessions")
        .get(&thread_id)
        .cloned()
        .expect("exit info present");
    assert_eq!(exit_info.agent, "mock");
    assert!(exit_info.resumable);
    assert_eq!(exit_info.title.as_deref(), Some("Normalized Session Title"));

    let listed = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list");
    let found = listed["data"]
        .as_array()
        .expect("data")
        .iter()
        .find(|t| t["id"] == thread_id)
        .expect("thread in list");
    assert_eq!(found["name"], "Normalized Session Title");
}

#[tokio::test]
async fn thread_set_name_works_on_unloaded_historical_sessions() {
    // 1) Rename an unloaded historical session discovered via thread/list.
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_history()),
        ..HarnessConfig::default()
    })
    .await;
    let list = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list");
    let hist_id = list["data"]
        .as_array()
        .expect("data")
        .iter()
        .find(|t| t["name"] == "Earlier work")
        .and_then(|t| t["id"].as_str())
        .expect("old-1 thread")
        .to_string();

    let res = harness
        .request(
            "thread/name/set",
            json!({ "threadId": hist_id, "name": "  Renamed   After   List  " }),
        )
        .await
        .expect("rename unloaded after list");
    assert_eq!(res, json!({}));

    let updated = harness.next("thread/name/updated").await;
    assert_eq!(updated["params"]["threadId"], hist_id);
    assert_eq!(updated["params"]["threadName"], "Renamed After List");

    let read = harness
        .request("thread/read", json!({ "threadId": hist_id }))
        .await
        .expect("thread/read");
    assert_eq!(read["thread"]["status"]["type"], "notLoaded");
    assert_eq!(read["thread"]["name"], "Renamed After List");

    let list_after = harness
        .request("thread/list", json!({}))
        .await
        .expect("thread/list after");
    assert_eq!(list_after["data"][0]["name"], "Renamed After List");

    // 2) On a fresh Harness BEFORE calling thread/list, direct thread/name/set locates via history::locate.
    let mut fresh = Harness::start(HarnessConfig {
        scenario: Some(scenario_with_history()),
        ..HarnessConfig::default()
    })
    .await;
    let direct_res = fresh
        .request(
            "thread/name/set",
            json!({ "threadId": hist_id, "name": "  Direct   Historical   Rename  " }),
        )
        .await
        .expect("rename unloaded before list");
    assert_eq!(direct_res, json!({}));
    let direct_updated = fresh.next("thread/name/updated").await;
    assert_eq!(direct_updated["params"]["threadId"], hist_id);
    assert_eq!(
        direct_updated["params"]["threadName"],
        "Direct Historical Rename"
    );
    let fresh_list = fresh
        .request("thread/list", json!({}))
        .await
        .expect("fresh thread/list");
    assert_eq!(fresh_list["data"][0]["name"], "Direct Historical Rename");
}

#[tokio::test]
async fn thread_set_name_is_gated_on_session_title_capability() {
    let mut harness = Harness::start(HarnessConfig {
        agents: vec![("notitle".to_string(), "No Title Agent".to_string())],
        scenario: Some(json!({
            "agent_info": { "name": "notitle", "title": "No Title Agent" },
            "capabilities": { "title": false }
        })),
        ..HarnessConfig::default()
    })
    .await;
    let thread_id = harness.start_thread_on("notitle").await;

    let err = harness
        .request(
            "thread/name/set",
            json!({ "threadId": thread_id, "name": "Should Fail" }),
        )
        .await
        .expect_err("capability gated");
    assert_eq!(err["code"], -32601);
    assert_eq!(
        err["message"],
        "No Title Agent does not support renaming sessions"
    );

    let exit_info = harness
        .exit_sessions
        .lock()
        .expect("exit_sessions")
        .get(&thread_id)
        .cloned()
        .expect("exit info");
    assert_eq!(exit_info.title, None);
}

#[tokio::test]
async fn thread_set_name_forwards_agent_validation_and_not_found_errors() {
    let mut harness = Harness::start(HarnessConfig::default()).await;
    let thread_id = harness.start_thread().await;

    harness
        .request(
            "thread/name/set",
            json!({ "threadId": thread_id, "name": "Keep Me" }),
        )
        .await
        .expect("initial valid rename");
    let updated = harness.next("thread/name/updated").await;
    assert_eq!(updated["params"]["threadName"], "Keep Me");

    // Blank title triggers ACP -32602 from mock-agent without overwriting "Keep Me".
    let invalid_err = harness
        .request(
            "thread/name/set",
            json!({ "threadId": thread_id, "name": "   \t  " }),
        )
        .await
        .expect_err("blank name error");
    assert_eq!(invalid_err["code"], -32602);

    let read = harness
        .request("thread/read", json!({ "threadId": thread_id }))
        .await
        .expect("thread/read");
    assert_eq!(read["thread"]["name"], "Keep Me");
    let exit_info = harness
        .exit_sessions
        .lock()
        .expect("exit_sessions")
        .get(&thread_id)
        .cloned()
        .expect("exit info");
    assert_eq!(exit_info.title.as_deref(), Some("Keep Me"));

    // Unknown session triggers -32002 (ResourceNotFound).
    let missing_err = harness
        .request(
            "thread/name/set",
            json!({
                "threadId": "00000000-0000-0000-0000-000000000000",
                "name": "Missing"
            }),
        )
        .await
        .expect_err("unknown thread error");
    assert_eq!(missing_err["code"], -32002);
}

#[tokio::test]
async fn direct_resume_backfills_title_from_session_list_when_replay_omits_info_update() {
    let scenario = json!({
        "sessions": [
            {
                "session_id": "old-1",
                "cwd": "/parent",
                "title": "Earlier work",
                "updated_at": "2026-01-01T00:00:00Z",
                "history": [
                    {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "parent question"}},
                    {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "parent answer"}}
                ]
            },
            {
                "session_id": "child-1",
                "cwd": "/child",
                "title": "Child session",
                "updated_at": "2026-01-02T00:00:00Z",
                "history": [
                    {"sessionUpdate": "user_message_chunk", "content": {"type": "resource", "resource": {"uri": "acpc://handoff/mock/old-1", "text": "prior context"}}},
                    {"sessionUpdate": "user_message_chunk", "content": {"type": "text", "text": "child question"}},
                    {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "child answer"}}
                ]
            }
        ]
    });

    // Discover deterministic thread IDs using an initial harness, then drop it.
    let mut discovery = Harness::start(HarnessConfig {
        scenario: Some(scenario.clone()),
        ..HarnessConfig::default()
    })
    .await;
    let listed = discovery
        .request("thread/list", json!({}))
        .await
        .expect("discovery thread/list");
    let old_id = listed["data"]
        .as_array()
        .expect("data")
        .iter()
        .find(|t| t["name"] == "Earlier work")
        .and_then(|t| t["id"].as_str())
        .expect("old-1 id")
        .to_string();
    drop(discovery);

    // Part A: Fresh harness calls thread/resume directly without thread/list.
    let mut direct = Harness::start(HarnessConfig {
        scenario: Some(scenario.clone()),
        ..HarnessConfig::default()
    })
    .await;
    let resumed = direct
        .request("thread/resume", json!({ "threadId": old_id }))
        .await
        .expect("direct thread/resume");
    assert_eq!(resumed["thread"]["name"], "Earlier work");
    let direct_exit = direct
        .exit_sessions
        .lock()
        .expect("exit_sessions")
        .get(&old_id)
        .cloned()
        .expect("exit info");
    assert_eq!(direct_exit.title.as_deref(), Some("Earlier work"));
    drop(direct);

    // Part B: Resuming child-1 creates a title-less stub parent thread for old-1 in memory
    // (before any all-cwd thread/list), so resuming old-1 afterwards must backfill its title
    // from session/list even with mismatched cwd hint and emit thread/name/updated.
    let mut with_stub = Harness::start(HarnessConfig {
        scenario: Some(scenario),
        ..HarnessConfig::default()
    })
    .await;
    let child_list = with_stub
        .request("thread/list", json!({ "cwd": "/child" }))
        .await
        .expect("filtered thread/list");
    assert_eq!(child_list["data"].as_array().map(Vec::len), Some(1));
    let child_id = child_list["data"][0]["id"]
        .as_str()
        .expect("child id")
        .to_string();
    let child_resumed = with_stub
        .request("thread/resume", json!({ "threadId": child_id }))
        .await
        .expect("resume child");
    assert_eq!(child_resumed["thread"]["forkedFromId"], old_id);

    let parent_resumed = with_stub
        .request("thread/resume", json!({ "threadId": old_id }))
        .await
        .expect("resume stubbed parent");
    assert_eq!(parent_resumed["thread"]["name"], "Earlier work");
    let updated = with_stub.next("thread/name/updated").await;
    assert_eq!(updated["params"]["threadId"], old_id);
    assert_eq!(updated["params"]["threadName"], "Earlier work");
    let stub_exit = with_stub
        .exit_sessions
        .lock()
        .expect("exit_sessions")
        .get(&old_id)
        .cloned()
        .expect("exit info");
    assert_eq!(stub_exit.title.as_deref(), Some("Earlier work"));
}

#[tokio::test]
async fn rename_slash_command_filtered_only_when_agent_supports_set_title() {
    let commands = json!([
        {"name": "rename", "description": "Rename via agent prompt"},
        {"name": "review", "description": "Review changes"}
    ]);
    let mut harness = Harness::start(HarnessConfig {
        agents: vec![
            ("with_title".to_string(), "With Title".to_string()),
            ("no_title".to_string(), "No Title".to_string()),
        ],
        agent_scenarios: vec![
            (
                "with_title".to_string(),
                json!({
                    "capabilities": { "title": true },
                    "commands": commands
                }),
            ),
            (
                "no_title".to_string(),
                json!({
                    "capabilities": { "title": false },
                    "commands": commands
                }),
            ),
        ],
        ..HarnessConfig::default()
    })
    .await;

    let with_title_tid = harness.start_thread_on("with_title").await;
    let filtered_names = loop {
        let note = harness.next("acpc/availableCommands/updated").await;
        if note["params"]["threadId"] == with_title_tid {
            let cmds = note["params"]["commands"].as_array().expect("commands");
            if !cmds.is_empty() {
                break cmds
                    .iter()
                    .filter_map(|c| c["name"].as_str().map(str::to_string))
                    .collect::<Vec<_>>();
            }
        }
    };
    assert_eq!(filtered_names, vec!["review"]);

    let no_title_tid = harness.start_thread_on("no_title").await;
    let unfiltered_names = loop {
        let note = harness.next("acpc/availableCommands/updated").await;
        if note["params"]["threadId"] == no_title_tid {
            let cmds = note["params"]["commands"].as_array().expect("commands");
            if !cmds.is_empty() {
                break cmds
                    .iter()
                    .filter_map(|c| c["name"].as_str().map(str::to_string))
                    .collect::<Vec<_>>();
            }
        }
    };
    assert_eq!(unfiltered_names, vec!["rename", "review"]);
}

#[tokio::test]
async fn boolean_speed_maps_to_fast_service_tier_persists_and_dedupes_options() {
    let scenario = json!({
        "config_options": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": "opus",
                "options": [
                    {"value": "opus", "name": "Opus"},
                    {"value": "claude-sonnet-4-6-fast", "name": "Sonnet 4.6 (claude-sonnet-4-6-fast)"}
                ]
            },
            {
                "id": "fast",
                "name": "Fast mode",
                "description": "Faster responses on supported models",
                "category": "speed",
                "type": "boolean",
                "currentValue": false
            },
            {
                "id": "auto_approve",
                "name": "Auto-approve",
                "type": "boolean",
                "currentValue": false
            }
        ],
        "commands": [
            {"name": "fast", "description": "Agent /fast command"},
            {"name": "cost", "description": "Show cost"}
        ]
    });
    let mut harness = Harness::start(HarnessConfig {
        agents: vec![
            ("mock".to_string(), "Mock".to_string()),
            ("plain".to_string(), "Plain".to_string()),
        ],
        agent_scenarios: vec![
            ("mock".to_string(), scenario),
            ("plain".to_string(), scenario_with_models()),
        ],
        ..HarnessConfig::default()
    })
    .await;

    let started = harness
        .request("thread/start", json!({}))
        .await
        .expect("thread/start");
    let thread_id = started["thread"]["id"]
        .as_str()
        .expect("thread id")
        .to_string();
    assert_eq!(started["serviceTier"], Value::Null);

    // /options hides `fast` (mapped to native serviceTiers), while keeping `auto_approve`.
    let config_note = harness.next("acpc/sessionConfig/updated").await;
    let option_ids: Vec<&str> = config_note["params"]["options"]
        .as_array()
        .expect("options")
        .iter()
        .filter_map(|opt| opt["id"].as_str())
        .collect();
    assert_eq!(option_ids, vec!["auto_approve"]);

    // Same-named `/fast` agent command is filtered so TUI native `/fast` is not shadowed.
    loop {
        let cmds = harness.next("acpc/availableCommands/updated").await;
        let names: Vec<&str> = cmds["params"]["commands"]
            .as_array()
            .expect("commands")
            .iter()
            .filter_map(|cmd| cmd["name"].as_str())
            .collect();
        if !names.is_empty() {
            assert_eq!(names, vec!["cost"]);
            break;
        }
    }

    // model/list includes Fast tier AND preserves fast-named models unchanged.
    let models = harness
        .request("model/list", json!({}))
        .await
        .expect("model/list");
    let data = models["data"].as_array().expect("models");
    assert_eq!(data.len(), 2);
    assert_eq!(data[1]["id"], "claude-sonnet-4-6-fast");
    assert_eq!(
        data[0]["serviceTiers"],
        json!([{
            "id": "fast",
            "name": "Fast",
            "description": "Faster responses on supported models"
        }])
    );

    // Toggle on via thread/settings/update.
    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "serviceTier": "fast"}),
        )
        .await
        .expect("enable fast");
    let updated = harness.next("thread/settings/updated").await;
    assert_eq!(updated["params"]["threadSettings"]["serviceTier"], "fast");

    // Toggle off via turn/start ("default").
    let turn = harness
        .request(
            "turn/start",
            json!({
                "threadId": thread_id,
                "input": [{"type": "text", "text": "hello"}],
                "serviceTier": "default"
            }),
        )
        .await
        .expect("turn/start default");
    assert_eq!(turn["turn"]["status"], "inProgress");
    let cleared = harness.next("thread/settings/updated").await;
    assert_eq!(
        cleared["params"]["threadSettings"]["serviceTier"],
        Value::Null
    );
    harness.next("turn/completed").await;

    // Persist service_tier = "fast" via config/batchWrite: applied to new supported thread,
    // gracefully ignored on agent without `speed`.
    harness
        .request(
            "config/batchWrite",
            json!({"edits": [{"keyPath": "service_tier", "value": "fast", "mergeStrategy": "replace"}]}),
        )
        .await
        .expect("config/batchWrite");

    let second = harness
        .request("thread/start", json!({}))
        .await
        .expect("second thread/start");
    assert_eq!(second["serviceTier"], "fast");

    let plain_started = harness
        .request("thread/start", json!({"config": {"acpc.agent": "plain"}}))
        .await
        .expect("plain thread/start");
    assert_eq!(plain_started["serviceTier"], Value::Null);
}

#[tokio::test]
async fn three_tier_select_speed_switches_between_fast_ultrafast_and_default() {
    let scenario = json!({
        "config_options": [
            {
                "id": "model",
                "name": "Model",
                "category": "model",
                "type": "select",
                "currentValue": "opus",
                "options": [{"value": "opus", "name": "Opus"}]
            },
            {
                "id": "speed",
                "name": "Speed",
                "category": "speed",
                "type": "select",
                "currentValue": "standard",
                "options": [
                    {"value": "standard", "name": "Standard"},
                    {"value": "fast", "name": "Fast", "description": "2x faster"},
                    {"value": "ultrafast", "name": "Ultrafast", "description": "Max throughput"}
                ]
            }
        ]
    });
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario),
        ..HarnessConfig::default()
    })
    .await;

    let started = harness
        .request("thread/start", json!({}))
        .await
        .expect("thread/start");
    let thread_id = started["thread"]["id"]
        .as_str()
        .expect("thread id")
        .to_string();
    assert_eq!(started["serviceTier"], Value::Null);

    let models = harness
        .request("model/list", json!({}))
        .await
        .expect("model/list");
    assert_eq!(
        models["data"][0]["serviceTiers"],
        json!([
            {"id": "fast", "name": "Fast", "description": "2x faster"},
            {"id": "ultrafast", "name": "Ultrafast", "description": "Max throughput"}
        ])
    );

    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "serviceTier": "ultrafast"}),
        )
        .await
        .expect("ultrafast");
    let note1 = harness.next("thread/settings/updated").await;
    assert_eq!(
        note1["params"]["threadSettings"]["serviceTier"],
        "ultrafast"
    );

    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "serviceTier": "fast"}),
        )
        .await
        .expect("fast");
    let note2 = harness.next("thread/settings/updated").await;
    assert_eq!(note2["params"]["threadSettings"]["serviceTier"], "fast");

    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "serviceTier": null}),
        )
        .await
        .expect("null clears to standard");
    let note3 = harness.next("thread/settings/updated").await;
    assert_eq!(
        note3["params"]["threadSettings"]["serviceTier"],
        Value::Null
    );
}

#[tokio::test]
async fn model_switch_updates_speed_tiers_and_unshadows_fast_command() {
    let model_opt = |current: &str| {
        json!({
            "id": "model",
            "name": "Model",
            "category": "model",
            "type": "select",
            "currentValue": current,
            "options": [
                {"value": "opus", "name": "Opus"},
                {"value": "haiku", "name": "Haiku"}
            ]
        })
    };
    let speed_opt = json!({
        "id": "fast",
        "name": "Fast mode",
        "description": "Faster responses on supported models",
        "category": "speed",
        "type": "boolean",
        "currentValue": false
    });
    let scenario = json!({
        "config_options": [model_opt("opus"), speed_opt],
        "model_config_options": {
            "haiku": [model_opt("haiku")],
            "opus": [model_opt("opus"), speed_opt]
        },
        "commands": [
            {"name": "fast", "description": "Agent custom /fast"},
            {"name": "help", "description": "Help"}
        ]
    });
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario),
        ..HarnessConfig::default()
    })
    .await;

    let thread_id = harness.start_thread().await;
    // Wait until initial commands arrive (with `fast` filtered out while on Opus).
    loop {
        let cmds = harness.next("acpc/availableCommands/updated").await;
        let names: Vec<&str> = cmds["params"]["commands"]
            .as_array()
            .expect("commands")
            .iter()
            .filter_map(|cmd| cmd["name"].as_str())
            .collect();
        if !names.is_empty() {
            assert_eq!(names, vec!["help"]);
            break;
        }
    }

    // Switching to `haiku` removes `category: "speed"`, triggers catalog refresh,
    // and restores the agent's own `/fast` command.
    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "model": "haiku"}),
        )
        .await
        .expect("switch to haiku");
    let cmds_after_haiku = harness.next("acpc/availableCommands/updated").await;
    let names_after_haiku: Vec<&str> = cmds_after_haiku["params"]["commands"]
        .as_array()
        .expect("commands")
        .iter()
        .filter_map(|cmd| cmd["name"].as_str())
        .collect();
    assert_eq!(names_after_haiku, vec!["fast", "help"]);

    let models_haiku = harness
        .request("model/list", json!({}))
        .await
        .expect("model/list haiku");
    assert_eq!(models_haiku["data"][0]["serviceTiers"], json!([]));

    // Switching back to `opus` restores `serviceTiers` and filters `/fast` again.
    harness
        .request(
            "thread/settings/update",
            json!({"threadId": thread_id, "model": "opus"}),
        )
        .await
        .expect("switch to opus");
    let cmds_after_opus = harness.next("acpc/availableCommands/updated").await;
    let names_after_opus: Vec<&str> = cmds_after_opus["params"]["commands"]
        .as_array()
        .expect("commands")
        .iter()
        .filter_map(|cmd| cmd["name"].as_str())
        .collect();
    assert_eq!(names_after_opus, vec!["help"]);

    let models_opus = harness
        .request("model/list", json!({}))
        .await
        .expect("model/list opus");
    assert_eq!(models_opus["data"][0]["serviceTiers"][0]["name"], "Fast");
}

#[tokio::test]
async fn per_agent_fs_and_terminal_capabilities_take_effect_across_agent_switch() {
    let scenario = json!({
        "turns": [{
            "match": "caps",
            "steps": [{"text": "{{client_caps}}"}]
        }]
    });
    let mut harness = Harness::start(HarnessConfig {
        scenario: Some(scenario),
        agents: vec![
            ("alpha".to_string(), "Alpha".to_string()),
            ("beta".to_string(), "Beta".to_string()),
        ],
        agent_capabilities: vec![
            (
                "alpha".to_string(),
                Some(acp_client::FsOptions::none()),
                Some(false),
            ),
            (
                "beta".to_string(),
                Some(acp_client::FsOptions {
                    read_text_file: true,
                    write_text_file: false,
                }),
                Some(true),
            ),
        ],
        ..HarnessConfig::default()
    })
    .await;

    let reply_text = |completed: &Value| -> Value {
        let raw: String = completed["params"]["turn"]["items"]
            .as_array()
            .expect("items")
            .iter()
            .filter(|item| item["type"] == "agentMessage")
            .filter_map(|item| item["text"].as_str())
            .collect();
        serde_json::from_str(&raw).expect("caps json")
    };

    let t_alpha = harness.start_thread_on("alpha").await;
    harness.send_turn(&t_alpha, "caps").await;
    let alpha_completed = harness.next("turn/completed").await;
    let alpha_caps = reply_text(&alpha_completed);
    assert_eq!(
        alpha_caps["fs"],
        json!({"readTextFile": false, "writeTextFile": false})
    );
    assert_eq!(alpha_caps["terminal"], json!(false));
    assert!(alpha_caps.get("_meta").is_none());

    harness
        .request("acpc/agent/select", json!({"slug": "beta"}))
        .await
        .expect("select beta");
    let t_beta = harness.start_thread_on("beta").await;
    harness.send_turn(&t_beta, "caps").await;
    let beta_completed = harness.next("turn/completed").await;
    let beta_caps = reply_text(&beta_completed);
    assert_eq!(
        beta_caps["fs"],
        json!({"readTextFile": true, "writeTextFile": false})
    );
    assert_eq!(beta_caps["terminal"], json!(true));
    assert_eq!(
        beta_caps["_meta"],
        json!({"terminal_output": true, "terminal_output_delta": true})
    );
}

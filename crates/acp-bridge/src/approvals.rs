//! Agent-initiated requests shown to the user: permissions and elicitations.

use std::sync::Arc;
use std::sync::Weak;

use acp_client::AgentConnection;
use acp_client::PendingRequestId;
use acp_client::schema as acp;
use codex_app_server_protocol::AcpcPermissionOption;
use codex_app_server_protocol::CommandExecutionApprovalDecision;
use codex_app_server_protocol::CommandExecutionApprovalKind;
use codex_app_server_protocol::CommandExecutionRequestApprovalParams;
use codex_app_server_protocol::CommandExecutionRequestApprovalResponse;
use codex_app_server_protocol::FileChangeApprovalDecision;
use codex_app_server_protocol::FileChangeRequestApprovalParams;
use codex_app_server_protocol::FileChangeRequestApprovalResponse;
use codex_app_server_protocol::McpElicitationSchema;
use codex_app_server_protocol::McpServerElicitationAction;
use codex_app_server_protocol::McpServerElicitationRequest;
use codex_app_server_protocol::McpServerElicitationRequestParams;
use codex_app_server_protocol::McpServerElicitationRequestResponse;
use codex_app_server_protocol::RequestId;
use codex_app_server_protocol::ServerRequest;
use codex_app_server_protocol::ThreadItemPayload;

use crate::records;
use crate::server::Bridge;
use crate::threads::emit_all;
use crate::tool_calls::ItemKind;

/// Identifies an agent request: request ids restart at 1 on every
/// connection, so the issuing connection is part of the key.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct AgentRequestKey {
    agent: String,
    /// The issuing connection's address; [`AgentRequest::connection`] keeps
    /// it from being reused while the entry exists.
    connection: usize,
    id: PendingRequestId,
}

impl AgentRequestKey {
    fn new(agent: &str, connection: &Arc<AgentConnection>, id: PendingRequestId) -> Self {
        Self {
            agent: agent.to_string(),
            connection: Arc::as_ptr(connection) as usize,
            id,
        }
    }
}

/// An agent request shown to the client and not answered yet.
pub(crate) struct AgentRequest {
    request_id: RequestId,
    thread_id: String,
    kind: PendingKind,
    /// The turn that abandons it when it ends: only session-scoped requests
    /// the thread's own agent sends during the thread's turn have one.
    turn_id: Option<String>,
    connection: Weak<AgentConnection>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PendingKind {
    Permission,
    Elicitation,
}

/// Answer an agent request nobody will answer anymore, as the spec asks
/// for abandoned requests (outcome `cancelled` / action `cancel`).
fn abandon_agent_request(connection: &AgentConnection, id: PendingRequestId, kind: PendingKind) {
    match kind {
        PendingKind::Permission => {
            connection.respond_permission(id, acp::RequestPermissionOutcome::Cancelled);
        }
        PendingKind::Elicitation => {
            connection.respond_elicitation(
                id,
                acp::CreateElicitationResponse::new(acp::ElicitationAction::Cancel),
            );
        }
    }
}

/// Answer the matching requests `cancelled` on the connection that sent
/// them, then withdraw them from the client.
fn abandon_where(bridge: &mut Bridge, matches: impl Fn(&AgentRequestKey, &AgentRequest) -> bool) {
    let abandoned: Vec<_> = bridge
        .agent_requests
        .extract_if(|key, request| matches(key, request))
        .collect();
    for (key, request) in abandoned {
        if let Some(connection) = request.connection.upgrade() {
            abandon_agent_request(&connection, key.id, request.kind);
        }
        bridge.resolve_server_request(&request.request_id);
    }
}

/// A turn ended: abandon the requests it owns.
pub(crate) fn abandon_turn_requests(bridge: &mut Bridge, thread_id: &str, turn_id: &str) {
    abandon_where(bridge, |_, request| {
        request.thread_id == thread_id && request.turn_id.as_deref() == Some(turn_id)
    });
}

/// The agent's connection is gone (exit or restart): abandon everything it
/// asked.
pub(crate) fn abandon_agent_requests(bridge: &mut Bridge, agent: &str) {
    abandon_where(bridge, |key, _| key.agent == agent);
}

/// What the user picked, independent of how it was presented.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Choice {
    AllowOnce,
    AllowAlways,
    RejectOnce,
    /// One of the agent's options, picked by id.
    Option(acp::PermissionOptionId),
    /// Stop the turn.
    Cancel,
}

/// The ACP option for a choice, falling back to the closest available kind
/// (allow_once ↔ allow_always, reject_once ↔ reject_always).
pub(crate) fn option_for(
    options: &[acp::PermissionOption],
    choice: &Choice,
) -> Option<acp::PermissionOptionId> {
    let order: &[acp::PermissionOptionKind] = match choice {
        Choice::AllowOnce => &[
            acp::PermissionOptionKind::AllowOnce,
            acp::PermissionOptionKind::AllowAlways,
        ],
        Choice::AllowAlways => &[
            acp::PermissionOptionKind::AllowAlways,
            acp::PermissionOptionKind::AllowOnce,
        ],
        Choice::RejectOnce => &[
            acp::PermissionOptionKind::RejectOnce,
            acp::PermissionOptionKind::RejectAlways,
        ],
        Choice::Option(option_id) => {
            return options
                .iter()
                .any(|option| &option.option_id == option_id)
                .then(|| option_id.clone());
        }
        Choice::Cancel => &[],
    };
    order.iter().find_map(|kind| {
        options
            .iter()
            .find(|option| option.kind == *kind)
            .map(|option| option.option_id.clone())
    })
}

fn kind_name(kind: acp::PermissionOptionKind) -> &'static str {
    match kind {
        acp::PermissionOptionKind::AllowOnce => "allow_once",
        acp::PermissionOptionKind::AllowAlways => "allow_always",
        acp::PermissionOptionKind::RejectOnce => "reject_once",
        acp::PermissionOptionKind::RejectAlways => "reject_always",
        _ => "other",
    }
}

/// The agent's own options, shown with their own labels (patches/0004),
/// plus Codex's "stop and tell the agent" choice.
fn command_decisions(options: &[acp::PermissionOption]) -> Vec<CommandExecutionApprovalDecision> {
    options
        .iter()
        .map(|option| CommandExecutionApprovalDecision::AcpcOption {
            option: AcpcPermissionOption {
                option_id: option.option_id.to_string(),
                name: option.name.clone(),
                kind: kind_name(option.kind).to_string(),
            },
        })
        .chain(std::iter::once(CommandExecutionApprovalDecision::Cancel))
        .collect()
}

/// Whether Codex's fixed file-change choices (yes / yes, don't ask again /
/// no) say exactly what the agent offers: one option of each kind.
fn fits_file_change_overlay(options: &[acp::PermissionOption]) -> bool {
    let count = |kind: acp::PermissionOptionKind| {
        options.iter().filter(|option| option.kind == kind).count()
    };
    let rejects = count(acp::PermissionOptionKind::RejectOnce)
        + count(acp::PermissionOptionKind::RejectAlways);
    count(acp::PermissionOptionKind::AllowOnce) == 1
        && count(acp::PermissionOptionKind::AllowAlways) == 1
        && rejects == 1
        && options.len() == 3
}

pub(crate) fn on_permission(
    bridge: &mut Bridge,
    agent: &str,
    id: PendingRequestId,
    request: acp::RequestPermissionRequest,
) {
    // Events only arrive from the agent's live connection.
    let Some(connection) = bridge.agents.connection(agent) else {
        return;
    };
    let cancel = |connection: &AgentConnection| {
        connection.respond_permission(id, acp::RequestPermissionOutcome::Cancelled);
    };
    let Some(thread) = bridge.threads.by_session_mut(agent, &request.session_id) else {
        cancel(&connection);
        return;
    };
    let thread_id = thread.id.clone();
    let cwd = thread.cwd.clone();
    let Some(active) = thread.active.as_mut() else {
        // Permissions only make sense inside a prompt turn.
        cancel(&connection);
        return;
    };
    if active.cancel_requested {
        // prompt-turn.mdx: once cancelled, every permission is `cancelled`.
        cancel(&connection);
        return;
    }
    let mut emit = Vec::new();
    let (item_id, kind) = active.builder.tool_item(&request.tool_call, &mut emit);
    let turn_id = active.builder.id.clone();
    let started_at_ms = records::now_ms();
    let title = active
        .builder
        .tool_title(&request.tool_call.tool_call_id)
        .unwrap_or_else(|| "Run tool".to_string());
    emit_all(bridge, emit);

    // YOLO mode: take the agent's allow option without asking. A request
    // with no allow option is still shown.
    if bridge.options.yolo
        && let Some(option_id) = option_for(&request.options, &Choice::AllowAlways)
    {
        tracing::debug!(%agent, option = %option_id, "yolo: approving permission request");
        connection.respond_permission(
            id,
            acp::RequestPermissionOutcome::Selected(acp::SelectedPermissionOutcome::new(option_id)),
        );
        return;
    }

    let options = request.options.clone();
    let key = AgentRequestKey::new(agent, &connection, id);
    let issuing = Arc::downgrade(&connection);
    let owner = key.clone();
    let request_id = match kind {
        ItemKind::FileChange if fits_file_change_overlay(&options) => {
            let params = FileChangeRequestApprovalParams {
                thread_id: thread_id.clone(),
                turn_id: turn_id.clone(),
                item_id,
                started_at_ms,
                reason: Some(title),
                grant_root: None,
            };
            bridge.request(
                Some(thread_id.clone()),
                |request_id| ServerRequest::FileChangeRequestApproval { request_id, params },
                Box::new(move |bridge, result| {
                    let choice = result
                        .ok()
                        .and_then(|value| {
                            serde_json::from_value::<FileChangeRequestApprovalResponse>(value).ok()
                        })
                        .map_or(Choice::Cancel, |response| match response.decision {
                            FileChangeApprovalDecision::Accept => Choice::AllowOnce,
                            FileChangeApprovalDecision::AcceptForSession => Choice::AllowAlways,
                            FileChangeApprovalDecision::Decline => Choice::RejectOnce,
                            FileChangeApprovalDecision::Cancel => Choice::Cancel,
                        });
                    answer(bridge, &owner, &issuing, &options, &choice);
                }),
            )
        }
        // Other calls, and file changes whose options the file overlay
        // cannot express, use the command overlay with the agent's options.
        ItemKind::FileChange | ItemKind::Command | ItemKind::Read | ItemKind::Dynamic => {
            let command = match bridge
                .threads
                .get(&thread_id)
                .and_then(|thread| thread.active.as_ref())
                .and_then(|active| active.builder.item_payload(&item_id))
            {
                Some(ThreadItemPayload::CommandExecution { command, .. }) => command,
                _ => title.clone(),
            };
            let params = CommandExecutionRequestApprovalParams {
                kind: CommandExecutionApprovalKind::Command,
                thread_id: thread_id.clone(),
                turn_id: turn_id.clone(),
                item_id,
                started_at_ms,
                approval_id: None,
                environment_id: None,
                reason: (title != command).then_some(title),
                network_approval_context: None,
                command: Some(command),
                cwd: Some(codex_utils_path_uri::LegacyAppPathString::from_abs_path(
                    &cwd,
                )),
                command_actions: None,
                additional_permissions: None,
                proposed_execpolicy_amendment: None,
                proposed_network_policy_amendments: None,
                available_decisions: Some(command_decisions(&options)),
            };
            bridge.request(
                Some(thread_id.clone()),
                |request_id| ServerRequest::CommandExecutionRequestApproval { request_id, params },
                Box::new(move |bridge, result| {
                    let choice = result
                        .ok()
                        .and_then(|value| {
                            serde_json::from_value::<CommandExecutionRequestApprovalResponse>(value)
                                .ok()
                        })
                        .map_or(Choice::Cancel, |response| match response.decision {
                            CommandExecutionApprovalDecision::Accept
                            | CommandExecutionApprovalDecision::AcceptWithExecpolicyAmendment {
                                ..
                            }
                            | CommandExecutionApprovalDecision::ApplyNetworkPolicyAmendment {
                                ..
                            } => Choice::AllowOnce,
                            CommandExecutionApprovalDecision::AcceptForSession => {
                                Choice::AllowAlways
                            }
                            CommandExecutionApprovalDecision::Decline => Choice::RejectOnce,
                            CommandExecutionApprovalDecision::Cancel => Choice::Cancel,
                            CommandExecutionApprovalDecision::AcpcOption { option } => {
                                Choice::Option(acp::PermissionOptionId::new(option.option_id))
                            }
                        });
                    answer(bridge, &owner, &issuing, &options, &choice);
                }),
            )
        }
    };
    bridge.agent_requests.insert(
        key,
        AgentRequest {
            request_id,
            thread_id,
            kind: PendingKind::Permission,
            turn_id: Some(turn_id),
            connection: Arc::downgrade(&connection),
        },
    );
}

/// Send the user's choice to the agent that asked.
fn answer(
    bridge: &mut Bridge,
    key: &AgentRequestKey,
    issuing: &Weak<AgentConnection>,
    options: &[acp::PermissionOption],
    choice: &Choice,
) {
    let request = bridge.agent_requests.remove(key);
    // A dead connection has nobody left to answer.
    let Some(connection) = issuing.upgrade() else {
        return;
    };
    let outcome = match option_for(options, choice) {
        Some(option_id) => {
            acp::RequestPermissionOutcome::Selected(acp::SelectedPermissionOutcome::new(option_id))
        }
        None => acp::RequestPermissionOutcome::Cancelled,
    };
    if *choice == Choice::Cancel {
        // "Stop": answer this request cancelled, then cancel its turn.
        connection.respond_permission(key.id, acp::RequestPermissionOutcome::Cancelled);
        if let Some(request) = request {
            let _ = crate::threads::interrupt(bridge, &request.thread_id);
        }
        return;
    }
    connection.respond_permission(key.id, outcome);
}

/// The agent answered or withdrew a request without the user.
pub(crate) fn on_pending_resolved(bridge: &mut Bridge, agent: &str, id: PendingRequestId) {
    let Some(connection) = bridge.agents.connection(agent) else {
        return;
    };
    if let Some(request) =
        bridge
            .agent_requests
            .remove(&AgentRequestKey::new(agent, &connection, id))
    {
        bridge.resolve_server_request(&request.request_id);
    }
}

fn elicitation_session(request: &acp::CreateElicitationRequest) -> Option<acp::SessionId> {
    let scope = match &request.mode {
        acp::ElicitationMode::Form(form) => &form.scope,
        acp::ElicitationMode::Url(url) => &url.scope,
        _ => return None,
    };
    match scope {
        acp::ElicitationScope::Session(scope) => Some(scope.session_id.clone()),
        _ => None,
    }
}

pub(crate) fn on_elicitation(
    bridge: &mut Bridge,
    agent: &str,
    id: PendingRequestId,
    request: acp::CreateElicitationRequest,
) {
    // Events only arrive from the agent's live connection.
    let Some(connection) = bridge.agents.connection(agent) else {
        return;
    };
    // A request the user never saw is cancelled, never declined on their
    // behalf.
    let cancel = || {
        connection.respond_elicitation(
            id,
            acp::CreateElicitationResponse::new(acp::ElicitationAction::Cancel),
        );
    };
    // Session-scoped requests belong to their thread. Request-scoped ones
    // (sign-in, setup) have none; the TUI only shows requests on a thread,
    // so they go to the most recently active loaded thread.
    let session_scoped = elicitation_session(&request);
    let thread_id = match &session_scoped {
        Some(session_id) => bridge
            .threads
            .by_session_mut(agent, session_id)
            .filter(|thread| {
                !thread
                    .active
                    .as_ref()
                    .is_some_and(|active| active.cancel_requested)
            })
            .map(|thread| thread.id.clone()),
        None => bridge.threads.most_recent_loaded(),
    };
    let Some(thread_id) = thread_id else {
        cancel();
        return;
    };
    // Only a session-scoped request belongs to its thread's running turn;
    // a request-scoped one outlives whatever turn its thread has.
    let turn_id = bridge
        .threads
        .get(&thread_id)
        .filter(|_| session_scoped.is_some())
        .and_then(|thread| thread.active.as_ref())
        .map(|active| active.builder.id.clone());
    let server_name = bridge
        .agents
        .profile(agent)
        .map_or_else(|| agent.to_string(), |profile| profile.name.clone());
    let ask = Ask {
        key: AgentRequestKey::new(agent, &connection, id),
        connection: Arc::downgrade(&connection),
        thread_id,
        turn_id,
        server_name,
    };
    match &request.mode {
        acp::ElicitationMode::Form(form) => {
            let Some(McpForm {
                schema,
                message,
                others,
            }) = mcp_form(&form.requested_schema, &request.message)
            else {
                tracing::warn!(%agent, "elicitation schema cannot be shown; cancelling");
                cancel();
                return;
            };
            let request = McpServerElicitationRequest::Form {
                meta: None,
                message: message.clone(),
                requested_schema: schema,
            };
            ask_user(
                bridge,
                ask,
                request,
                Box::new(move |bridge, ask, response| {
                    on_form_answer(bridge, ask, response, message, others);
                }),
            );
        }
        acp::ElicitationMode::Url(url) => {
            let request = McpServerElicitationRequest::Url {
                meta: None,
                message: request.message.clone(),
                url: url.url.clone(),
                elicitation_id: url.elicitation_id.to_string(),
            };
            ask_user(
                bridge,
                ask,
                request,
                Box::new(|_, ask, response| ask.reply(agent_action(response))),
            );
        }
        _ => cancel(),
    }
}

/// An agent elicitation on its way to the user, and where the answer goes.
struct Ask {
    key: AgentRequestKey,
    /// The connection that asked; a dead one has nobody left to answer.
    connection: Weak<AgentConnection>,
    thread_id: String,
    turn_id: Option<String>,
    server_name: String,
}

impl Ask {
    fn reply(&self, action: acp::ElicitationAction) {
        if let Some(connection) = self.connection.upgrade() {
            connection
                .respond_elicitation(self.key.id, acp::CreateElicitationResponse::new(action));
        }
    }
}

/// Gets the user's response to a form or URL request, `None` when the
/// client failed to answer.
type OnAnswer =
    Box<dyn FnOnce(&mut Bridge, Ask, Option<McpServerElicitationRequestResponse>) + Send>;

/// Show `request` to the user on behalf of the agent request `ask`. Until
/// the user answers, the request is pending on its thread (and turn), so the
/// agent withdrawing it or the turn ending takes it down.
fn ask_user(
    bridge: &mut Bridge,
    ask: Ask,
    request: McpServerElicitationRequest,
    on_answer: OnAnswer,
) {
    let params = McpServerElicitationRequestParams {
        thread_id: ask.thread_id.clone(),
        turn_id: ask.turn_id.clone(),
        server_name: ask.server_name.clone(),
        request,
    };
    let key = ask.key.clone();
    let thread_id = ask.thread_id.clone();
    let turn_id = ask.turn_id.clone();
    let connection = ask.connection.clone();
    let request_id = bridge.request(
        Some(thread_id.clone()),
        |request_id| ServerRequest::McpServerElicitationRequest { request_id, params },
        Box::new(move |bridge, result| {
            bridge.agent_requests.remove(&ask.key);
            let response = result
                .ok()
                .and_then(|value| serde_json::from_value(value).ok());
            on_answer(bridge, ask, response);
        }),
    );
    bridge.agent_requests.insert(
        key,
        AgentRequest {
            request_id,
            thread_id,
            kind: PendingKind::Elicitation,
            turn_id,
            connection,
        },
    );
}

/// The user's response as the agent's elicitation action.
fn agent_action(response: Option<McpServerElicitationRequestResponse>) -> acp::ElicitationAction {
    let Some(response) = response else {
        return acp::ElicitationAction::Cancel;
    };
    match response.action {
        McpServerElicitationAction::Accept => accepted(response.content),
        McpServerElicitationAction::Decline => acp::ElicitationAction::Decline,
        McpServerElicitationAction::Cancel => acp::ElicitationAction::Cancel,
    }
}

fn accepted(content: Option<serde_json::Value>) -> acp::ElicitationAction {
    acp::ElicitationAction::Accept(
        acp::ElicitationAcceptAction::new()
            .content(content.and_then(|content| serde_json::from_value(content).ok())),
    )
}

/// The user answered a form. A select answered "Other…" asks for its
/// free-text field in a second form; both answers go back as one.
fn on_form_answer(
    bridge: &mut Bridge,
    ask: Ask,
    response: Option<McpServerElicitationRequestResponse>,
    message: String,
    others: Vec<OtherField>,
) {
    let mut content = match response {
        Some(McpServerElicitationRequestResponse {
            action: McpServerElicitationAction::Accept,
            content,
            ..
        }) => match content {
            Some(serde_json::Value::Object(content)) => content,
            _ => serde_json::Map::new(),
        },
        response => {
            ask.reply(agent_action(response));
            return;
        }
    };
    let picked: Vec<OtherField> = others
        .into_iter()
        .filter(|other| take_other_pick(&mut content, &other.select))
        .collect();
    let follow_up = (!picked.is_empty())
        .then(|| {
            serde_json::from_value::<McpElicitationSchema>(serde_json::json!({
                "type": "object",
                "properties": picked
                    .iter()
                    .map(|other| (other.text.clone(), other.property.clone()))
                    .collect::<serde_json::Map<_, _>>(),
            }))
            .inspect_err(|err| tracing::warn!(%err, "cannot ask for the Other answer"))
            .ok()
        })
        .flatten();
    let Some(requested_schema) = follow_up else {
        ask.reply(accepted(Some(serde_json::Value::Object(content))));
        return;
    };
    let request = McpServerElicitationRequest::Form {
        meta: None,
        message,
        requested_schema,
    };
    ask_user(
        bridge,
        ask,
        request,
        Box::new(move |_, ask, response| {
            let action = match response {
                Some(McpServerElicitationRequestResponse {
                    action: McpServerElicitationAction::Accept,
                    content: answers,
                    ..
                }) => {
                    if let Some(serde_json::Value::Object(answers)) = answers {
                        content.extend(answers);
                    }
                    accepted(Some(serde_json::Value::Object(content)))
                }
                // Declining the text keeps the other answers.
                Some(McpServerElicitationRequestResponse {
                    action: McpServerElicitationAction::Decline,
                    ..
                }) => accepted(Some(serde_json::Value::Object(content))),
                _ => acp::ElicitationAction::Cancel,
            };
            ask.reply(action);
        }),
    );
}

/// Takes the "Other…" pick out of `select`'s answer. Returns whether it was
/// picked.
fn take_other_pick(content: &mut serde_json::Map<String, serde_json::Value>, select: &str) -> bool {
    match content.get_mut(select) {
        Some(serde_json::Value::String(pick)) if pick == OTHER_OPTION => {
            content.remove(select);
            true
        }
        Some(serde_json::Value::Array(picks)) => {
            let before = picks.len();
            picks.retain(|pick| pick != OTHER_OPTION);
            picks.len() != before
        }
        _ => false,
    }
}

/// Suffix of a select's free-text companion field. claude-agent-acp follows
/// every AskUserQuestion question with an optional "Other" text field
/// (`question_<n>_custom`); asked as a field of its own, it puts a text box
/// after every pick.
const OTHER_FIELD_SUFFIX: &str = "_custom";
/// The option that stands in for a folded free-text field.
const OTHER_OPTION: &str = "acpc/other";
const OTHER_TITLE: &str = "Other…";

/// A select's free-text companion field, asked for only when the select is
/// answered with "Other…".
struct OtherField {
    select: String,
    text: String,
    /// The text field's schema for the follow-up form.
    property: serde_json::Value,
}

/// An ACP form as the TUI shows it.
struct McpForm {
    schema: McpElicitationSchema,
    message: String,
    others: Vec<OtherField>,
}

/// The ACP form schema as the TUI's MCP-style schema. ACP adds a few
/// presentation-only keys MCP rejects (schema title/description, string
/// patterns, `_meta`, option descriptions): the schema text moves into the
/// message and the rest is dropped. A select's free-text companion field
/// becomes an "Other…" option of the select.
fn mcp_form(schema: &acp::ElicitationSchema, message: &str) -> Option<McpForm> {
    let mut value = serde_json::to_value(schema).ok()?;
    let object = value.as_object_mut()?;
    let mut message = message.to_string();
    for key in ["title", "description"] {
        if let Some(text) = object
            .remove(key)
            .as_ref()
            .and_then(serde_json::Value::as_str)
            && !text.is_empty()
            && !message.contains(text)
        {
            message.push_str("\n\n");
            message.push_str(text);
        }
    }
    object.remove("_meta");
    let mut others = Vec::new();
    if let Some(properties) = object
        .get_mut("properties")
        .and_then(serde_json::Value::as_object_mut)
    {
        for property in properties.values_mut() {
            strip_property(property);
        }
        others = fold_other_fields(properties);
    }
    if let Some(required) = object
        .get_mut("required")
        .and_then(serde_json::Value::as_array_mut)
    {
        required.retain(|id| !others.iter().any(|other| id == other.text.as_str()));
    }
    let schema = serde_json::from_value::<McpElicitationSchema>(value).ok()?;
    Some(McpForm {
        schema,
        message,
        others,
    })
}

/// Replaces each free-text field `<id>_custom` that follows a select `<id>`
/// with an "Other…" option on the select.
fn fold_other_fields(
    properties: &mut serde_json::Map<String, serde_json::Value>,
) -> Vec<OtherField> {
    let pairs: Vec<(String, String)> = properties
        .iter()
        .filter(|(_, property)| select_options(property).is_some())
        .filter_map(|(select, _)| {
            let text = format!("{select}{OTHER_FIELD_SUFFIX}");
            properties
                .get(&text)
                .filter(|property| is_free_text(property))
                .map(|_| (select.clone(), text))
        })
        .collect();
    let mut others = Vec::new();
    for (select, text) in pairs {
        let Some(question) = properties.get_mut(&select) else {
            continue;
        };
        let Some(options) = select_options_mut(question) else {
            continue;
        };
        options.push(serde_json::json!({"const": OTHER_OPTION, "title": OTHER_TITLE}));
        // The follow-up form shows the text field alone, so it carries the
        // question's own label rather than the agent's "Other".
        let title = question
            .get("title")
            .and_then(serde_json::Value::as_str)
            .unwrap_or(OTHER_TITLE)
            .to_string();
        let description = question
            .get("description")
            .and_then(serde_json::Value::as_str)
            .map_or_else(|| "Your answer".to_string(), str::to_string);
        let property = serde_json::json!({
            "type": "string",
            "title": title,
            "description": description,
        });
        others.push(OtherField {
            select,
            text,
            property,
        });
    }
    // `retain` keeps the remaining fields in order.
    properties.retain(|id, _| !others.iter().any(|other| *id == other.text));
    others
}

/// The titled options of a single select (`oneOf`) or a multi-select
/// (`items.anyOf`).
fn select_options(property: &serde_json::Value) -> Option<&Vec<serde_json::Value>> {
    property
        .get("oneOf")
        .or_else(|| property.get("items")?.get("anyOf"))?
        .as_array()
}

fn select_options_mut(property: &mut serde_json::Value) -> Option<&mut Vec<serde_json::Value>> {
    if property.get("oneOf").is_some() {
        return property.get_mut("oneOf")?.as_array_mut();
    }
    property.get_mut("items")?.get_mut("anyOf")?.as_array_mut()
}

fn is_free_text(property: &serde_json::Value) -> bool {
    property.get("type").and_then(serde_json::Value::as_str) == Some("string")
        && ["oneOf", "anyOf", "enum", "format"]
            .iter()
            .all(|key| property.get(key).is_none())
}

fn strip_property(property: &mut serde_json::Value) {
    let Some(object) = property.as_object_mut() else {
        return;
    };
    object.remove("_meta");
    object.remove("pattern");
    for key in ["oneOf", "anyOf"] {
        if let Some(options) = object
            .get_mut(key)
            .and_then(serde_json::Value::as_array_mut)
        {
            for option in options {
                if let Some(option) = option.as_object_mut() {
                    option.remove("description");
                    option.remove("_meta");
                }
            }
        }
    }
    if let Some(items) = object.get_mut("items") {
        strip_property(items);
    }
}

pub(crate) fn on_elicitation_complete(
    _bridge: &mut Bridge,
    agent: &str,
    notification: &acp::CompleteElicitationNotification,
) {
    tracing::debug!(%agent, elicitation = %notification.elicitation_id, "url elicitation completed");
}

#[cfg(test)]
mod tests {
    use super::*;
    use pretty_assertions::assert_eq;

    fn option(id: &str, kind: acp::PermissionOptionKind) -> acp::PermissionOption {
        acp::PermissionOption::new(id.to_string(), id, kind)
    }

    fn form_schema(value: serde_json::Value) -> acp::ElicitationSchema {
        serde_json::from_value(value).expect("ACP form schema")
    }

    fn property_ids(form: &McpForm) -> Vec<String> {
        let value = serde_json::to_value(&form.schema).expect("schema");
        value["properties"]
            .as_object()
            .expect("properties")
            .keys()
            .cloned()
            .collect()
    }

    #[test]
    fn other_text_fields_fold_into_their_selects() {
        let schema = form_schema(serde_json::json!({
            "type": "object",
            "properties": {
                "question_0": {"type": "string", "title": "DB", "oneOf": [
                    {"const": "Postgres", "title": "Postgres"},
                ]},
                "question_0_custom": {"type": "string", "title": "Other"},
                "name": {"type": "string"},
                "name_custom": {"type": "string"},
            },
            "required": ["question_0", "question_0_custom"],
        }));
        let form = mcp_form(&schema, "Please answer").expect("form");
        assert_eq!(
            property_ids(&form),
            vec!["name", "name_custom", "question_0"]
        );
        let value = serde_json::to_value(&form.schema).expect("schema");
        assert_eq!(value["required"], serde_json::json!(["question_0"]));
        assert_eq!(form.others.len(), 1);
        assert_eq!(form.others[0].select, "question_0");
        assert_eq!(form.others[0].text, "question_0_custom");
        assert_eq!(
            form.others[0].property,
            serde_json::json!({"type": "string", "title": "DB", "description": "Your answer"})
        );
    }

    #[test]
    fn other_picks_are_taken_out_of_the_answer() {
        let mut content = serde_json::json!({
            "single": OTHER_OPTION,
            "multi": ["a", OTHER_OPTION],
            "plain": "a",
        });
        let content = content.as_object_mut().expect("object");
        assert!(take_other_pick(content, "single"));
        assert!(take_other_pick(content, "multi"));
        assert!(!take_other_pick(content, "plain"));
        assert!(!take_other_pick(content, "missing"));
        assert_eq!(
            serde_json::Value::Object(content.clone()),
            serde_json::json!({"multi": ["a"], "plain": "a"})
        );
    }

    #[test]
    fn choices_fall_back_to_the_nearest_kind() {
        let options = vec![
            option("yes", acp::PermissionOptionKind::AllowOnce),
            option("no-forever", acp::PermissionOptionKind::RejectAlways),
        ];
        assert_eq!(
            option_for(&options, &Choice::AllowAlways).map(|o| o.to_string()),
            Some("yes".into())
        );
        assert_eq!(
            option_for(&options, &Choice::RejectOnce).map(|o| o.to_string()),
            Some("no-forever".into())
        );
        assert_eq!(option_for(&options, &Choice::Cancel), None);
        assert_eq!(
            option_for(
                &options,
                &Choice::Option(acp::PermissionOptionId::new("no-forever"))
            )
            .map(|o| o.to_string()),
            Some("no-forever".into())
        );
        assert_eq!(
            option_for(
                &options,
                &Choice::Option(acp::PermissionOptionId::new("gone"))
            ),
            None
        );
    }

    #[test]
    fn command_decisions_carry_the_agents_options() {
        let options = vec![
            option("a", acp::PermissionOptionKind::AllowAlways),
            option("b", acp::PermissionOptionKind::AllowAlways),
        ];
        let decisions = command_decisions(&options);
        assert_eq!(decisions.len(), 3);
        assert_eq!(decisions[2], CommandExecutionApprovalDecision::Cancel);
        assert!(matches!(
            &decisions[1],
            CommandExecutionApprovalDecision::AcpcOption { option } if option.option_id == "b" && option.kind == "allow_always"
        ));
    }

    #[test]
    fn file_overlay_needs_one_option_of_each_kind() {
        let canonical = vec![
            option("y", acp::PermissionOptionKind::AllowOnce),
            option("a", acp::PermissionOptionKind::AllowAlways),
            option("n", acp::PermissionOptionKind::RejectOnce),
        ];
        assert!(fits_file_change_overlay(&canonical));
        assert!(!fits_file_change_overlay(&canonical[..2]));
        let mut doubled = canonical;
        doubled.push(option("a2", acp::PermissionOptionKind::AllowAlways));
        assert!(!fits_file_change_overlay(&doubled));
    }
}

use agent_client_protocol::v1::schema as acp;

/// Which `fs/*` client methods to advertise and serve.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct FsOptions {
    pub read_text_file: bool,
    pub write_text_file: bool,
}

impl FsOptions {
    pub const fn all() -> Self {
        Self {
            read_text_file: true,
            write_text_file: true,
        }
    }

    pub const fn none() -> Self {
        Self {
            read_text_file: false,
            write_text_file: false,
        }
    }

    pub const fn any(self) -> bool {
        self.read_text_file || self.write_text_file
    }
}

impl From<bool> for FsOptions {
    fn from(enabled: bool) -> Self {
        if enabled { Self::all() } else { Self::none() }
    }
}

/// What this client advertises in `initialize`.
#[derive(Debug, Clone, Default)]
pub struct ClientOptions {
    pub name: String,
    pub title: Option<String>,
    pub version: String,
    /// Advertise `auth.terminal`. Only set this when the caller can hand an
    /// interactive terminal to a relaunched agent process.
    pub terminal_auth: bool,
    /// Advertise and serve `fs/read_text_file` / `fs/write_text_file`.
    /// Disabled by default for backward compatibility.
    pub fs: FsOptions,
    /// Advertise and serve `terminal/*` methods and `_meta.terminal_output*`
    /// streaming capabilities. Disabled by default for backward compatibility.
    pub terminal: bool,
}

impl ClientOptions {
    pub(crate) fn client_capabilities(&self) -> acp::ClientCapabilities {
        let mut caps = acp::ClientCapabilities::new()
            .fs(acp::FileSystemCapabilities::new()
                .read_text_file(self.fs.read_text_file)
                .write_text_file(self.fs.write_text_file))
            .terminal(self.terminal)
            .auth(acp::AuthCapabilities::new().terminal(self.terminal_auth))
            .elicitation(
                acp::ElicitationCapabilities::new()
                    .form(acp::ElicitationFormCapabilities::new())
                    .url(acp::ElicitationUrlCapabilities::new()),
            )
            .session(
                acp::ClientSessionCapabilities::new()
                    .compaction(acp::CompactionCapabilities::new())
                    .notices(acp::NoticeCapabilities::new())
                    .config_options(
                        acp::SessionConfigOptionsCapabilities::new()
                            .boolean(acp::BooleanConfigOptionCapabilities::new()),
                    ),
            );
        if self.terminal {
            caps = caps.meta(acp::Meta::from_iter([
                ("terminal_output".to_string(), serde_json::Value::Bool(true)),
                (
                    "terminal_output_delta".to_string(),
                    serde_json::Value::Bool(true),
                ),
            ]));
        }
        caps
    }

    pub(crate) fn client_info(&self) -> acp::Implementation {
        acp::Implementation::new(&self.name, &self.version).title(self.title.clone())
    }
}

/// The agent's `initialize` response with capability-gating helpers.
#[derive(Debug, Clone)]
pub struct AgentCaps {
    pub init: acp::InitializeResponse,
}

impl AgentCaps {
    pub fn agent_name(&self) -> Option<&str> {
        self.init
            .agent_info
            .as_ref()
            .map(|info| info.title.as_deref().unwrap_or(&info.name))
    }

    pub fn auth_methods(&self) -> &[acp::AuthMethod] {
        &self.init.auth_methods
    }

    pub fn load_session(&self) -> bool {
        self.init.agent_capabilities.load_session
    }

    pub fn resume_session(&self) -> bool {
        self.init
            .agent_capabilities
            .session_capabilities
            .resume
            .is_some()
    }

    pub fn list_sessions(&self) -> bool {
        self.init
            .agent_capabilities
            .session_capabilities
            .list
            .is_some()
    }

    pub fn close_session(&self) -> bool {
        self.init
            .agent_capabilities
            .session_capabilities
            .close
            .is_some()
    }

    pub fn delete_session(&self) -> bool {
        self.init
            .agent_capabilities
            .session_capabilities
            .delete
            .is_some()
    }

    pub fn set_session_title(&self) -> bool {
        self.init
            .agent_capabilities
            .session_capabilities
            .title
            .is_some()
    }

    pub fn additional_directories(&self) -> bool {
        self.init
            .agent_capabilities
            .session_capabilities
            .additional_directories
            .is_some()
    }

    pub fn logout(&self) -> bool {
        self.init.agent_capabilities.auth.logout.is_some()
    }

    pub fn prompt_image(&self) -> bool {
        self.init.agent_capabilities.prompt_capabilities.image
    }

    pub fn prompt_audio(&self) -> bool {
        self.init.agent_capabilities.prompt_capabilities.audio
    }

    pub fn prompt_embedded_context(&self) -> bool {
        self.init
            .agent_capabilities
            .prompt_capabilities
            .embedded_context
    }

    pub fn mcp_http(&self) -> bool {
        self.init.agent_capabilities.mcp_capabilities.http
    }

    pub fn mcp_sse(&self) -> bool {
        self.init.agent_capabilities.mcp_capabilities.sse
    }

    /// Drop MCP servers whose transport the agent did not advertise.
    pub fn filter_mcp_servers(&self, servers: Vec<acp::McpServer>) -> Vec<acp::McpServer> {
        servers
            .into_iter()
            .filter(|server| match server {
                acp::McpServer::Stdio(_) => true,
                acp::McpServer::Http(_) => self.mcp_http(),
                acp::McpServer::Sse(_) => self.mcp_sse(),
                _ => false,
            })
            .collect()
    }
}

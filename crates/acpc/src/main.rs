// Laying out codex-tui's startup future exceeds rustc's default query depth
// (same as upstream's tui/src/main.rs).
#![recursion_limit = "256"]

mod add;
mod auth;
mod config;
mod home;
mod prompt;

use std::io::IsTerminal;
use std::io::Write;
use std::path::PathBuf;

use acp_bridge::AgentProfile;
use acp_bridge::BridgeOptions;
use acp_bridge::BridgeTransport;
use acp_bridge::ConnectedAgent;
use acp_bridge::SessionExitInfo;
use acp_client::ClientOptions;
use acp_client::FsOptions;
use anyhow::Context;
use clap::Parser;
use clap::Subcommand;
use codex_arg0::Arg0DispatchPaths;
use codex_tui::ExitReason;
use codex_tui::RemoteAppServerEndpoint;
use codex_utils_absolute_path::AbsolutePathBuf;
use tokio_util::sync::CancellationToken;

use crate::config::Config;
use crate::config::EnvRestore;
use crate::home::Home;

/// acpc's own release version (the crate version tracks upstream Codex so
/// the TUI sees a matching server version). Release builds take it from the
/// tag through `ACPC_RELEASE_VERSION`.
const ACPC_VERSION: &str = match option_env!("ACPC_RELEASE_VERSION") {
    Some(version) => version,
    None => "0.1.0",
};

/// Stack size for threads that poll the TUI's futures (as upstream Codex).
const THREAD_STACK_SIZE: usize = 16 * 1024 * 1024;

#[derive(Debug, Parser)]
#[command(name = "acpc", version = ACPC_VERSION, about = "A terminal client for ACP agents")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,

    /// Agent to use (a `slug` from config.toml).
    #[arg(long, short = 'a', global = true)]
    agent: Option<String>,

    /// Working directory for new sessions.
    #[arg(long = "cd", short = 'C', global = true, value_name = "DIR")]
    cwd: Option<PathBuf>,

    /// YOLO mode: approve every agent permission request without asking.
    /// Same as `yolo = true` in config.toml.
    #[arg(long, global = true)]
    yolo: bool,

    /// Enable client `fs/*` capabilities (`fs/read_text_file`, `fs/write_text_file`).
    #[arg(long, global = true, overrides_with = "no_fs")]
    fs: bool,

    /// Disable client `fs/*` capabilities (overrides config.toml).
    #[arg(long = "no-fs", global = true, overrides_with = "fs")]
    no_fs: bool,

    /// Enable client `terminal/*` and `_meta.terminal_output*` capabilities.
    #[arg(long, global = true, overrides_with = "no_terminal")]
    terminal: bool,

    /// Disable client `terminal/*` and `_meta.terminal_output*` capabilities (overrides config.toml).
    #[arg(long = "no-terminal", global = true, overrides_with = "terminal")]
    no_terminal: bool,

    /// Optional first prompt.
    #[arg(value_name = "PROMPT")]
    prompt: Option<String>,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Add an agent to config.toml, e.g. `acpc add "opencode acp"`.
    Add {
        /// Command that starts the agent in ACP mode: one quoted string, or
        /// its words (options for `add` go before them).
        #[arg(
            required = true,
            num_args = 1..,
            trailing_var_arg = true,
            allow_hyphen_values = true,
            value_name = "COMMAND"
        )]
        command: Vec<String>,
        /// Slug for `--agent` (default: derived from the command).
        #[arg(long)]
        slug: Option<String>,
        /// Display name (default: the slug).
        #[arg(long)]
        name: Option<String>,
        /// Make it the default agent.
        #[arg(long)]
        default: bool,
    },
    /// Serve the Codex app-server protocol on stdin/stdout, backed by an ACP agent.
    AppServer,
    /// Sign in to the agent (runs its advertised ACP auth method), then exit.
    Login,
    /// Pick a previous session to continue (or pass its id).
    Resume {
        /// Session id printed when acpc exited.
        session_id: Option<String>,
        /// Continue the most recent session in this directory.
        #[arg(long)]
        last: bool,
    },
}

fn main() -> anyhow::Result<()> {
    let cli = Cli::parse();
    if let Some(Command::Add {
        command,
        slug,
        name,
        default,
    }) = cli.command
    {
        return add_agent(command, slug, name, default);
    }
    let config = Config::load(&home::config_path())?;
    let home = Home::prepare()?;
    init_logging(&home)?;

    // The embedded Codex TUI reads its settings from CODEX_HOME; point it at
    // acpc's private copy. Agents get the user's original value back.
    let env_restore = match std::env::var("CODEX_HOME") {
        Ok(value) => EnvRestore {
            set: vec![("CODEX_HOME".to_string(), value)],
            remove: Vec::new(),
        },
        Err(_) => EnvRestore {
            set: Vec::new(),
            remove: vec!["CODEX_HOME".to_string()],
        },
    };
    // SAFETY: still single-threaded; no runtime or helper threads exist yet.
    unsafe {
        std::env::set_var("CODEX_HOME", &home.codex_home);
    }

    let thread = std::thread::Builder::new()
        .name("acpc-main".to_string())
        .stack_size(THREAD_STACK_SIZE)
        .spawn(move || -> anyhow::Result<i32> {
            let runtime = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .thread_stack_size(THREAD_STACK_SIZE)
                .build()?;
            runtime.block_on(run(cli, config, home, env_restore))
        })?;
    let code = match thread.join() {
        Ok(result) => result?,
        Err(panic) => std::panic::resume_unwind(panic),
    };
    std::process::exit(code);
}

fn add_agent(
    command: Vec<String>,
    slug: Option<String>,
    name: Option<String>,
    default: bool,
) -> anyhow::Result<()> {
    let path = home::config_path();
    let request = add::AddAgent {
        command,
        slug,
        name,
        make_default: default,
    };
    let added = add::add_agent(&path, request)?;
    println!("Added agent `{}` to {}.", added.slug, path.display());
    if !added.command_found {
        println!("Note: its command was not found; install it or fix `command` there before use.");
    }
    if added.default.as_deref() == Some(added.slug.as_str()) {
        println!("Start it with: acpc");
    } else {
        println!("Start it with: acpc -a {}", added.slug);
    }
    Ok(())
}

fn init_logging(home: &Home) -> anyhow::Result<()> {
    let path = home.log_dir.join("acpc.log");
    let file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .with_context(|| format!("opening {}", path.display()))?;
    let filter = tracing_subscriber::EnvFilter::try_from_env("ACPC_LOG").unwrap_or_else(|_| {
        tracing_subscriber::EnvFilter::new("warn,acp_bridge=info,acp_client=info,acpc=info")
    });
    // The TUI tries to install its own subscriber afterwards; ours wins and
    // its attempt is ignored (it uses `try_init`).
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::sync::Mutex::new(file))
        .with_ansi(false)
        .try_init();
    Ok(())
}

fn cli_fs_override(cli: &Cli) -> Option<FsOptions> {
    if cli.fs {
        Some(FsOptions::all())
    } else if cli.no_fs {
        Some(FsOptions::none())
    } else {
        None
    }
}

fn cli_terminal_override(cli: &Cli) -> Option<bool> {
    if cli.terminal {
        Some(true)
    } else if cli.no_terminal {
        Some(false)
    } else {
        None
    }
}

fn resolve_capabilities(
    cli: &Cli,
    config: &Config,
    agents: &mut [AgentProfile],
) -> (FsOptions, bool) {
    let fs_override = cli_fs_override(cli);
    let terminal_override = cli_terminal_override(cli);
    if fs_override.is_some() || terminal_override.is_some() {
        for profile in agents {
            if fs_override.is_some() {
                profile.fs = fs_override;
            }
            if terminal_override.is_some() {
                profile.terminal = terminal_override;
            }
        }
    }
    let fs = fs_override.unwrap_or_else(|| FsOptions::from(config.fs));
    let terminal = terminal_override.unwrap_or(config.terminal);
    (fs, terminal)
}

fn client_options(terminal_auth: bool, fs: FsOptions, terminal: bool) -> ClientOptions {
    ClientOptions {
        name: "acpc".to_string(),
        title: Some("acpc".to_string()),
        version: ACPC_VERSION.to_string(),
        terminal_auth,
        fs,
        terminal,
    }
}

async fn run(cli: Cli, config: Config, home: Home, env_restore: EnvRestore) -> anyhow::Result<i32> {
    let agent = config.select_agent(cli.agent.as_deref())?;
    let cwd = match &cli.cwd {
        Some(dir) => {
            std::fs::canonicalize(dir).with_context(|| format!("--cd {}", dir.display()))?
        }
        None => std::env::current_dir()?,
    };
    let default_cwd = AbsolutePathBuf::from_absolute_path(&cwd)?;
    let mut agents: Vec<_> = config
        .agents
        .iter()
        .map(|agent| agent.to_profile(&env_restore))
        .collect();
    for profile in &mut agents {
        profile.command.cwd = Some(cwd.clone());
    }
    let (fs, terminal) = resolve_capabilities(&cli, &config, &mut agents);
    let interactive = !matches!(cli.command, Some(Command::AppServer));
    let exit_sessions = std::sync::Arc::default();
    let options = BridgeOptions {
        agents,
        default_agent: agent.clone(),
        codex_home: AbsolutePathBuf::from_absolute_path(&home.codex_home)?,
        default_cwd,
        client: client_options(interactive, fs, terminal),
        mcp_servers: config.mcp_servers(),
        user_agent: format!("acpc/{} (acpc {ACPC_VERSION})", env!("CARGO_PKG_VERSION")),
        exit_sessions: std::sync::Arc::clone(&exit_sessions),
        yolo: cli.yolo || config.yolo,
    };
    let shutdown = CancellationToken::new();

    if !interactive {
        acp_bridge::serve(options, BridgeTransport::Stdio, None, shutdown).await?;
        return Ok(0);
    }

    let login_only = matches!(cli.command, Some(Command::Login));
    // Resuming and signing in must not create a throwaway session on the agent.
    let prepare_session = !matches!(cli.command, Some(Command::Resume { .. } | Command::Login));
    let initial = connect_initial_agent(&options, &agent, login_only, prepare_session).await?;
    if login_only {
        initial.connection.shutdown().await;
        return Ok(0);
    }
    let socket = AbsolutePathBuf::from_absolute_path(home.socket_path())?;
    let bridge = acp_bridge::start(
        options,
        BridgeTransport::UnixSocket(socket.clone()),
        Some(initial),
        shutdown.clone(),
    )
    .await
    .context("starting the app-server bridge")?;

    let mut tui_cli = codex_tui::Cli::try_parse_from(["acpc"])?;
    tui_cli.prompt = cli.prompt.clone();
    // Sent with thread/start and used as the resume picker's cwd filter.
    tui_cli.cwd = Some(cwd.clone());
    if let Some(Command::Resume { session_id, last }) = &cli.command {
        match session_id {
            Some(id) => tui_cli.resume_session_id = Some(id.clone()),
            None if *last => tui_cli.resume_last = true,
            None => tui_cli.resume_picker = true,
        }
    }
    // The TUI builds a local exec environment from this path; acpc never
    // lets it run Codex subcommands (execution belongs to the agent).
    let arg0 = Arg0DispatchPaths {
        codex_self_exe: std::env::current_exe().ok(),
        codex_linux_sandbox_exe: None,
        main_execve_wrapper_exe: None,
    };
    codex_tui::acpc::enable();
    let exit = codex_tui::run_main(
        tui_cli,
        arg0,
        codex_config::LoaderOverrides::default(),
        Some(RemoteAppServerEndpoint::UnixSocket {
            socket_path: socket,
        }),
    )
    .await;

    shutdown.cancel();
    let _ = tokio::time::timeout(std::time::Duration::from_secs(5), bridge).await;

    let exit = exit?;
    let code = match &exit.exit_reason {
        ExitReason::Fatal(message) => {
            eprintln!("ERROR: {message}");
            1
        }
        ExitReason::UserRequested | ExitReason::TurnInterrupted => 0,
    };
    if matches!(
        exit.exit_reason,
        ExitReason::UserRequested | ExitReason::TurnInterrupted
    ) {
        let exit_info = exit.thread_id.and_then(|thread_id| {
            let thread_id = thread_id.to_string();
            let info = exit_sessions.lock().ok()?.get(&thread_id)?.clone();
            Some((thread_id, info))
        });
        if let Some((thread_id, info)) = exit_info {
            let color = std::io::stdout().is_terminal();
            for line in format_exit_lines(&info, &thread_id, color) {
                println!("{line}");
            }
        }
    }
    std::io::stdout().flush()?;
    Ok(code)
}

fn sanitize_exit_title(raw: &str) -> Option<String> {
    // Strip control characters so untrusted agent titles cannot emit terminal escapes on exit.
    let cleaned: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    (!collapsed.is_empty()).then_some(collapsed)
}

fn format_exit_lines(info: &SessionExitInfo, thread_id: &str, color: bool) -> Vec<String> {
    let title = info.title.as_deref().and_then(sanitize_exit_title);
    let mut lines = Vec::new();
    if let Some(title) = &title {
        lines.push(format!("Session: {title}"));
    }
    if info.resumable {
        let resume_cmd = format!("acpc resume -a {} {thread_id}", info.agent);
        let colored_cmd = if color {
            format!("\u{1b}[36m{resume_cmd}\u{1b}[39m")
        } else {
            resume_cmd
        };
        lines.push(format!("To continue this session, run: {colored_cmd}"));
        if let Some(title) = &title {
            let picker_cmd = format!("acpc resume -a {}", info.agent);
            let colored_picker = if color {
                format!("\u{1b}[36m{picker_cmd}\u{1b}[39m")
            } else {
                picker_cmd
            };
            lines.push(format!("Or run {colored_picker} and select \"{title}\"."));
        }
    }
    lines
}

/// Start the selected agent and its first session before the TUI takes
/// over the terminal, so startup failures and sign-in happen on a plain
/// terminal.
async fn connect_initial_agent(
    options: &BridgeOptions,
    slug: &str,
    force_login: bool,
    prepare_session: bool,
) -> anyhow::Result<ConnectedAgent> {
    let profile = options
        .agents
        .iter()
        .find(|profile| profile.slug == slug)
        .context("selected agent is not configured")?;
    eprintln!("Starting {}…", profile.name);
    let request =
        acp_client::schema::NewSessionRequest::new(options.default_cwd.as_path().to_path_buf())
            .mcp_servers(options.mcp_servers.clone());
    let connected = auth::connect_with_auth(
        profile,
        &options.client,
        options.default_cwd.as_path(),
        prepare_session.then_some(request),
        force_login,
    )
    .await?;
    Ok(ConnectedAgent {
        slug: slug.to_string(),
        connection: connected.connection,
        events: connected.events,
        prepared_session: connected
            .session
            .map(|session| (options.default_cwd.clone(), session)),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use acp_client::AgentCommand;
    use pretty_assertions::assert_eq;

    #[test]
    fn sanitize_exit_title_collapses_whitespace_and_control_chars() {
        assert_eq!(sanitize_exit_title("   \n\t\r  "), None);
        assert_eq!(
            sanitize_exit_title("  Fix\u{001b}\tauth\n bug  "),
            Some("Fix auth bug".to_string())
        );
    }

    #[test]
    fn format_exit_lines_handles_resumable_and_title_matrix() {
        let with_title_resumable = SessionExitInfo {
            agent: "claude".to_string(),
            resumable: true,
            title: Some("  Session   Title\n".to_string()),
        };
        assert_eq!(
            format_exit_lines(&with_title_resumable, "thr-1", false),
            vec![
                "Session: Session Title",
                "To continue this session, run: acpc resume -a claude thr-1",
                "Or run acpc resume -a claude and select \"Session Title\".",
            ]
        );
        assert_eq!(
            format_exit_lines(&with_title_resumable, "thr-1", true),
            vec![
                "Session: Session Title",
                "To continue this session, run: \u{1b}[36macpc resume -a claude thr-1\u{1b}[39m",
                "Or run \u{1b}[36macpc resume -a claude\u{1b}[39m and select \"Session Title\".",
            ]
        );

        let without_title_resumable = SessionExitInfo {
            agent: "codex".to_string(),
            resumable: true,
            title: Some("   ".to_string()),
        };
        assert_eq!(
            format_exit_lines(&without_title_resumable, "thr-2", false),
            vec!["To continue this session, run: acpc resume -a codex thr-2"]
        );

        let with_title_unresumable = SessionExitInfo {
            agent: "claude".to_string(),
            resumable: false,
            title: Some("Ephemeral Title".to_string()),
        };
        assert_eq!(
            format_exit_lines(&with_title_unresumable, "thr-3", false),
            vec!["Session: Ephemeral Title"]
        );

        let without_title_unresumable = SessionExitInfo {
            agent: "codex".to_string(),
            resumable: false,
            title: None,
        };
        assert!(format_exit_lines(&without_title_unresumable, "thr-4", false).is_empty());
    }

    fn sample_profile(slug: &str, fs: Option<FsOptions>, terminal: Option<bool>) -> AgentProfile {
        AgentProfile {
            slug: slug.to_string(),
            name: slug.to_string(),
            command: AgentCommand {
                command: "echo".to_string(),
                ..AgentCommand::default()
            },
            fs,
            terminal,
        }
    }

    #[test]
    fn cli_capability_flags_override_config_and_support_no_flags() {
        let config = Config {
            fs: crate::config::FsConfig::Bool(true),
            terminal: true,
            ..Config::default()
        };

        // Without CLI flags: config.toml defaults and per-agent overrides apply.
        let cli_none = Cli::try_parse_from(["acpc"]).expect("parse default");
        let mut agents = vec![sample_profile("a", None, Some(false))];
        let (fs, terminal) = resolve_capabilities(&cli_none, &config, &mut agents);
        assert_eq!(fs, FsOptions::all());
        assert!(terminal);
        assert_eq!(agents[0].terminal, Some(false));

        // `--no-fs --no-terminal` disables both global and per-agent caps.
        let cli_off =
            Cli::try_parse_from(["acpc", "--no-fs", "--no-terminal"]).expect("parse no flags");
        let mut agents = vec![sample_profile("a", Some(FsOptions::all()), Some(true))];
        let (fs, terminal) = resolve_capabilities(&cli_off, &config, &mut agents);
        assert_eq!(fs, FsOptions::none());
        assert!(!terminal);
        assert_eq!(agents[0].fs, Some(FsOptions::none()));
        assert_eq!(agents[0].terminal, Some(false));

        // `--no-fs --fs` resolves last-wins (`overrides_with`).
        let cli_on =
            Cli::try_parse_from(["acpc", "--no-fs", "--fs", "--no-terminal", "--terminal"])
                .expect("parse last-wins");
        let config_off = Config::default();
        let mut agents = vec![sample_profile("a", Some(FsOptions::none()), Some(false))];
        let (fs, terminal) = resolve_capabilities(&cli_on, &config_off, &mut agents);
        assert_eq!(fs, FsOptions::all());
        assert!(terminal);
        assert_eq!(agents[0].fs, Some(FsOptions::all()));
        assert_eq!(agents[0].terminal, Some(true));
    }
}

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(feature = "webview-probe", not(debug_assertions)))]
compile_error!("The WebView probe exists only in debug test builds.");

#[macro_use]
mod commands;
mod activity;
mod bridge;
mod links;
#[cfg(windows)]
mod pipe;
#[cfg(feature = "webview-probe")]
mod probe;

use bridge::Bridge;
use links::{Delivery, Links};
use ownmcp_control::Autostart;
use ownmcp_supervisor::{Engine, Phase, Status, Supervisor, Timing};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::{Channel, Invoke, InvokeBody, InvokeResponseBody, Request};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::PageLoadEvent;
use tauri::{AppHandle, Manager, RunEvent, State, Webview, WebviewWindow, WindowEvent, Wry};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_deep_link::DeepLinkExt;

const ENGINE: &str = if cfg!(windows) { "ownmcp-engine.exe" } else { "ownmcp-engine" };
const WINDOW: &str = "main";
const BACKGROUND: &str = "--background";
const FORWARD_DEADLINE: Duration = Duration::from_secs(5);

struct LoginItem(AppHandle);

impl Autostart for LoginItem {
    fn enabled(&self) -> Result<bool, String> {
        self.0.autolaunch().is_enabled().map_err(|error| error.to_string())
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
        let launch = self.0.autolaunch();
        if enabled { launch.enable() } else { launch.disable() }.map_err(|error| error.to_string())
    }
}

#[derive(Default)]
struct Shown(AtomicBool);

struct Background(AtomicBool);

#[derive(Default)]
struct Phases {
    next: AtomicU32,
    listeners: Mutex<HashMap<u32, Channel<String>>>,
}

impl Phases {
    fn listeners(&self) -> std::sync::MutexGuard<'_, HashMap<u32, Channel<String>>> {
        self.listeners.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn engine_program() -> PathBuf {
    let beside = std::env::current_exe()
        .ok()
        .and_then(|shell| shell.parent().map(|directory| directory.join(ENGINE)));
    match beside {
        Some(path) if path.exists() || !cfg!(debug_assertions) => path,
        _ => PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../engine/dist").join(ENGINE),
    }
}

fn label(phase: Phase) -> &'static str {
    match phase {
        Phase::Starting => "Engine starting",
        Phase::Running => "Engine running",
        Phase::Restarting => "Engine restarting",
        Phase::Stopped => "Engine stopped",
        Phase::Paused => "Engine paused",
        Phase::ShuttingDown | Phase::Ended => "Engine stopping",
    }
}

fn phase_name(phase: Phase) -> &'static str {
    match phase {
        Phase::Starting => "starting",
        Phase::Running => "running",
        Phase::Restarting => "restarting",
        Phase::Stopped => "stopped",
        Phase::Paused => "paused",
        Phase::ShuttingDown | Phase::Ended => "stopping",
    }
}

impl activity::Surface for WebviewWindow {
    fn present(&self, visible: bool) {
        let _ = if visible { self.show().and_then(|()| self.set_focus()) } else { self.hide() };
    }

    fn visible(&self) -> Option<bool> {
        self.is_visible().ok()
    }
}

fn present(app: &AppHandle, visible: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = handle.get_webview_window(WINDOW) {
            activity::turn_on_main_thread(&window, visible);
            eprintln!("window {}", if visible { "visible" } else { "hidden" });
        }
    });
}

fn show(app: &AppHandle) {
    app.state::<Background>().0.store(false, Ordering::SeqCst);
    present(app, true);
}

fn receive(app: &AppHandle, urls: impl IntoIterator<Item = String>) {
    app.state::<Background>().0.store(false, Ordering::SeqCst);
    let queued = app.state::<Links>().receive(urls);
    if !queued && app.state::<Shown>().0.load(Ordering::SeqCst) {
        present(app, true);
    }
}

#[tauri::command]
fn links(listener: Channel<Delivery>, queue: State<'_, Links>) {
    queue.listen(listener);
}

#[tauri::command]
fn links_applied(subscription: u64, number: u64, queue: State<'_, Links>) {
    queue.applied(subscription, number);
}

#[tauri::command]
fn shown(destination: String, app: AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let first = !app.state::<Shown>().0.swap(true, Ordering::SeqCst);
        let early = if first && window.is_visible().unwrap_or(true) { " while visible" } else { "" };
        if !app.state::<Background>().0.load(Ordering::SeqCst) {
            present(&app, true);
        }
        eprintln!("shown {destination}{early}");
    }
}

#[tauri::command]
fn phases(listener: Channel<String>, phases: State<'_, Phases>, supervisor: State<'_, Supervisor>) -> u32 {
    let mut listeners = phases.listeners();
    let id = phases.next.fetch_add(1, Ordering::Relaxed);
    let _ = listener.send(phase_name(supervisor.status().phase).into());
    listeners.insert(id, listener);
    id
}

#[tauri::command]
fn phases_close(id: u32, phases: State<'_, Phases>) {
    phases.listeners().remove(&id);
}

#[tauri::command]
async fn rpc_open(incoming: Channel<InvokeResponseBody>, supervisor: State<'_, Supervisor>, bridge: State<'_, Bridge>) -> Result<u32, String> {
    bridge.open(incoming, supervisor.status().endpoint).await
}

#[tauri::command]
fn rpc_send(request: Request<'_>, bridge: State<'_, Bridge>) -> Result<(), String> {
    let id = request
        .headers()
        .get("ownmcp-connection")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .ok_or("The request names no connection.")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("The request holds no bytes.".into());
    };
    if bridge.send(id, bytes.clone()) {
        Ok(())
    } else {
        Err("The connection is closed.".into())
    }
}

#[tauri::command]
fn rpc_close(id: u32, bridge: State<'_, Bridge>) {
    bridge.close(id);
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    let status = MenuItem::with_id(app, "status", label(Phase::Starting), false, None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open OwnMCP", true, None::<&str>)?;
    let restart = MenuItem::with_id(app, "restart", "Restart engine", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit OwnMCP", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status, &open, &restart, &quit])?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("OwnMCP")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show(app),
            "restart" => app.state::<Supervisor>().restart(),
            "quit" => app.exit(0),
            _ => {}
        });
    if cfg!(target_os = "macos") {
        builder = builder.icon_templated(tauri::include_image!("icons/tray/trayTemplate@2x.png"));
    } else if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    let _ = status.set_text(label(app.state::<Supervisor>().status().phase));
    app.manage(status);
    Ok(())
}

fn private(directory: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(directory)
}

#[derive(Default)]
struct Owner(Mutex<Option<std::fs::File>>);

fn own(app: &AppHandle) -> std::io::Result<()> {
    let owner = app.state::<Owner>();
    let mut held = owner.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if held.is_some() {
        return Ok(());
    }
    match claim(&app.path().app_data_dir().map_err(std::io::Error::other)?) {
        Ok(lock) => {
            app.state::<Links>().receive(std::env::args().skip(1));
            *held = Some(lock);
            Ok(())
        }
        Err(Claim::Held) => {
            eprintln!("OwnerHeld: OwnMCP already runs for this user.");
            leave(3)
        }
        Err(Claim::Failed(error)) => Err(error),
    }
}

#[derive(Debug)]
enum Claim {
    Held,
    Failed(std::io::Error),
}

fn claim(directory: &std::path::Path) -> Result<std::fs::File, Claim> {
    private(directory).map_err(Claim::Failed)?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let file = options.open(directory.join("owner.lock")).map_err(Claim::Failed)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err(Claim::Held),
        Err(std::fs::TryLockError::Error(error)) => Err(Claim::Failed(error)),
    }
}

fn supervise(app: &AppHandle) -> std::io::Result<Supervisor> {
    let log = app
        .path()
        .app_log_dir()
        .ok()
        .filter(|directory| private(directory).is_ok())
        .map(|directory| directory.join("engine.log"));
    let engine = Engine {
        program: engine_program(),
        args: vec!["daemon".into(), "--supervised".into()],
        envs: Vec::new(),
        log,
    };
    let handle = app.clone();
    let listener = Arc::new(move |status: &Status| {
        if let Some(item) = handle.try_state::<MenuItem<Wry>>() {
            let _ = item.set_text(label(status.phase));
        }
        if let Some(phases) = handle.try_state::<Phases>() {
            for listener in phases.listeners().values() {
                let _ = listener.send(phase_name(status.phase).into());
            }
        }
    });
    Supervisor::start(engine, Timing::PRODUCT, Arc::new(LoginItem(app.clone())), listener)
}

fn bundled(url: &tauri::Url) -> bool {
    let (scheme, host) = if cfg!(windows) { ("http", "tauri.localhost") } else { ("tauri", "localhost") };
    url.scheme() == scheme && url.host_str() == Some(host) && url.port().is_none() && url.username().is_empty() && url.password().is_none()
}

fn navigable(url: &tauri::Url) -> bool {
    #[cfg(feature = "webview-probe")]
    if probe::fixture(url) {
        return true;
    }
    bundled(url)
}

fn release(webview: &Webview) {
    let phases = webview.state::<Phases>().listeners().drain().count();
    let connections = webview.state::<Bridge>().retire();
    let links = webview.state::<Links>().release();
    reported(phases, connections, links);
}

macro_rules! handler {
    ($($command:ident),*) => {
        tauri::generate_handler![$($command),*]
    };
}

fn opening(command: &str, payload: &InvokeBody) -> Option<u32> {
    let InvokeBody::Json(payload) = payload else {
        return None;
    };
    (command == "rpc_open")
        .then(|| payload.get("incoming")?.as_str()?.strip_prefix("__CHANNEL__:")?.parse().ok())
        .flatten()
}

fn admitting<R: tauri::Runtime>(handler: impl Fn(Invoke<R>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if let Some(channel) = opening(invoke.message.command(), invoke.message.payload())
            && !invoke.message.webview_ref().state::<Bridge>().admit(channel)
        {
            invoke.resolver.reject("The connection is already opening.");
            return true;
        }
        handler(invoke)
    }
}

#[cfg(feature = "webview-probe")]
fn probed(handler: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    probe::counted(handler)
}

#[cfg(not(feature = "webview-probe"))]
fn probed(handler: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    handler
}

#[cfg(feature = "webview-probe")]
fn reported(phases: usize, connections: usize, links: bool) {
    eprintln!("released phases {phases} connections {connections} links {}", u8::from(links));
}

#[cfg(not(feature = "webview-probe"))]
fn reported(_: usize, _: usize, _: bool) {}

fn leave(code: i32) -> ! {
    #[cfg(unix)]
    unsafe {
        libc::_exit(code)
    }
    #[cfg(not(unix))]
    std::process::exit(code)
}

fn bound(answered: Receiver<()>) {
    if answered.recv_timeout(FORWARD_DEADLINE) == Err(RecvTimeoutError::Timeout) {
        let _ = writeln!(
            std::io::stderr(),
            "ForwardFailed: the running instance did not answer within {FORWARD_DEADLINE:?}, the link may not have arrived."
        );
        leave(4)
    }
}

fn main() {
    let (answered, answer) = channel();
    let builder = tauri::Builder::default();
    #[cfg(feature = "webview-probe")]
    let builder = builder.plugin(probe::plugin());
    let app = builder
        .plugin(
            tauri::plugin::Builder::<Wry, ()>::new("forward-deadline")
                .setup(move |_, _| {
                    std::thread::spawn(move || bound(answer));
                    Ok(())
                })
                .build(),
        )
        .plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if let Err(error) = own(app) {
                eprintln!("the desktop app cannot start: {error}");
                leave(1)
            }
            if !args.iter().any(|argument| argument == BACKGROUND) {
                receive(app, args.into_iter().skip(1));
            }
        }))
        .plugin(
            tauri::plugin::Builder::<Wry, ()>::new("owner")
                .setup(move |app, _| {
                    drop(answered);
                    Ok(own(app)?)
                })
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![BACKGROUND])))
        .plugin(
            tauri::plugin::Builder::<Wry, ()>::new("bundled-navigation")
                .on_navigation(|_, url| navigable(url))
                .build(),
        )
        .manage(Owner::default())
        .manage(Links::default())
        .manage(Shown::default())
        .manage(Phases::default())
        .manage(Bridge::default())
        .manage(Background(AtomicBool::new(std::env::args().any(|argument| argument == BACKGROUND))))
        .invoke_handler(probed(admitting(with_commands!(handler))))
        .on_page_load(|webview, payload| {
            if webview.label() == WINDOW && payload.event() == PageLoadEvent::Started {
                release(webview);
            }
        })
        .setup(|app| {
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            app.manage(supervise(app.handle())?);
            tray(app.handle())?;
            let handle = app.handle().clone();
            app.deep_link()
                .on_open_url(move |event| receive(&handle, event.urls().into_iter().map(|url| url.to_string())));
            if cfg!(target_os = "macos")
                && let Some(urls) = app.deep_link().get_current()?
            {
                app.state::<Links>().receive(urls.iter().map(ToString::to_string));
            }
            present(app.handle(), false);
            eprintln!("started");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                present(window.app_handle(), false);
            }
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(tauri::Error::PluginInitialization(plugin, message)) if plugin == "single-instance" => {
            eprintln!("ForwardFailed: {message}");
            leave(4)
        }
        Err(error) => panic!("the desktop app cannot start: {error}"),
    };
    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, code: None, .. } => api.prevent_exit(),
        RunEvent::Exit => app.state::<Supervisor>().shutdown(),
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use tauri::ipc::{CallbackFn, InvokeBody, Origin};
    use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
    use tauri::webview::InvokeRequest;
    use tauri::{App, Manager, WebviewWindow, WebviewWindowBuilder, Wry};

    const LOCAL: &str = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };

    macro_rules! names {
        ($($command:ident),*) => {
            &[$(stringify!($command)),*]
        };
    }

    const COMMANDS: &[&str] = with_commands!(names);

    fn webview(app: &App<MockRuntime>, label: &str) -> WebviewWindow<MockRuntime> {
        app.get_webview_window(label)
            .unwrap_or_else(|| WebviewWindowBuilder::new(app, label, Default::default()).build().expect("a webview"))
    }

    fn reached(webview: &WebviewWindow<MockRuntime>, url: &str, command: &str) -> bool {
        let request = InvokeRequest {
            cmd: command.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: url.parse().expect("a URL"),
            body: InvokeBody::default(),
            headers: Default::default(),
            invoke_key: INVOKE_KEY.into(),
        };
        get_ipc_response(webview, request).is_ok()
    }

    #[cfg(unix)]
    #[test]
    fn an_rpc_open_admission_before_a_page_load_leaves_no_connection() {
        let path = std::env::temp_dir().join(format!("ownmcp-admission-{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let _listener = std::os::unix::net::UnixListener::bind(&path).expect("a listener");
        let app = mock_builder()
            .manage(crate::Bridge::default())
            .invoke_handler(crate::admitting(|invoke| {
                invoke.resolver.resolve(());
                true
            }))
            .build(tauri::generate_context!(test = true))
            .expect("the app builds");
        let main = webview(&app, crate::WINDOW);
        let bridge = app.state::<crate::Bridge>();
        let admitted = |channel: &str| {
            let request = InvokeRequest {
                cmd: "rpc_open".into(),
                callback: CallbackFn(0),
                error: CallbackFn(1),
                url: LOCAL.parse().expect("a URL"),
                body: InvokeBody::Json(serde_json::json!({ "incoming": channel })),
                headers: Default::default(),
                invoke_key: INVOKE_KEY.into(),
            };
            get_ipc_response(&main, request).is_ok()
        };
        let opened = |channel: &str| {
            let incoming = channel
                .parse::<tauri::ipc::JavaScriptChannelId>()
                .expect("a channel id")
                .channel_on(main.as_ref().clone());
            tauri::async_runtime::block_on(bridge.open(incoming, Some(path.to_string_lossy().into_owned()))).map(|_| ())
        };
        let reloaded = Err("The view loaded another page.".to_owned());
        assert_eq!((admitted("__CHANNEL__:7"), opened("__CHANNEL__:7")), (true, Ok(())));
        let old = admitted("__CHANNEL__:8");
        bridge.retire();
        assert_eq!((old, opened("__CHANNEL__:8")), (true, reloaded.clone()));
        let old = admitted("__CHANNEL__:9");
        bridge.retire();
        assert_eq!((old, admitted("__CHANNEL__:9"), opened("__CHANNEL__:9")), (true, false, reloaded));
    }

    #[cfg(unix)]
    #[test]
    fn the_log_directory_and_each_directory_created_for_it_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let base = std::env::temp_dir().join(format!("ownmcp-private-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("a base directory");
        let logs = base.join("data/dev.ownmcp.desktop/logs");
        crate::private(&logs).expect("the log directory");
        let modes: Vec<u32> = [base.join("data"), base.join("data/dev.ownmcp.desktop"), logs]
            .iter()
            .map(|directory| std::fs::metadata(directory).expect("a directory").permissions().mode() & 0o777)
            .collect();
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!(modes, [0o700, 0o700, 0o700]);
    }

    #[test]
    fn a_second_claim_is_held_until_the_owner_lets_go() {
        let directory = std::env::temp_dir().join(format!("ownmcp-owner-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&directory);
        let owner = crate::claim(&directory).expect("the first claim");
        let second = crate::claim(&directory).map(|_| ());
        drop(owner);
        let third = crate::claim(&directory).map(|_| ());
        let _ = std::fs::remove_dir_all(&directory);
        assert!(matches!(second, Err(crate::Claim::Held)), "the second claim was {second:?}");
        assert!(third.is_ok(), "the claim after the owner was {third:?}");
    }

    #[test]
    fn a_call_reaches_a_handler_only_from_the_bundled_main_webview() {
        let app = mock_builder()
            .invoke_handler(|invoke| {
                invoke.resolver.resolve("reached");
                true
            })
            .build(tauri::generate_context!(test = true))
            .expect("the app builds");
        let main = webview(&app, crate::WINDOW);
        let sibling = webview(&app, "sibling");
        let reach: Vec<(&str, bool, bool, bool)> = COMMANDS
            .iter()
            .map(|command| {
                (
                    *command,
                    reached(&main, LOCAL, command),
                    reached(&sibling, LOCAL, command),
                    reached(&main, "https://example.com", command),
                )
            })
            .collect();
        let expected: Vec<(&str, bool, bool, bool)> = COMMANDS.iter().map(|command| (*command, true, false, false)).collect();
        assert_eq!(reach, expected);
    }

    fn granted(command: &str, webview: &str, origin: &Origin) -> bool {
        let mut context: tauri::Context<Wry> = tauri::generate_context!(test = true);
        context
            .runtime_authority_mut()
            .resolve_access(command, crate::WINDOW, webview, origin)
            .is_some()
    }

    #[test]
    fn only_the_bundled_main_webview_reaches_the_registered_commands() {
        let remote = Origin::Remote {
            url: "https://example.com".parse().expect("a URL"),
        };
        let reach: Vec<(&str, bool, bool, bool)> = COMMANDS
            .iter()
            .map(|command| {
                (
                    *command,
                    granted(command, crate::WINDOW, &Origin::Local),
                    granted(command, "sibling", &Origin::Local),
                    granted(command, crate::WINDOW, &remote),
                )
            })
            .collect();
        let expected: Vec<(&str, bool, bool, bool)> = COMMANDS.iter().map(|command| (*command, true, false, false)).collect();
        assert_eq!(reach, expected);
    }

    #[test]
    fn the_bundled_document_loads_no_frame() {
        let context: tauri::Context<Wry> = tauri::generate_context!(test = true);
        let policy = context.config().app.security.csp.as_ref().map(ToString::to_string).unwrap_or_default();
        assert!(policy.split(';').any(|directive| directive.trim() == "frame-src 'none'"), "{policy}");
    }

    #[test]
    fn the_main_webview_navigates_only_within_the_bundled_document() {
        let urls = [
            format!("{LOCAL}/"),
            format!("{LOCAL}/assistants/default"),
            "https://example.com/".to_string(),
            "http://localhost:1420/".to_string(),
            format!("{}:8080/", LOCAL),
            "data:text/html,<p>x</p>".to_string(),
            "file:///etc/hosts".to_string(),
            LOCAL.replace("://", "://:secret@"),
        ];
        let allowed: Vec<bool> = urls.iter().map(|url| crate::bundled(&url.parse().expect("a URL"))).collect();
        assert_eq!(allowed, [true, true, false, false, false, false, false, false]);
    }

    #[test]
    fn the_capability_grants_exactly_the_registered_commands() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/main.json")).expect("the capability");
        let mut granted: Vec<String> = capability["permissions"]
            .as_array()
            .expect("the permissions")
            .iter()
            .map(|permission| permission.as_str().map_or_else(|| permission.to_string(), str::to_string))
            .collect();
        let mut registered: Vec<String> = COMMANDS.iter().map(|command| format!("allow-{}", command.replace('_', "-"))).collect();
        granted.sort();
        registered.sort();
        assert_eq!(granted, registered);
    }

    #[test]
    fn the_main_webview_reaches_no_command_outside_the_inventory() {
        let outside = [
            "plugin:window|show",
            "plugin:event|listen",
            "plugin:deep-link|get_current",
            "plugin:autostart|enable",
            "quit",
        ];
        let reached: Vec<&str> = outside.into_iter().filter(|command| granted(command, crate::WINDOW, &Origin::Local)).collect();
        assert_eq!(reached, Vec::<&str>::new());
    }
}

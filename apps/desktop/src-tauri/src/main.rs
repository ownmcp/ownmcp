#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(all(feature = "webview-probe", not(debug_assertions)))]
compile_error!("The WebView probe exists only in debug test builds.");

#[macro_use]
mod commands;
#[cfg(target_os = "linux")]
mod accessibility;
mod activity;
mod automatic;
mod bridge;
#[cfg(windows)]
mod browsers;
#[cfg(target_os = "macos")]
mod center;
mod claude;
mod comeback;
#[cfg(feature = "update-drill")]
mod drill;
#[cfg(windows)]
mod explorer;
mod folder;
mod idle;
#[cfg(windows)]
mod instance;
mod links;
mod need;
#[cfg(target_os = "linux")]
mod notice;
#[cfg(windows)]
mod pipe;
#[cfg(feature = "webview-probe")]
mod probe;
mod registry;
mod releases;
#[cfg(windows)]
mod toast;
mod update;
mod updating;

use automatic::Automatic;
use bridge::Bridge;
#[cfg(target_os = "macos")]
use center::ask;
use comeback::Comeback;
use idle::Idle;
use links::{Delivery, Links, Place};
use ownmcp_control::generated::{AccountInNeed, AssistantArrivedParams, FolderOpenResultResult, RegistryState};
use ownmcp_control::{Arrivals, Autostart, Folders, Needs, Registry, UpdateSetting, Work};
use ownmcp_supervisor::{Engine, Phase, RestartRefused, Retirement, Status, Supervisor, Timing};
use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
#[cfg(not(target_os = "linux"))]
use tauri::image::Image;
use tauri::ipc::{Channel, Invoke, InvokeBody, InvokeResponseBody, Request};
#[cfg(not(target_os = "linux"))]
use tauri::menu::IconMenuItem;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::webview::PageLoadEvent;
use tauri::{App, AppHandle, Manager, RunEvent, State, Webview, WebviewWindow, WebviewWindowBuilder, WindowEvent, Wry};
use tauri_plugin_autostart::{AutoLaunchManager, ManagerExt};
use tauri_plugin_deep_link::DeepLinkExt;

const ENGINE: &str = if cfg!(windows) { "ownmcp-engine.exe" } else { "ownmcp-engine" };
const WINDOW: &str = "main";
#[cfg(target_os = "macos")]
const TRAY: Image<'static> = tauri::include_image!("icons/tray/trayTemplate@2x.png");
const BACKGROUND: &str = "--background";
const BY_ASSISTANT: &str = "--by-assistant";
const FORWARD_DEADLINE: Duration = Duration::from_secs(5);
const CANNOT_START: &str = "OwnMCP cannot start";
const NO_ANSWER: &str = "OwnMCP does not respond. Restart your device, then open OwnMCP again.";
const TELL: &str = "--tell";
const REASON: &str = "OWNMCP_REASON";
#[cfg(not(target_os = "macos"))]
const STARTED_AGAIN: &str = "OWNMCP_STARTED_AGAIN";
#[cfg(windows)]
const WINDOW_WITHIN: Duration = Duration::from_secs(60);

struct Shell {
    app: AppHandle,
    recipes: registry::Recipes,
    automatic: Arc<Automatic>,
    idle: Arc<Idle>,
}

impl Autostart for Shell {
    fn enabled(&self) -> Result<bool, String> {
        self.app.autolaunch().is_enabled().map_err(|error| error.to_string())
    }

    fn set(&self, enabled: bool) -> Result<(), String> {
        set_autostart(&self.app.autolaunch(), enabled)
    }
}

impl Registry for Shell {
    fn state(&self) -> RegistryState {
        self.recipes.state()
    }

    fn refresh(&self) {
        self.recipes.refresh();
    }
}

impl Needs for Shell {
    fn need(&self, accounts: Vec<AccountInNeed>, connected: bool) {
        take_needs(&self.app, accounts, connected);
    }
}

impl UpdateSetting for Shell {
    fn updates(&self) -> bool {
        self.automatic.is_on()
    }

    fn set_updates(&self, enabled: bool) -> Result<(), String> {
        self.automatic.set(enabled).map_err(|error| error.to_string())
    }
}

impl Work for Shell {
    fn busy(&self, busy: bool) {
        self.idle.hear(busy, Instant::now());
    }
}

impl Arrivals for Shell {
    fn arrived(&self, assistant: AssistantArrivedParams) -> bool {
        take_arrival(&self.app, assistant)
    }
}

impl Folders for Shell {
    fn open_folder(&self, folder: String, answer: Box<dyn FnOnce(FolderOpenResultResult) + Send>) {
        self.app.state::<folder::Folders>().open(folder.into(), answer);
    }
}

struct Notices(Sender<need::Change>);

fn take_arrival(app: &AppHandle, assistant: AssistantArrivedParams) -> bool {
    app.try_state::<Notices>()
        .is_some_and(|notices| notices.0.send(need::Change::arrival(assistant)).is_ok())
}

#[cfg(target_os = "linux")]
fn take_notices_back(app: &AppHandle) {
    let Some(notices) = app.try_state::<Notices>() else {
        return;
    };
    let (done, ended) = std::sync::mpsc::channel();
    let mut last = app.state::<need::Held>().replace(Vec::new(), true);
    last.done = Some(done);
    if notices.0.send(last).is_ok() {
        let _ = ended.recv_timeout(Duration::from_secs(1));
    }
}

#[cfg(not(target_os = "macos"))]
const fn ask() {}

fn take_needs(app: &AppHandle, accounts: Vec<AccountInNeed>, connected: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let in_front = handle.get_webview_window(WINDOW).is_some_and(|window| {
            need::is_in_front(
                window.is_visible().unwrap_or(false),
                window.is_minimized().unwrap_or(false),
                window.is_focused().unwrap_or(false),
            )
        });
        eprintln!("accounts in need {}", accounts.len());
        let change = handle.state::<need::Held>().replace(accounts, in_front);
        apply(&handle);
        if change.moved
            && let Some(phases) = handle.try_state::<Phases>()
        {
            phases.watched().tell();
        }
        if let Some(notices) = handle.try_state::<Notices>() {
            let _ = notices.0.send(change);
        }
        if handle.state::<need::Question>().hear(connected, in_front) {
            ask();
        }
    });
}

fn set_autostart(launch: &AutoLaunchManager, enabled: bool) -> Result<(), String> {
    if enabled { launch.enable() } else { launch.disable() }.map_err(|error| {
        if enabled {
            let _ = launch.disable();
        }
        error.to_string()
    })
}

#[derive(Default)]
struct Shown(AtomicBool);

struct Background(AtomicBool);

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize)]
struct Snapshot {
    phase: &'static str,
    since: u64,
    episode: u32,
    version: String,
}

impl Snapshot {
    fn advanced(&self, phase: Phase, stops: u32, now: u64) -> Snapshot {
        let phase = phase_name(phase);
        Snapshot {
            phase,
            since: if phase == self.phase { self.since } else { now },
            episode: stops,
            version: self.version.clone(),
        }
    }
}

struct Watched {
    snapshot: Snapshot,
    listeners: HashMap<u32, Channel<Snapshot>>,
}

impl Watched {
    fn tell(&self) {
        for listener in self.listeners.values() {
            let _ = listener.send(self.snapshot.clone());
        }
    }
}

struct Phases {
    next: AtomicU32,
    watched: Mutex<Watched>,
}

impl Phases {
    fn new(version: String) -> Phases {
        Phases {
            next: AtomicU32::new(0),
            watched: Mutex::new(Watched {
                snapshot: Snapshot {
                    phase: phase_name(Phase::Starting),
                    since: now_millis(),
                    episode: 0,
                    version,
                },
                listeners: HashMap::new(),
            }),
        }
    }

    fn watched(&self) -> std::sync::MutexGuard<'_, Watched> {
        self.watched.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn subscribe(&self, listener: Channel<Snapshot>) -> u32 {
        let mut watched = self.watched();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let _ = listener.send(watched.snapshot.clone());
        watched.listeners.insert(id, listener);
        id
    }

    fn observe(&self, status: &Status) {
        let mut watched = self.watched();
        let next = watched.snapshot.advanced(status.phase, status.stops, now_millis());
        if next != watched.snapshot {
            watched.snapshot = next;
            watched.tell();
        }
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Attempt {
    generation: u64,
    deadline: Instant,
    done: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Check {
    Focus,
    Wait,
    Stop,
}

fn check(attempt: Option<Attempt>, started: u64, current: u64, now: Instant, visible: bool, minimized: bool) -> Check {
    match attempt {
        Some(attempt) if attempt.generation == started && started == current && !attempt.done && now < attempt.deadline => {
            if visible && !minimized {
                Check::Focus
            } else {
                Check::Wait
            }
        }
        _ => Check::Stop,
    }
}

const FOCUS_WITHIN: Duration = Duration::from_secs(2);

#[derive(Default)]
struct Presence {
    generation: AtomicU64,
    attempt: Mutex<Option<Attempt>>,
    #[cfg(target_os = "linux")]
    press: PressToken,
}

impl Presence {
    fn attempt(&self) -> std::sync::MutexGuard<'_, Option<Attempt>> {
        self.attempt.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

#[cfg(target_os = "linux")]
#[derive(Default)]
struct PressToken(Mutex<Option<(String, Instant)>>);

#[cfg(target_os = "linux")]
impl PressToken {
    fn held(&self) -> std::sync::MutexGuard<'_, Option<(String, Instant)>> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn hold(&self, token: Option<String>, now: Instant) {
        *self.held() = token.map(|token| (token, now));
    }

    fn take(&self, now: Instant) -> Option<String> {
        let held = self.held().take();
        held.and_then(|(token, pressed)| (now.duration_since(pressed) < LINK_WITHIN + FOCUS_WITHIN).then_some(token))
    }
}

#[cfg(target_os = "linux")]
fn forget_the_press(app: &AppHandle) {
    app.state::<Presence>().press.hold(None, Instant::now());
}

#[cfg(not(target_os = "linux"))]
const fn forget_the_press(_: &AppHandle) {}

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
        Phase::Stopped => "The engine stopped",
        Phase::Paused => "Engine paused",
        Phase::ShuttingDown | Phase::Ended => "Closing OwnMCP",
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

#[cfg(windows)]
fn present_page(window: &WebviewWindow, visible: bool) {
    if std::env::var("OWNMCP_SIGHT").is_ok_and(|variant| variant == "today") {
        return;
    }
    let page: &tauri::Webview = window.as_ref();
    if visible {
        let _ = page.show();
    } else if window.is_visible().unwrap_or(false) {
        let _ = page.hide();
    }
}

#[cfg(windows)]
fn page_follows_minimizing(window: &tauri::Window) {
    static MINIMIZED: AtomicBool = AtomicBool::new(false);
    let minimized = window.is_minimized().unwrap_or(false);
    if MINIMIZED.swap(minimized, Ordering::SeqCst) == minimized {
        return;
    }
    if let Some(window) = window.app_handle().get_webview_window(WINDOW) {
        present_page(&window, !minimized);
    }
}

impl activity::Surface for WebviewWindow {
    fn present(&self, visible: bool) {
        #[cfg(windows)]
        present_page(self, visible);
        let _ = if visible { self.show() } else { self.hide() };
    }

    fn visible(&self) -> Option<bool> {
        self.is_visible().ok()
    }
}

#[cfg(target_os = "macos")]
fn menu_tracking() -> bool {
    objc2_foundation::NSRunLoop::currentRunLoop()
        .currentMode()
        .is_some_and(|mode| &*mode == unsafe { objc2_app_kit::NSEventTrackingRunLoopMode })
}

#[cfg(target_os = "macos")]
fn after_menu_tracking(run: impl Fn() + Send + 'static) {
    let modes = objc2_foundation::NSArray::from_slice(&[unsafe { objc2_foundation::NSDefaultRunLoopMode }]);
    let block = block2::RcBlock::new(run);
    unsafe { objc2_foundation::NSRunLoop::mainRunLoop().performInModes_block(&modes, &block) };
}

fn present(app: &AppHandle, visible: bool) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        #[cfg(target_os = "macos")]
        if visible && menu_tracking() {
            after_menu_tracking(move || present(&handle, true));
            return;
        }
        if let Some(window) = handle.get_webview_window(WINDOW) {
            let generation = handle.state::<Presence>().generation.fetch_add(1, Ordering::SeqCst) + 1;
            if visible && window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            activity::turn_on_main_thread(&window, visible);
            eprintln!("window {}", if visible { "visible" } else { "hidden" });
            if visible {
                focus(&handle, generation);
            }
        }
    });
}

fn focus(app: &AppHandle, generation: u64) {
    *app.state::<Presence>().attempt() = Some(Attempt {
        generation,
        deadline: Instant::now() + FOCUS_WITHIN,
        done: false,
    });
    if attempt_focus(app, generation) != Check::Wait {
        return;
    }
    let handle = app.clone();
    std::thread::spawn(move || {
        loop {
            let (answer, answered) = channel();
            let main = handle.clone();
            if handle.run_on_main_thread(move || drop(answer.send(attempt_focus(&main, generation)))).is_err() {
                return;
            }
            match answered.recv_timeout(Duration::from_millis(100)) {
                Ok(Check::Wait) => std::thread::sleep(Duration::from_millis(25)),
                _ => return,
            }
        }
    });
}

fn is_open(app: &AppHandle) -> bool {
    !app.state::<Background>().0.load(Ordering::SeqCst)
}

fn attempt_focus(app: &AppHandle, started: u64) -> Check {
    let Some(window) = app.get_webview_window(WINDOW) else {
        return Check::Stop;
    };
    let presence = app.state::<Presence>();
    let mut attempt = presence.attempt();
    let minimized = window.is_minimized().unwrap_or(false);
    let decision = check(
        *attempt,
        started,
        presence.generation.load(Ordering::SeqCst),
        Instant::now(),
        window.is_visible().unwrap_or(false),
        minimized,
    );
    #[cfg(target_os = "macos")]
    let decision = if decision == Check::Focus && menu_tracking() { Check::Wait } else { decision };
    if decision == Check::Wait && minimized {
        let _ = window.unminimize();
    }
    if decision == Check::Focus {
        #[cfg(target_os = "linux")]
        if let Some(token) = presence.press.take(Instant::now())
            && let Ok(window) = window.gtk_window()
            && let Some(window) = gtk::prelude::WidgetExt::window(&window)
        {
            window.set_startup_id(&token);
        }
        let _ = window.set_focus();
        if let Some(attempt) = attempt.as_mut() {
            attempt.done = true;
        }
    }
    decision
}

const LINK_WITHIN: Duration = Duration::from_secs(3);

fn still_waits(started: u64, current: u64, background: bool) -> bool {
    started == current && !background
}

fn present_without_the_link(app: &AppHandle) {
    let started = app.state::<Presence>().generation.load(Ordering::SeqCst);
    let handle = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(LINK_WITHIN);
        let app = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            app.state::<Shown>().0.store(true, Ordering::SeqCst);
            let current = app.state::<Presence>().generation.load(Ordering::SeqCst);
            if still_waits(started, current, app.state::<Background>().0.load(Ordering::SeqCst)) {
                present(&app, true);
            }
        });
    });
}

fn show(app: &AppHandle) {
    forget_the_press(app);
    app.state::<Closing>().opened(|| ());
    app.state::<Background>().0.store(false, Ordering::SeqCst);
    if app.state::<Shown>().0.load(Ordering::SeqCst) {
        present(app, true);
    }
}

fn place(phase: Phase) -> Place {
    match phase {
        Phase::Stopped => Place::Settings,
        Phase::Starting | Phase::Running | Phase::Restarting | Phase::Paused | Phase::ShuttingDown | Phase::Ended => Place::Default,
    }
}

fn presents_without_the_place(queued: bool, rendered: bool) -> bool {
    !queued && rendered
}

fn bring(app: &AppHandle, queued: bool) {
    let rendered = app.state::<Shown>().0.load(Ordering::SeqCst);
    if presents_without_the_place(queued, rendered) {
        present(app, true);
    } else if rendered {
        present_without_the_link(app);
    }
}

fn go_to(app: &AppHandle, place: Place) {
    forget_the_press(app);
    app.state::<Background>().0.store(false, Ordering::SeqCst);
    let queued = app.state::<Links>().place(place);
    bring(app, queued);
}

fn receive(app: &AppHandle, urls: impl IntoIterator<Item = String>) {
    forget_the_press(app);
    open_links(app, urls);
}

fn open_links(app: &AppHandle, urls: impl IntoIterator<Item = String>) {
    app.state::<Background>().0.store(false, Ordering::SeqCst);
    let (queued, closing) = app.state::<Closing>().opened(|| app.state::<Links>().receive(urls));
    bring(app, queued && !closing);
}

#[tauri::command]
fn links(listener: Channel<Delivery>, app: AppHandle, queue: State<'_, Links>) {
    queue.listen(listener);
    if !app.state::<Shown>().0.load(Ordering::SeqCst) {
        present_without_the_link(&app);
    }
}

#[tauri::command]
fn links_applied(subscription: u64, number: u64, queue: State<'_, Links>) {
    queue.applied(subscription, number);
}

fn without_link_values(destination: &str) -> &str {
    #[cfg(feature = "webview-probe")]
    if ["probe ", "gate "].iter().any(|report| destination.starts_with(report)) {
        return destination;
    }
    destination.split(['?', '#']).next().unwrap_or_default()
}

#[tauri::command]
fn shown(destination: String, app: AppHandle) {
    if let Some(window) = app.get_webview_window(WINDOW) {
        let first = !app.state::<Shown>().0.swap(true, Ordering::SeqCst);
        let early = if first && window.is_visible().unwrap_or(true) { " while visible" } else { "" };
        if !app.state::<Background>().0.load(Ordering::SeqCst) {
            present(&app, true);
        }
        eprintln!("shown {}{early}", without_link_values(&destination));
    }
}

#[tauri::command]
async fn device_name() -> String {
    tauri::async_runtime::spawn_blocking(device_label).await.ok().flatten().unwrap_or_default()
}

#[cfg(target_os = "macos")]
fn device_label() -> Option<String> {
    let output = std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]).output().ok()?;
    let name = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    (output.status.success() && !name.is_empty()).then_some(name)
}

#[cfg(windows)]
fn device_label() -> Option<String> {
    std::env::var("COMPUTERNAME").ok().filter(|name| !name.is_empty())
}

#[cfg(target_os = "linux")]
fn device_label() -> Option<String> {
    let pretty = std::fs::read_to_string("/etc/machine-info").ok().and_then(|info| {
        info.lines()
            .find_map(|line| line.strip_prefix("PRETTY_HOSTNAME=").map(|value| value.trim_matches('"').to_owned()))
    });
    pretty
        .or_else(|| std::fs::read_to_string("/proc/sys/kernel/hostname").ok().map(|name| name.trim().to_owned()))
        .filter(|name| !name.is_empty())
}

#[tauri::command]
fn phases(listener: Channel<Snapshot>, phases: State<'_, Phases>) -> u32 {
    phases.subscribe(listener)
}

#[tauri::command]
fn phases_close(id: u32, phases: State<'_, Phases>) {
    phases.watched().listeners.remove(&id);
}

#[derive(Debug, PartialEq, Eq, serde::Serialize)]
struct Refusal {
    refused: &'static str,
}

impl From<RestartRefused> for Refusal {
    fn from(refused: RestartRefused) -> Refusal {
        Refusal {
            refused: match refused {
                RestartRefused::NotStopped => "not_stopped",
                RestartRefused::Unanswered => "unanswered",
            },
        }
    }
}

#[tauri::command]
fn updates(listener: Channel<updating::Seen>, updating: State<'_, update::Shell>) -> u32 {
    updating.subscribe(listener)
}

#[tauri::command]
fn updates_close(id: u32, updating: State<'_, update::Shell>) {
    updating.close(id);
}

#[tauri::command]
async fn update_install(updating: State<'_, update::Shell>) -> Result<(), ()> {
    updating.install().await;
    Ok(())
}

#[tauri::command]
async fn update_retry(updating: State<'_, update::Shell>) -> Result<(), ()> {
    updating.retry().await;
    Ok(())
}

#[tauri::command]
async fn restart(episode: u32, supervisor: State<'_, Supervisor>) -> Result<(), Refusal> {
    let supervisor = supervisor.inner().clone();
    tauri::async_runtime::spawn_blocking(move || supervisor.restart_stopped(episode))
        .await
        .unwrap_or(Err(RestartRefused::Unanswered))
        .map_err(Refusal::from)
}

#[tauri::command]
async fn rpc_open(incoming: Channel<InvokeResponseBody>, supervisor: State<'_, Supervisor>, bridge: State<'_, Bridge>) -> Result<u32, String> {
    let Status { engine, endpoint, key, .. } = supervisor.status();
    let proof = engine.zip(key).map(|(engine, key)| bridge::Proof { engine, key });
    bridge.open(incoming, endpoint, proof).await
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

struct Front(Box<dyn Fn(u32) + Send + Sync>);

#[cfg(windows)]
fn may_come_to_front(process: u32) {
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(process) };
}

#[cfg(not(windows))]
fn may_come_to_front(_: u32) {}

#[tauri::command]
fn engine_front(bridge: State<'_, Bridge>, front: State<'_, Front>) {
    bridge.allow_front(&front.0);
}

async fn handed(app: AppHandle, hand: fn(&claude::Folders) -> bool) -> bool {
    let paths = app.path();
    let engine = if cfg!(windows) { paths.app_local_data_dir() } else { paths.app_data_dir() };
    let (Ok(engine), Ok(local)) = (engine, paths.local_data_dir()) else {
        return false;
    };
    tauri::async_runtime::spawn_blocking(move || hand(&claude::Folders { engine, local }))
        .await
        .unwrap_or(false)
}

#[tauri::command]
async fn claude_open(app: AppHandle) -> bool {
    handed(app, claude::open).await
}

#[tauri::command]
async fn claude_show(app: AppHandle) -> bool {
    handed(app, claude::show).await
}

#[cfg(target_os = "linux")]
struct Tray(MenuItem<Wry>);

#[cfg(not(target_os = "linux"))]
struct Tray(IconMenuItem<Wry>);

#[cfg(not(target_os = "linux"))]
fn dot(phase: Phase) -> Image<'static> {
    let png: &[u8] = match (phase, cfg!(target_os = "macos")) {
        (Phase::Running, true) => include_bytes!("../icons/tray/dot-running@2x.png"),
        (Phase::Running, false) => include_bytes!("../icons/tray/dot-running.png"),
        (Phase::Stopped, true) => include_bytes!("../icons/tray/dot-stopped@2x.png"),
        (Phase::Stopped, false) => include_bytes!("../icons/tray/dot-stopped.png"),
        (_, true) => include_bytes!("../icons/tray/dot-waiting@2x.png"),
        (_, false) => include_bytes!("../icons/tray/dot-waiting.png"),
    };
    let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().expect("a PNG dot");
    let mut rgba = vec![0; reader.output_buffer_size().expect("a dot size")];
    let frame = reader.next_frame(&mut rgba).expect("a decoded dot");
    Image::new_owned(rgba, frame.width, frame.height)
}

fn names_the_need(phase: Phase) -> bool {
    phase == Phase::Running
}

fn apply(app: &AppHandle) {
    let (Some(tray), Some(supervisor)) = (app.try_state::<Tray>(), app.try_state::<Supervisor>()) else {
        return;
    };
    let phase = supervisor.status().phase;
    let need = app.state::<need::Held>().menu_text();
    let is_marked = phase == Phase::Stopped || need.is_some();
    let need = need.filter(|_| names_the_need(phase));
    #[cfg(not(target_os = "linux"))]
    let _ = tray.0.set_icon(Some(dot(if need.is_some() { Phase::Stopped } else { phase })));
    let _ = tray.0.set_text(need.as_deref().unwrap_or(label(phase)));
    mark(app, is_marked);
}

#[cfg(not(target_os = "macos"))]
fn mark(app: &AppHandle, stopped: bool) {
    static MARKED: AtomicBool = AtomicBool::new(false);
    let Some(tray) = app.tray_by_id("main") else {
        return;
    };
    if MARKED.load(Ordering::SeqCst) == stopped {
        return;
    }
    let icon = if stopped {
        Some(tauri::include_image!("icons/tray/app-stopped.png"))
    } else {
        app.default_window_icon().cloned()
    };
    if tray.set_icon(icon).is_ok() {
        MARKED.store(stopped, Ordering::SeqCst);
    }
}

#[cfg(target_os = "macos")]
fn mark(app: &AppHandle, stopped: bool) {
    use objc2::MainThreadMarker;
    use objc2::rc::Retained;
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_core_graphics::CGColor;
    use objc2_quartz_core::CALayer;
    const DOT: f64 = 7.0;
    thread_local! {
        static MARK: std::cell::OnceCell<Retained<CALayer>> = const { std::cell::OnceCell::new() };
    }
    static MARKED: AtomicBool = AtomicBool::new(false);
    let Some(tray) = app.tray_by_id("main") else {
        return;
    };
    if MARKED.load(Ordering::SeqCst) != stopped {
        let icon = if stopped {
            tauri::include_image!("icons/tray/trayTemplate-marked@2x.png")
        } else {
            TRAY
        };
        if tray.set_icon_templated(Some(icon)).is_ok() {
            MARKED.store(stopped, Ordering::SeqCst);
        }
    }
    let _ = tray.with_inner_tray_icon(move |inner| {
        let (Some(main), Some(item)) = (MainThreadMarker::new(), inner.ns_status_item()) else {
            return;
        };
        let Some(button) = item.button(main) else {
            return;
        };
        button.setWantsLayer(true);
        let Some(layer) = button.layer() else {
            return;
        };
        MARK.with(|cell| {
            let dot = cell.get_or_init(|| {
                let dot = CALayer::new();
                dot.setBackgroundColor(Some(&CGColor::new_srgb(231.0 / 255.0, 0.0, 11.0 / 255.0, 1.0)));
                dot.setCornerRadius(DOT / 2.0);
                layer.addSublayer(&dot);
                dot
            });
            let bounds = button.bounds();
            let icon = button.image().map_or(bounds.size, |image| image.size());
            let left = (bounds.size.width - icon.width) / 2.0 + icon.width * 15.5 / 16.0 - DOT / 2.0;
            let top = ((bounds.size.height - icon.height) / 2.0 + icon.height * 2.5 / 16.0 - DOT / 2.0).max(0.0);
            let y = if button.isFlipped() { top } else { bounds.size.height - top - DOT };
            dot.setFrame(CGRect::new(CGPoint::new(left, y), CGSize::new(DOT, DOT)));
            dot.setHidden(!stopped);
        });
    });
}

fn tray(app: &AppHandle) -> tauri::Result<()> {
    #[cfg(target_os = "linux")]
    let state = MenuItem::with_id(app, "state", label(Phase::Starting), true, None::<&str>)?;
    #[cfg(not(target_os = "linux"))]
    let state = IconMenuItem::with_id(app, "state", label(Phase::Starting), true, Some(dot(Phase::Starting)), None::<&str>)?;
    let open = MenuItem::with_id(app, "open", "Open OwnMCP", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit", true, cfg!(target_os = "macos").then_some("CmdOrCtrl+Q"))?;
    let menu = Menu::with_items(
        app,
        &[&state, &PredefinedMenuItem::separator(app)?, &open, &PredefinedMenuItem::separator(app)?, &quit],
    )?;
    let mut builder = TrayIconBuilder::with_id("main")
        .tooltip("OwnMCP")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "state" => match app.state::<Supervisor>().status().phase {
                phase if names_the_need(phase) && app.state::<need::Held>().menu_text().is_some() => receive(app, [need::ACCOUNTS.to_owned()]),
                phase => go_to(app, place(phase)),
            },
            "open" => show(app),
            "quit" => app.exit(0),
            _ => {}
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder.icon_templated(TRAY);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    app.manage(Tray(state));
    apply(app);
    Ok(())
}

#[cfg(target_os = "macos")]
fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    if let Some(tauri::menu::MenuItemKind::Submenu(own)) = menu.items()?.first() {
        if let Some(system) = own.items()?.last() {
            own.remove(system)?;
        }
        own.append(&MenuItem::with_id(app, "quit", "Quit OwnMCP", true, Some("CmdOrCtrl+Q"))?)?;
    }
    Ok(menu)
}

fn private(directory: &std::path::Path) -> std::io::Result<()> {
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(directory)
}

#[derive(Default)]
enum Lease {
    #[default]
    Unclaimed,
    Held {
        _lock: std::fs::File,
    },
    Released,
}

#[derive(Default)]
struct Owner(Mutex<Lease>);

impl Owner {
    fn lease(&self) -> std::sync::MutexGuard<'_, Lease> {
        self.0.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn retire(&self, retirement: &Retirement) {
        if let Retirement::Retired(_) = retirement {
            *self.lease() = Lease::Released;
        }
    }
}

#[derive(Clone, Copy, Default)]
enum Stop {
    #[default]
    Waiting,
    Running,
    Done(Retirement),
    Left,
}

#[derive(Default)]
struct Closing {
    stop: Mutex<Stop>,
    ended: Condvar,
    reopens: AtomicBool,
}

impl Closing {
    fn stop(&self) -> std::sync::MutexGuard<'_, Stop> {
        self.stop.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn opened<T>(&self, take: impl FnOnce() -> T) -> (T, bool) {
        let held = self.stop();
        if let Stop::Left = *held {
            drop(held);
            loop {
                std::thread::park();
            }
        }
        let closing = !matches!(*held, Stop::Waiting);
        if closing {
            self.reopens.store(true, Ordering::SeqCst);
        }
        (take(), closing)
    }

    fn leave<T>(&self, take: impl FnOnce() -> T) -> Option<T> {
        let mut held = self.stop();
        *held = Stop::Left;
        self.reopens.load(Ordering::SeqCst).then(take)
    }
}

const STOP_WITHIN: Duration = Duration::from_secs(25);

fn stop(app: &AppHandle) -> Retirement {
    #[cfg(target_os = "linux")]
    take_notices_back(app);
    app.state::<Supervisor>().shutdown()
}

fn may_exit(app: &AppHandle, code: i32) -> bool {
    let closing = app.state::<Closing>();
    let mut held = closing.stop();
    match *held {
        Stop::Done(_) | Stop::Left => return true,
        Stop::Running => closing.reopens.store(false, Ordering::SeqCst),
        Stop::Waiting => {
            *held = Stop::Running;
            app.state::<Links>().keep();
            let app = app.clone();
            std::thread::spawn(move || {
                let retirement = stop(&app);
                #[cfg(target_os = "macos")]
                if !has_an_engine(&app) {
                    retired(&app, &retirement);
                    open_again(&app);
                    std::process::exit(code)
                }
                let closing = app.state::<Closing>();
                *closing.stop() = Stop::Done(retirement);
                closing.ended.notify_all();
                app.exit(code);
            });
        }
    }
    false
}

fn retirement(app: &AppHandle) -> Retirement {
    let closing = app.state::<Closing>();
    let held = closing.stop();
    if let Stop::Waiting = *held {
        drop(held);
        return stop(app);
    }
    let (held, _) = closing
        .ended
        .wait_timeout_while(held, STOP_WITHIN, |stop| !matches!(stop, Stop::Done(_)))
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    match *held {
        Stop::Done(retirement) => retirement,
        Stop::Waiting | Stop::Running | Stop::Left => Retirement::Unanswered,
    }
}

fn has_an_engine(app: &AppHandle) -> bool {
    let status = app.state::<Supervisor>().status();
    status.phase != Phase::Ended || status.engine.is_some() || status.retiring.is_some()
}

fn retired(app: &AppHandle, retirement: &Retirement) {
    match retirement {
        Retirement::Retired(Some(pid)) => eprintln!("engine retired {pid}"),
        Retirement::Retired(None) => eprintln!("engine retired none"),
        Retirement::NotRetired(pid) => eprintln!("engine not retired {pid:?}"),
        Retirement::Unanswered => eprintln!("engine not retired unanswered"),
    }
    app.state::<Owner>().retire(retirement);
}

#[cfg(target_os = "macos")]
fn start_new(links: Vec<String>) -> ! {
    let program = std::env::current_exe().unwrap_or_default();
    let bundle = program
        .ancestors()
        .nth(3)
        .filter(|bundle| bundle.extension().is_some_and(|extension| extension == "app"));
    let mut command = match bundle {
        Some(bundle) => {
            let mut command = std::process::Command::new("/usr/bin/open");
            command.args(["-n", "-g"]).arg(bundle).arg("--args");
            command
        }
        None => std::process::Command::new(&program),
    };
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    if let Err(error) = command.args(links).stdin(std::process::Stdio::null()).spawn() {
        eprintln!("RestartFailed: {error}");
    }
    std::process::exit(0)
}

#[cfg(not(target_os = "macos"))]
fn start_new(app: &AppHandle, links: Vec<String>) -> ! {
    app.cleanup_before_exit();
    let mut env = app.env();
    env.args_os.truncate(1);
    env.args_os.extend(links.into_iter().map(Into::into));
    tauri::process::restart(&env)
}

fn start_successor(app: &AppHandle) -> ! {
    *app.state::<Owner>().lease() = Lease::Released;
    tauri_plugin_single_instance::destroy(app);
    #[cfg(target_os = "macos")]
    start_new(Vec::new());
    #[cfg(not(target_os = "macos"))]
    start_new(app, Vec::new())
}

fn open_again(app: &AppHandle) {
    if has_an_engine(app) {
        if app.state::<Closing>().reopens.load(Ordering::SeqCst) {
            tell(NO_ANSWER, 1)
        }
        return;
    }
    *app.state::<Owner>().lease() = Lease::Released;
    tauri_plugin_single_instance::destroy(app);
    let Some(links) = app.state::<Closing>().leave(|| app.state::<Links>().kept()) else {
        return;
    };
    eprintln!("opening again with {} links", links.len());
    #[cfg(target_os = "macos")]
    start_new(links);
    #[cfg(not(target_os = "macos"))]
    start_new(app, links)
}

fn by_assistant() -> bool {
    std::env::args().any(|argument| argument == BY_ASSISTANT)
}

fn comeback(folder: &std::path::Path, installed: &str, by_assistant: bool) -> Option<Comeback> {
    let now = now_millis();
    if by_assistant && Comeback::is_under_way(folder, now, installed) {
        return None;
    }
    Comeback::take(folder, now)
}

fn come_back<R: tauri::Runtime>(app: &AppHandle<R>, comeback: Option<Comeback>) {
    let links = app.state::<Links>();
    let Some(Comeback {
        hidden, settings, links: kept, ..
    }) = comeback
    else {
        links.receive(std::env::args().skip(1));
        return;
    };
    app.state::<Background>().0.store(hidden, Ordering::SeqCst);
    if settings {
        links.place(Place::Settings);
    }
    links.receive(kept);
}

fn own<R: tauri::Runtime>(app: &AppHandle<R>) -> std::io::Result<()> {
    let owner = app.state::<Owner>();
    let mut lease = owner.lease();
    if !matches!(*lease, Lease::Unclaimed) {
        return Ok(());
    }
    let directory = app.path().app_data_dir().map_err(std::io::Error::other)?;
    match claim(&directory) {
        Ok(lock) => {
            come_back(
                app,
                comeback(&directory.join(update::FOLDER), &app.package_info().version.to_string(), by_assistant()),
            );
            *lease = Lease::Held { _lock: lock };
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

fn supervise(app: &AppHandle, automatic: Arc<Automatic>, idle: Arc<Idle>) -> std::io::Result<Supervisor> {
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
    let observed = idle.clone();
    let listener = Arc::new(move |status: &Status| {
        observed.observe(status.phase);
        let main = handle.clone();
        let _ = handle.run_on_main_thread(move || apply(&main));
        if let Some(phases) = handle.try_state::<Phases>() {
            phases.observe(status);
        }
    });
    let shell = Shell {
        app: app.clone(),
        recipes: registry::Recipes::new(&app.path().app_data_dir().map_err(std::io::Error::other)?, registry::Origin::built_in()),
        automatic,
        idle,
    };
    Supervisor::start(engine, Timing::PRODUCT, Arc::new(shell), listener)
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
    let phases = webview.state::<Phases>().watched().listeners.drain().count();
    let connections = webview.state::<Bridge>().retire();
    let links = webview.state::<Links>().release();
    if let Some(updating) = webview.try_state::<update::Shell>() {
        updating.release();
    }
    #[cfg(feature = "update-drill")]
    drill::listen(webview.app_handle());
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
        unanswered(background())
    }
}

fn without_bus_details(message: &str) -> String {
    message.split(": ").take(2).collect::<Vec<_>>().join(": ")
}

type SetUp = Result<(), Box<dyn std::error::Error>>;

fn background() -> bool {
    std::env::args().any(|argument| argument == BACKGROUND)
}

fn unowned(error: &std::io::Error, directory: &std::path::Path) -> String {
    use std::io::ErrorKind::{PermissionDenied, QuotaExceeded, ReadOnlyFilesystem, StorageFull};
    match error.kind() {
        PermissionDenied | QuotaExceeded | ReadOnlyFilesystem | StorageFull => format!(
            "OwnMCP cannot save files in {}. Allow writing to the folder or make space on your device, then open OwnMCP again.",
            directory.display()
        ),
        _ => failed(error),
    }
}

fn failed(error: &dyn std::fmt::Display) -> String {
    format!("{}. Restart your device, then open OwnMCP again.", error.to_string().trim_end_matches('.'))
}

#[cfg(target_os = "linux")]
unsafe extern "C" {
    fn gtk_init_check(count: *mut libc::c_int, arguments: *mut *mut *mut libc::c_char) -> libc::c_int;
    fn gtk_main_iteration() -> libc::c_int;
}

#[cfg(target_os = "linux")]
fn has_display() -> bool {
    unsafe { gtk_init_check(std::ptr::null_mut(), std::ptr::null_mut()) != 0 }
}

fn refuse(reason: &str) -> ! {
    eprintln!("{CANNOT_START}: {reason}");
    if background() {
        leave(1)
    }
    #[cfg(not(target_os = "macos"))]
    if tell_apart(reason) {
        leave(1)
    }
    tell(reason, 1)
}

#[cfg(target_os = "linux")]
fn the_running_app_ended(error: &str) -> bool {
    ["ServiceUnknown", "NoReply"]
        .iter()
        .any(|name| error.ends_with(&format!("org.freedesktop.DBus.Error.{name}")))
}

#[cfg(target_os = "linux")]
fn start_again_if_the_running_app_ended(error: &str, started_again: bool) {
    use std::os::unix::process::CommandExt;
    if the_running_app_ended(error)
        && !started_again
        && let Ok(program) = std::env::current_exe()
    {
        let _error = std::process::Command::new(program)
            .args(std::env::args_os().skip(1))
            .env(STARTED_AGAIN, "1")
            .exec();
    }
}

#[cfg(windows)]
fn window_within() -> Duration {
    cfg!(debug_assertions)
        .then(|| std::env::var("OWNMCP_TEST_WINDOW_WITHIN_MS").ok()?.parse().ok())
        .flatten()
        .map_or(WINDOW_WITHIN, Duration::from_millis)
}

#[cfg(windows)]
fn limit_the_wait_for_the_window(app: &AppHandle, started_again: bool) -> impl FnOnce() + use<> {
    let decided = Arc::new(AtomicBool::new(false));
    let late = Arc::clone(&decided);
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(window_within());
        if !late.swap(true, Ordering::SeqCst) {
            leave_without_a_window(
                &app,
                started_again,
                &format!("WindowLate: the window did not open within {:?}.", window_within()),
            )
        }
    });
    move || {
        while decided.swap(true, Ordering::SeqCst) {
            std::thread::park();
        }
    }
}

#[cfg(windows)]
fn leave_without_a_window(app: &AppHandle, started_again: bool, reason: &str) -> ! {
    let _ = writeln!(std::io::stderr(), "{reason}");
    browsers::end_own();
    let quiet = app.state::<Background>().0.load(Ordering::SeqCst);
    if started_again {
        unanswered(quiet)
    }
    let arguments = arguments_again(std::env::args().skip(1), app.state::<Links>().kept(), quiet);
    *app.state::<Owner>().lease() = Lease::Released;
    tauri_plugin_single_instance::destroy(app);
    let next = std::env::current_exe().and_then(|program| std::process::Command::new(program).args(arguments).env(STARTED_AGAIN, "1").spawn());
    if next.is_err() {
        unanswered(quiet)
    }
    leave(0)
}

#[cfg(windows)]
fn arguments_again(arguments: impl Iterator<Item = String>, links: Vec<String>, quiet: bool) -> Vec<String> {
    let hidden = quiet.then(|| BACKGROUND.to_owned());
    let kept = arguments.filter(|argument| !argument.starts_with(links::SCHEME) && argument != BACKGROUND);
    hidden.into_iter().chain(kept).chain(links).collect()
}

fn tell_apart(reason: &str) -> bool {
    let teller = std::env::current_exe().and_then(|program| {
        std::process::Command::new(program)
            .arg(TELL)
            .env(REASON, reason)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
    });
    #[cfg(windows)]
    if let Ok(teller) = &teller {
        unsafe {
            windows_sys::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(teller.id());
        }
    }
    teller.is_ok()
}

fn unanswered(quiet: bool) -> ! {
    if !quiet {
        tell_apart(NO_ANSWER);
    }
    leave(4)
}

fn tell(reason: &str, code: i32) -> ! {
    let message = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Error)
        .set_title(CANNOT_START)
        .set_description(reason);
    #[cfg(target_os = "linux")]
    {
        std::thread::spawn(move || {
            message.show();
            leave(code)
        });
        loop {
            unsafe { gtk_main_iteration() };
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        message.show();
        leave(code)
    }
}

#[cfg(target_os = "linux")]
fn keep_webkit_from_realtimekit() {
    const WITHOUT_REAL_TIME_THREADS: semver::Version = semver::Version::new(2, 54, 1);
    let webkit = tauri::webview_version().ok().and_then(|version| semver::Version::parse(&version).ok());
    if webkit.is_some_and(|webkit| webkit < WITHOUT_REAL_TIME_THREADS) {
        unsafe {
            std::env::set_var("DBUS_SYSTEM_BUS_ADDRESS", "unix:path=/nonexistent");
            std::env::remove_var("SNAP");
        }
    }
}

fn or_refuse(set_up: impl FnOnce(&mut App) -> SetUp + Send + 'static) -> impl FnOnce(&mut App) -> SetUp + Send + 'static {
    move |app| {
        if let Err(error) = set_up(app) {
            app.state::<Background>().0.store(true, Ordering::SeqCst);
            refuse(&failed(&error))
        }
        Ok(())
    }
}

fn install_at_start(app: &App) -> SetUp {
    if by_assistant() {
        return Ok(());
    }
    let mut links = app.state::<Links>().kept();
    if cfg!(target_os = "macos")
        && let Some(urls) = app.deep_link().get_current()?
    {
        links.extend(urls.iter().map(ToString::to_string));
    }
    let hidden = app.state::<Background>().0.load(Ordering::SeqCst);
    update::install_at_start(app.handle(), hidden, links)
}

fn main() {
    if std::env::args().any(|argument| argument == TELL)
        && let Ok(reason) = std::env::var(REASON)
    {
        #[cfg(target_os = "linux")]
        if !has_display() {
            leave(1)
        }
        tell(&reason, 0)
    }
    #[cfg(not(target_os = "macos"))]
    let started_again = std::env::var_os(STARTED_AGAIN).is_some();
    #[cfg(not(target_os = "macos"))]
    unsafe {
        std::env::remove_var(STARTED_AGAIN)
    }
    #[cfg(windows)]
    if !started_again && explorer::starts_the_app() {
        return;
    }
    #[cfg(windows)]
    if !instance::runs_or_has_ended() {
        eprintln!("ForwardFailed: the app before has no window and did not end.");
        unanswered(background())
    }
    #[cfg(target_os = "linux")]
    keep_webkit_from_realtimekit();
    #[cfg(target_os = "linux")]
    if !has_display() {
        eprintln!("{CANNOT_START}: OwnMCP needs a desktop to show its window. Sign in to your desktop, then open OwnMCP again.");
        leave(1)
    }
    let (answered, answer) = channel();
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu);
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
            if own(app).is_err() {
                return;
            }
            if !args.iter().any(|argument| argument == BACKGROUND) {
                receive(app, args.into_iter().skip(1));
            }
        }))
        .plugin(
            tauri::plugin::Builder::<Wry, ()>::new("owner")
                .setup(move |app, _| {
                    drop(answered);
                    if let Err(error) = own(app) {
                        tauri_plugin_single_instance::destroy(app);
                        refuse(&unowned(&error, &app.path().app_data_dir()?))
                    }
                    Ok(())
                })
                .build(),
        )
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::Builder::new().app_name("OwnMCP").arg(BACKGROUND).build())
        .plugin(
            tauri::plugin::Builder::<Wry, ()>::new("bundled-navigation")
                .on_navigation(|_, url| navigable(url))
                .build(),
        )
        .manage(Owner::default())
        .manage(Closing::default())
        .manage(Links::default())
        .manage(need::Held::default())
        .manage(need::Question::default())
        .manage(folder::Folders::default())
        .manage(Shown::default())
        .manage(Presence::default())
        .manage(Bridge::default())
        .manage(Front(Box::new(may_come_to_front)))
        .manage(Background(AtomicBool::new(background())))
        .invoke_handler(probed(admitting(with_commands!(handler))))
        .on_page_load(|webview, payload| {
            if webview.label() == WINDOW && payload.event() == PageLoadEvent::Started {
                release(webview);
            }
        })
        .setup(or_refuse(move |app| {
            if let Err(error) = install_at_start(app) {
                eprintln!("UpdateAtStartFailed: {error}");
            }
            #[cfg(target_os = "linux")]
            accessibility::guard_the_bridge();
            #[cfg(windows)]
            let in_time = limit_the_wait_for_the_window(app.handle(), started_again);
            let windows = app.config().app.windows.iter().try_for_each(|window| {
                WebviewWindowBuilder::from_config(app.handle(), window)?
                    .general_autofill_enabled(false)
                    .build()
                    .map(drop)
            });
            #[cfg(windows)]
            in_time();
            #[cfg(windows)]
            if let Err(error) = &windows
                && !started_again
            {
                leave_without_a_window(app.handle(), started_again, &format!("WindowFailed: {error}."))
            }
            windows?;
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            #[cfg(target_os = "linux")]
            {
                let handle = app.handle().clone();
                app.manage(Notices(notice::start(move |notice::Press { link, token }| {
                    handle.state::<Presence>().press.hold(token, Instant::now());
                    open_links(&handle, [link]);
                })));
            }
            #[cfg(windows)]
            app.manage(Notices(toast::start(&app.config().identifier)));
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                app.manage(Notices(center::start(move |link| receive(&handle, [link]))));
            }
            app.manage(Phases::new(app.package_info().version.to_string()));
            let idle = Arc::new(Idle::default());
            let automatic = Arc::new(Automatic::open(&update::folder(app.handle())?));
            let supervisor = supervise(app.handle(), automatic.clone(), idle.clone())?;
            let notices = app.handle().clone();
            let tell = move |change| {
                let _ = notices.state::<Notices>().0.send(change);
            };
            app.manage(update::shell(app.handle(), supervisor.clone(), automatic, idle, Box::new(tell))?);
            app.manage(supervisor);
            let looking = app.handle().clone();
            tauri::async_runtime::spawn(async move { looking.state::<update::Shell>().keep_looking().await });
            #[cfg(feature = "update-drill")]
            drill::start(app.handle());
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
        }))
        .on_window_event(|window, event| match event {
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                window.state::<Background>().0.store(true, Ordering::SeqCst);
                present(window.app_handle(), false);
            }
            #[cfg(windows)]
            WindowEvent::Resized(_) => page_follows_minimizing(window),
            WindowEvent::Focused(true) if window.state::<need::Question>().comes_to_front() => ask(),
            _ => {}
        })
        .build(tauri::generate_context!());
    let app = match app {
        Ok(app) => app,
        Err(tauri::Error::PluginInitialization(plugin, message)) if plugin == "single-instance" => {
            let error = without_bus_details(&message);
            #[cfg(target_os = "linux")]
            start_again_if_the_running_app_ended(&error, started_again);
            eprintln!("ForwardFailed: {error}");
            unanswered(background())
        }
        Err(error) => refuse(&failed(&error)),
    };
    app.run(|app, event| match event {
        RunEvent::ExitRequested { api, code: None, .. } => api.prevent_exit(),
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show(app),
        RunEvent::ExitRequested { api, code: Some(code), .. } if code != tauri::RESTART_EXIT_CODE => {
            if !may_exit(app, code) {
                api.prevent_exit();
            }
        }
        RunEvent::Exit => {
            app.state::<Presence>().generation.fetch_add(1, Ordering::SeqCst);
            let retirement = retirement(app);
            retired(app, &retirement);
            open_again(app);
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use tauri::ipc::{CallbackFn, InvokeBody, Origin};
    use tauri::test::{INVOKE_KEY, MockRuntime, get_ipc_response, mock_builder};
    use tauri::webview::InvokeRequest;
    use tauri::{App, Manager, WebviewWindow, WebviewWindowBuilder, Wry};
    use tempfile::TempDir;

    const LOCAL: &str = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };

    macro_rules! names {
        ($($command:ident),*) => {
            &[$(stringify!($command)),*]
        };
    }

    const COMMANDS: &[&str] = with_commands!(names);
    const DRAG: &str = "plugin:window|start_dragging";

    fn folder(name: &str) -> TempDir {
        tempfile::Builder::new().prefix(&format!("ownmcp-{name}-")).tempdir().expect("a folder")
    }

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
    fn engine() -> (String, (std::os::unix::net::UnixListener, TempDir)) {
        let folder = folder("front");
        let path = folder.path().join("engine.sock");
        let listener = std::os::unix::net::UnixListener::bind(&path).expect("a listener");
        (path.to_string_lossy().into_owned(), (listener, folder))
    }

    #[cfg(windows)]
    fn engine() -> (String, tokio::net::windows::named_pipe::NamedPipeServer) {
        use crate::bridge::tests::{server, user};
        let name = format!(r"\\.\pipe\ownmcp-front-{}-{}", std::process::id(), user());
        let server = tauri::async_runtime::block_on(async { server(&name) });
        (name, server)
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_start_runs_again_only_when_the_running_app_ended() {
        let after = |error: &str| {
            let message = format!("failed to forward arguments to the running instance: org.freedesktop.DBus.Error.{error}");
            super::the_running_app_ended(&super::without_bus_details(&message))
        };
        assert!(after(
            "ServiceUnknown: The name dev.ownmcp.desktop.SingleInstance was not provided by any .service files"
        ));
        assert!(after("NoReply: Message recipient disconnected from message bus without replying"));
        assert!(!after("AccessDenied: Rejected send message, 2 matched rules"));
    }

    #[test]
    fn a_start_counts_until_the_app_decides_whether_to_open_again_and_gets_no_answer_after_that() {
        let closing = std::sync::Arc::new(super::Closing::default());
        *closing.stop() = super::Stop::Running;
        assert_eq!(closing.opened(|| "taken"), ("taken", true));
        assert_eq!(closing.leave(|| "links"), Some("links"));

        let (answer, answered) = std::sync::mpsc::channel();
        let late = std::sync::Arc::clone(&closing);
        std::thread::spawn(move || late.opened(|| answer.send(())));
        assert_eq!(
            answered.recv_timeout(std::time::Duration::from_millis(300)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        );
    }

    #[test]
    fn the_main_webview_allows_the_front_to_the_process_behind_its_open_pipe_and_to_no_other() {
        let allowed = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = allowed.clone();
        let app = mock_builder()
            .manage(crate::Bridge::default())
            .manage(crate::Front(Box::new(move |pid| record.lock().expect("the record").push(pid))))
            .invoke_handler(tauri::generate_handler![crate::engine_front])
            .build(tauri::generate_context!(test = true))
            .expect("the app builds");
        let (main, sibling) = (webview(&app, crate::WINDOW), webview(&app, "sibling"));
        let called = |from: &WebviewWindow<MockRuntime>| {
            let answered = reached(from, LOCAL, "engine_front");
            (answered, std::mem::take(&mut *allowed.lock().expect("the record")))
        };
        let without_a_pipe = called(&main);
        let (endpoint, _server) = engine();
        let bridge = app.state::<crate::Bridge>();
        let incoming = tauri::ipc::Channel::new(|_| Ok(()));
        assert!(bridge.admit(incoming.id()));
        tauri::async_runtime::block_on(bridge.open(incoming, Some(endpoint), None)).expect("a connection");
        let calls = [without_a_pipe, called(&sibling), called(&main)];
        bridge.retire();
        let engine = std::process::id();
        assert_eq!(
            (calls, called(&main)),
            ([(true, vec![]), (false, vec![]), (true, vec![engine])], (true, vec![]))
        );
    }

    #[cfg(unix)]
    #[test]
    fn an_rpc_open_admission_before_a_page_load_leaves_no_connection() {
        let folder = folder("admission");
        let path = folder.path().join("engine.sock");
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
            tauri::async_runtime::block_on(bridge.open(incoming, Some(path.to_string_lossy().into_owned()), None)).map(|_| ())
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
        let folder = folder("private");
        let base = folder.path();
        let logs = base.join("data/dev.ownmcp.desktop/logs");
        crate::private(&logs).expect("the log directory");
        let modes: Vec<u32> = [base.join("data"), base.join("data/dev.ownmcp.desktop"), logs]
            .iter()
            .map(|directory| std::fs::metadata(directory).expect("a directory").permissions().mode() & 0o777)
            .collect();
        assert_eq!(modes, [0o700, 0o700, 0o700]);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_login_item_that_a_full_disk_refuses_leaves_the_setting_off_and_no_file() {
        use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
        const HOME: &str = "OWNMCP_TEST_LOGIN_HOME";
        let name = "tests::a_login_item_that_a_full_disk_refuses_leaves_the_setting_off_and_no_file";
        let Some(home) = std::env::var_os(HOME).map(std::path::PathBuf::from) else {
            let home = folder("login");
            std::fs::create_dir_all(home.path().join(".config/autostart")).expect("a home directory");
            let run = std::process::Command::new(std::env::current_exe().expect("this test program"))
                .args(["--exact", name])
                .env("HOME", home.path())
                .env(HOME, home.path())
                .output()
                .expect("a run with its own home");
            assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stdout));
            return;
        };
        let app = mock_builder()
            .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, None))
            .build(tauri::generate_context!(test = true))
            .expect("the app builds");
        let entry = home.join(".config/autostart").join(format!("{}.desktop", app.package_info().name));
        std::os::unix::fs::symlink("/dev/full", &entry).expect("an entry on a full disk");
        let launch = app.autolaunch();
        let refused = crate::set_autostart(&launch, true).expect_err("a refusal");
        let after = (launch.is_enabled().expect("the setting"), entry.symlink_metadata().is_ok());
        let again = (crate::set_autostart(&launch, true), launch.is_enabled().expect("the setting"));
        assert!(refused.contains("No space left on device"), "{refused}");
        assert_eq!((after, again), ((false, false), (Ok(()), true)));
    }

    #[test]
    fn a_folder_that_takes_no_file_names_itself_and_another_error_names_the_restart() {
        use std::io::{Error, ErrorKind};
        let folder = std::path::Path::new("/home/ada/OwnMCP");
        let save = "OwnMCP cannot save files in /home/ada/OwnMCP. Allow writing to the folder or make space on your device, then open OwnMCP again.";
        for kind in [
            ErrorKind::ReadOnlyFilesystem,
            ErrorKind::PermissionDenied,
            ErrorKind::StorageFull,
            ErrorKind::QuotaExceeded,
        ] {
            assert_eq!(crate::unowned(&Error::from(kind), folder), save, "{kind:?}");
        }
        assert_eq!(
            crate::unowned(&Error::other("The lock is broken."), folder),
            "The lock is broken. Restart your device, then open OwnMCP again."
        );
    }

    #[test]
    fn a_second_claim_is_held_until_the_owner_lets_go() {
        let folder = folder("owner");
        let directory = folder.path().join("data");
        let owner = crate::claim(&directory).expect("the first claim");
        let second = crate::claim(&directory).map(|_| ());
        drop(owner);
        let third = crate::claim(&directory).map(|_| ());
        assert!(matches!(second, Err(crate::Claim::Held)), "the second claim was {second:?}");
        assert!(third.is_ok(), "the claim after the owner was {third:?}");
    }

    #[test]
    fn the_owner_lets_go_only_of_a_retired_engine_and_claims_nothing_after() {
        use ownmcp_supervisor::Retirement;
        let folder = folder("lease");
        let directory = folder.path().join("data");
        let lock = crate::claim(&directory).expect("the first claim");
        let owner = crate::Owner(std::sync::Mutex::new(crate::Lease::Held { _lock: lock }));
        owner.retire(&Retirement::Unanswered);
        owner.retire(&Retirement::NotRetired(Some(7)));
        let kept = crate::claim(&directory).map(|_| ());
        owner.retire(&Retirement::Retired(None));
        let freed = crate::claim(&directory).map(|_| ());
        let app = mock_builder()
            .manage(owner)
            .manage(crate::Links::default())
            .build(tauri::generate_context!(test = true))
            .expect("the app builds");
        let owned = crate::own(app.handle()).map_err(|error| error.kind());
        let released = matches!(*app.state::<crate::Owner>().lease(), crate::Lease::Released);
        assert!(matches!(kept, Err(crate::Claim::Held)), "the claim before the engine retired was {kept:?}");
        assert!(freed.is_ok(), "the claim after a retired engine was {freed:?}");
        assert_eq!((owned, released), (Ok(()), true));
    }

    #[test]
    fn a_start_by_an_assistant_leaves_the_way_back_to_the_new_version() {
        let folder = folder("comeback");
        let left = crate::Comeback {
            from: "0.1.0".to_owned(),
            at: crate::now_millis(),
            ..crate::Comeback::default()
        };
        let mut taken = [("0.1.0", true), ("0.1.1", true), ("0.1.1", false), ("0.1.0", false)].map(|(installed, by_assistant)| {
            left.leave(folder.path()).unwrap();
            crate::comeback(folder.path(), installed, by_assistant).is_some()
        });
        assert_eq!(taken, [false, true, true, true]);
        left.leave(folder.path()).unwrap();
        taken = [("0.1.0", true), ("0.1.0", true), ("0.1.1", false), ("0.1.1", false)]
            .map(|(installed, by_assistant)| crate::comeback(folder.path(), installed, by_assistant).is_some());
        assert_eq!(taken, [false, false, true, false]);
    }

    #[test]
    fn a_forward_that_the_bus_denies_names_its_error_without_the_link() {
        let message = r#"failed to forward arguments to the running instance: org.freedesktop.DBus.Error.AccessDenied: Rejected send message, 2 matched rules; type="method_call", sender=":1.5" (uid=1000 pid=2985068 comm="ownmcp ownmcp://tool/x/send?text=lunch-at-noon" label="unconfined") interface="org.SingleInstance.DBus" member="ExecuteCallback" error name="(unset)" requested_reply="0" destination="dev.ownmcp.desktop.SingleInstance" (uid=1000 pid=2983746 comm="dbus-test-tool black-hole --name=dev.ownmcp.deskto" label="unconfined")"#;
        let logged = crate::without_bus_details(message);
        assert!(logged.contains("org.freedesktop.DBus.Error.AccessDenied"), "{logged}");
        assert!(!logged.contains("lunch-at-noon"), "{logged}");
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
    fn only_the_bundled_main_webview_reaches_the_registered_commands_and_the_drag() {
        let remote = Origin::Remote {
            url: "https://example.com".parse().expect("a URL"),
        };
        let reach: Vec<(&str, bool, bool, bool)> = COMMANDS
            .iter()
            .chain([&DRAG])
            .map(|command| {
                (
                    *command,
                    granted(command, crate::WINDOW, &Origin::Local),
                    granted(command, "sibling", &Origin::Local),
                    granted(command, crate::WINDOW, &remote),
                )
            })
            .collect();
        let expected: Vec<(&str, bool, bool, bool)> = COMMANDS.iter().chain([&DRAG]).map(|command| (*command, true, false, false)).collect();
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
    fn the_capability_grants_exactly_the_registered_commands_and_the_drag() {
        let capability: serde_json::Value = serde_json::from_str(include_str!("../capabilities/main.json")).expect("the capability");
        let mut granted: Vec<String> = capability["permissions"]
            .as_array()
            .expect("the permissions")
            .iter()
            .map(|permission| permission.as_str().map_or_else(|| permission.to_string(), str::to_string))
            .collect();
        let mut registered: Vec<String> = COMMANDS
            .iter()
            .map(|command| format!("allow-{}", command.replace('_', "-")))
            .chain(["core:window:allow-start-dragging".to_owned()])
            .collect();
        granted.sort();
        registered.sort();
        assert_eq!(granted, registered);
    }

    #[test]
    fn the_main_webview_reaches_no_command_outside_the_inventory() {
        let outside = [
            "plugin:window|show",
            "plugin:window|internal_toggle_maximize",
            "plugin:window|toggle_maximize",
            "plugin:window|start_resize_dragging",
            "plugin:window|set_position",
            "plugin:window|set_size",
            "plugin:window|minimize",
            "plugin:window|close",
            "plugin:event|listen",
            "plugin:deep-link|get_current",
            "plugin:autostart|enable",
            "quit",
        ];
        let reached: Vec<&str> = outside.into_iter().filter(|command| granted(command, crate::WINDOW, &Origin::Local)).collect();
        assert_eq!(reached, Vec::<&str>::new());
    }

    #[cfg(windows)]
    #[test]
    fn a_new_start_takes_the_arguments_and_every_link_and_stays_in_the_background_until_somebody_opens_the_app() {
        let again = |arguments: &[&str], links: &[&str], quiet| {
            let owned = |words: &[&str]| words.iter().map(ToString::to_string).collect::<Vec<_>>();
            crate::arguments_again(owned(arguments).into_iter(), owned(links), quiet)
        };
        let through = ["--background", "--through-explorer"];
        assert_eq!(again(&through, &[], true), through);
        assert_eq!(again(&through, &["ownmcp://later"], false), ["--through-explorer", "ownmcp://later"]);
        assert_eq!(
            again(&["ownmcp://first"], &["ownmcp://first", "ownmcp://later"], false),
            ["ownmcp://first", "ownmcp://later"]
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_second_start_after_an_update_stays_hidden_only_if_nobody_saw_the_window() {
        use std::sync::atomic::Ordering;
        let folder = folder("second-start");
        let started = ["--background", "--by-assistant"].map(str::to_owned);
        let again = [Some(true), Some(false), None].map(|left| {
            if let Some(hidden) = left {
                let note = crate::Comeback {
                    from: "0.1.0".to_owned(),
                    at: crate::now_millis(),
                    hidden,
                    links: vec!["ownmcp://later".to_owned()],
                    ..crate::Comeback::default()
                };
                note.leave(folder.path()).unwrap();
            }
            let app = mock_builder()
                .manage(crate::Links::default())
                .manage(crate::Background(std::sync::atomic::AtomicBool::new(true)))
                .build(tauri::generate_context!(test = true))
                .expect("the app builds");
            crate::come_back(app.handle(), crate::comeback(folder.path(), "0.1.1", true));
            let quiet = app.state::<crate::Background>().0.load(Ordering::SeqCst);
            crate::arguments_again(started.clone().into_iter(), app.state::<crate::Links>().kept(), quiet).join(" ")
        });
        assert_eq!(
            again,
            [
                "--background --by-assistant ownmcp://later",
                "--by-assistant ownmcp://later",
                "--background --by-assistant"
            ]
        );
    }

    #[cfg(windows)]
    #[test]
    fn a_hidden_app_that_starts_again_for_an_update_stays_hidden_at_a_second_start() {
        use std::sync::atomic::Ordering;
        let folder = folder("second-start-idle");
        let note = crate::Comeback {
            from: "0.1.0".to_owned(),
            at: crate::now_millis(),
            hidden: true,
            ..crate::Comeback::default()
        };
        note.leave(folder.path()).unwrap();
        let app = mock_builder()
            .manage(crate::Links::default())
            .manage(crate::Background(std::sync::atomic::AtomicBool::new(false)))
            .build(tauri::generate_context!(test = true))
            .expect("the app builds");
        crate::come_back(app.handle(), crate::comeback(folder.path(), "0.1.1", false));
        let quiet = app.state::<crate::Background>().0.load(Ordering::SeqCst);
        assert_eq!(crate::arguments_again(std::iter::empty(), Vec::new(), quiet), ["--background"]);
    }

    #[test]
    fn a_focus_check_focuses_only_a_visible_window_that_is_not_minimized_within_its_attempt() {
        use crate::{Attempt, Check, check};
        let now = std::time::Instant::now();
        let live = Attempt {
            generation: 3,
            deadline: now + std::time::Duration::from_secs(1),
            done: false,
        };
        let cases = [
            (Some(live), 3, 3, true, false, Check::Focus),
            (Some(live), 3, 3, true, true, Check::Wait),
            (Some(live), 3, 3, false, false, Check::Wait),
            (Some(live), 3, 4, true, false, Check::Stop),
            (Some(Attempt { generation: 4, ..live }), 3, 4, true, false, Check::Stop),
            (Some(Attempt { done: true, ..live }), 3, 3, true, false, Check::Stop),
            (Some(Attempt { deadline: now, ..live }), 3, 3, true, false, Check::Stop),
            (None, 3, 3, true, false, Check::Stop),
        ];
        for (attempt, started, current, visible, minimized, expected) in cases {
            assert_eq!(
                check(attempt, started, current, now, visible, minimized),
                expected,
                "{attempt:?} started {started} current {current} visible {visible} minimized {minimized}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_token_of_a_press_serves_one_focus_soon_after_it_and_none_after_a_newer_request() {
        use crate::{FOCUS_WITHIN, LINK_WITHIN, PressToken};
        let pressed = std::time::Instant::now();
        let soon = pressed + LINK_WITHIN;
        let late = pressed + LINK_WITHIN + FOCUS_WITHIN;
        let press = PressToken::default();
        let hold = |token: &str| press.hold(Some(token.to_owned()), pressed);

        hold("first");
        assert_eq!((press.take(soon), press.take(soon)), (Some("first".to_owned()), None));

        hold("second");
        assert_eq!((press.take(late), press.take(soon)), (None, None));

        hold("third");
        press.hold(None, soon);
        assert_eq!(press.take(soon), None);
    }

    #[test]
    fn only_a_stopped_engine_opens_the_settings() {
        use crate::{Phase, Place, place};
        let phases = [
            Phase::Starting,
            Phase::Running,
            Phase::Restarting,
            Phase::Stopped,
            Phase::Paused,
            Phase::ShuttingDown,
            Phase::Ended,
        ];
        assert_eq!(
            phases.map(place),
            [
                Place::Default,
                Place::Default,
                Place::Default,
                Place::Settings,
                Place::Default,
                Place::Default,
                Place::Default
            ]
        );
    }

    fn status(phase: crate::Phase, stops: u32) -> ownmcp_supervisor::Status {
        ownmcp_supervisor::Status {
            phase,
            engine: None,
            endpoint: None,
            key: None,
            retiring: None,
            spawns: 0,
            crashes: 0,
            refused_restarts: 0,
            failed_stops: 0,
            stops,
        }
    }

    fn recording() -> (tauri::ipc::Channel<crate::Snapshot>, std::sync::Arc<std::sync::Mutex<Vec<serde_json::Value>>>) {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = seen.clone();
        let channel = tauri::ipc::Channel::new(move |body| {
            if let tauri::ipc::InvokeResponseBody::Json(text) = body {
                let value = serde_json::from_str(&text).expect("a snapshot");
                record.lock().unwrap_or_else(std::sync::PoisonError::into_inner).push(value);
            }
            Ok(())
        });
        (channel, seen)
    }

    #[test]
    fn a_subscription_after_a_stop_gets_the_stop_with_its_time() {
        let phases = crate::Phases::new("1.2.3".into());
        phases.observe(&status(crate::Phase::Stopped, 1));
        let stopped_at = phases.watched().snapshot.since;
        std::thread::sleep(std::time::Duration::from_millis(5));
        let (channel, seen) = recording();
        phases.subscribe(channel);
        let seen = seen.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
        assert_eq!(
            seen,
            [serde_json::json!({ "phase": "stopped", "since": stopped_at, "episode": 1, "version": "1.2.3" })]
        );
    }

    #[test]
    fn a_subscription_racing_transitions_gets_every_snapshot_from_its_first_one_on_in_order() {
        let phases = std::sync::Arc::new(crate::Phases::new("1.2.3".into()));
        let publisher = phases.clone();
        let publishing = std::thread::spawn(move || {
            for stops in 1..=200 {
                publisher.observe(&status(crate::Phase::Stopped, stops));
                publisher.observe(&status(crate::Phase::Starting, stops));
            }
        });
        let subscriptions: Vec<_> = (0..50)
            .map(|_| {
                let (channel, seen) = recording();
                phases.subscribe(channel);
                seen
            })
            .collect();
        publishing.join().expect("the publisher ends");
        let order = |value: &serde_json::Value| {
            let episode = value["episode"].as_u64().expect("an episode");
            match value["phase"].as_str() {
                Some("stopped") => 2 * episode - 1,
                Some("starting") => 2 * episode,
                other => panic!("another phase {other:?}"),
            }
        };
        for seen in subscriptions {
            let seen = seen.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            let orders: Vec<u64> = seen.iter().map(order).collect();
            let first = orders[0];
            assert_eq!(orders, (first..=400).collect::<Vec<_>>());
        }
    }

    #[test]
    fn a_full_queue_brings_a_rendered_window_forward_and_leaves_a_cold_one_to_its_first_view() {
        let cases = [(true, true), (true, false), (false, true), (false, false)];
        assert_eq!(
            cases.map(|(queued, rendered)| crate::presents_without_the_place(queued, rendered)),
            [false, false, true, false]
        );
    }

    #[test]
    fn a_link_that_waits_shows_the_window_unless_it_opened_or_closed_since_or_the_app_started_in_the_background() {
        let cases = [(1, 1, false), (1, 2, false), (1, 3, false), (1, 1, true)];
        assert_eq!(
            cases.map(|(started, current, background)| crate::still_waits(started, current, background)),
            [true, false, false, false]
        );
    }

    #[test]
    fn a_snapshot_keeps_its_start_time_until_the_phase_name_changes() {
        use crate::{Phase, Snapshot};
        let running = Snapshot {
            phase: "running",
            since: 10,
            episode: 0,
            version: "1.2.3".into(),
        };
        let still = running.advanced(Phase::Running, 0, 20);
        let stopped = still.advanced(Phase::Stopped, 1, 30);
        let again = stopped.advanced(Phase::Stopped, 1, 40);
        let ending = again.advanced(Phase::ShuttingDown, 1, 50).advanced(Phase::Ended, 1, 60);
        assert_eq!((still.since, stopped.since, again.since, ending.since), (10, 30, 30, 50));
        assert_eq!(
            again,
            Snapshot {
                phase: "stopped",
                since: 30,
                episode: 1,
                version: "1.2.3".into()
            }
        );
    }

    #[cfg(not(target_os = "linux"))]
    #[test]
    fn the_state_entry_shows_a_green_red_or_grey_dot_of_one_size() {
        use crate::Phase;
        let (size, diameter) = if cfg!(target_os = "macos") { (36, 12) } else { (16, 6) };
        let green = [0x00, 0x82, 0x36];
        let red = [0xE7, 0x00, 0x0B];
        let grey = [0x6E, 0x6D, 0x78];
        let phases = [
            (Phase::Starting, grey),
            (Phase::Running, green),
            (Phase::Restarting, grey),
            (Phase::Stopped, red),
            (Phase::Paused, grey),
            (Phase::ShuttingDown, grey),
            (Phase::Ended, grey),
        ];
        for (phase, colour) in phases {
            let image = crate::dot(phase);
            let pixel = |x: u32, y: u32| {
                let at = ((y * image.width() + x) * 4) as usize;
                image.rgba()[at..at + 4].to_vec()
            };
            let middle = size / 2;
            let covered = (0..size).filter(|x| pixel(*x, middle)[3] >= 128).count();
            assert_eq!(
                (image.width(), pixel(middle, middle)[..3].to_vec(), covered),
                (size, colour.to_vec(), diameter),
                "{phase:?}"
            );
        }
    }
}

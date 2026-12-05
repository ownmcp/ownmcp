use tauri::ipc::Invoke;
use tauri::plugin::TauriPlugin;
use tauri::{Url, Wry};

const SCRIPT: &str = include_str!("probe.js");

pub fn fixture(url: &Url) -> bool {
    std::env::var("OWNMCP_PROBE_REMOTE")
        .ok()
        .and_then(|remote| remote.parse::<Url>().ok())
        .is_some_and(|remote| remote.origin() == url.origin())
}

pub fn counted(handler: impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static) -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        eprintln!("entered {}", invoke.message.command());
        handler(invoke)
    }
}

pub struct Settled(pub u32);

impl Drop for Settled {
    fn drop(&mut self) {
        eprintln!("settled rpc {}", self.0);
    }
}

pub fn plugin() -> TauriPlugin<Wry> {
    let text = |name: &str| serde_json::to_string(&std::env::var(name).unwrap_or_default()).unwrap_or_else(|_| "\"\"".into());
    let (remote, mode) = (text("OWNMCP_PROBE_REMOTE"), text("OWNMCP_PROBE_MODE"));
    tauri::plugin::Builder::<Wry, ()>::new("webview-probe")
        .js_init_script(format!(
            "window.__OWNMCP_PROBE_REMOTE__ = {remote};\nwindow.__OWNMCP_PROBE_MODE__ = {mode};\n{SCRIPT}"
        ))
        .build()
}

use std::io::{BufRead, Read};
use tauri::ipc::Invoke;
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, Url, Wry};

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
        .setup(|app, _| {
            if std::env::var("OWNMCP_PROBE_MODE").as_deref() == Ok("driver") {
                drive(app.clone());
            }
            Ok(())
        })
        .build()
}

const LINE: u64 = 64;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    Hide,
    Minimize,
    ClickRestart,
}

fn step(line: &[u8]) -> Option<Step> {
    match line {
        b"hide" => Some(Step::Hide),
        b"minimize" => Some(Step::Minimize),
        b"click restart-engine" => Some(Step::ClickRestart),
        _ => None,
    }
}

fn run(app: &AppHandle, step: Step) {
    match step {
        Step::Hide => crate::present(app, false),
        Step::Minimize => {
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(window) = handle.get_webview_window(crate::WINDOW) {
                    let _ = window.minimize();
                }
            });
        }
        Step::ClickRestart => {
            if let Some(window) = app.get_webview_window(crate::WINDOW)
                && window.url().is_ok_and(|url| crate::bundled(&url))
            {
                let _ = window.eval(r#"document.querySelector('[data-test="restart-engine"]')?.click()"#);
            }
        }
    }
}

fn drive(app: AppHandle) {
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        let mut number = 0_u32;
        loop {
            let mut line = Vec::new();
            match (&mut input).take(LINE + 1).read_until(b'\n', &mut line) {
                Ok(0) | Err(_) => return,
                Ok(_) => {}
            }
            number += 1;
            if line.pop() != Some(b'\n') {
                eprintln!("driver {number} refused");
                if input.skip_until(b'\n').is_err() {
                    return;
                }
                continue;
            }
            match step(&line) {
                Some(step) => {
                    run(&app, step);
                    eprintln!("driver {number} dispatched");
                }
                None => eprintln!("driver {number} refused"),
            }
        }
    });
}

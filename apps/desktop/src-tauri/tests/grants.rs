use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

mod home;

use home::{Home, Shell, home};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const COMMANDS: [&str; 18] = [
    "links",
    "links_applied",
    "shown",
    "device_name",
    "phases",
    "phases_close",
    "restart",
    "rpc_open",
    "rpc_send",
    "rpc_close",
    "engine_front",
    "claude_open",
    "claude_show",
    "place_open",
    "updates",
    "updates_close",
    "update_install",
    "update_retry",
];
const REFUSED: [(&str, &str); 1] = [("restart", r#"refused {"refused":"not_stopped"}"#)];
const DRAG: &str = "plugin:window|start_dragging";
const OUTSIDERS: [&str; 6] = [
    "quit",
    "plugin:window|show",
    "plugin:window|internal_toggle_maximize",
    "plugin:window|toggle_maximize",
    "plugin:window|start_resize_dragging",
    "plugin:window|set_position",
];
const BUNDLED: &str = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };

fn serve(stream: TcpStream, outcomes: &Sender<String>) -> std::io::Result<()> {
    let mut reader = BufReader::new(stream.try_clone()?);
    let mut request = String::new();
    reader.read_line(&mut request)?;
    let mut length = 0;
    let mut header = String::new();
    while reader.read_line(&mut header)? > 2 {
        if let Some((name, value)) = header.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap_or(0);
        }
        header.clear();
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let (status, page) = match request.split(' ').take(2).collect::<Vec<_>>()[..] {
        ["POST", "/result"] => {
            let _ = outcomes.send(String::from_utf8_lossy(&body).into_owned());
            ("204 No Content", "")
        }
        ["GET", "/"] => ("200 OK", "<!doctype html><title>remote</title><p>remote</p>"),
        _ => ("404 Not Found", ""),
    };
    let mut stream = stream;
    write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
        page.len()
    )?;
    stream.flush()?;
    let _ = stream.shutdown(std::net::Shutdown::Write);
    let _ = reader.read_to_end(&mut Vec::new());
    Ok(())
}

fn fixture() -> (String, Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap_or_else(|error| panic!("the fixture cannot listen: {error}"));
    let address = listener.local_addr().unwrap_or_else(|error| panic!("the fixture has no address: {error}"));
    let (sender, outcomes) = channel();
    std::thread::spawn(move || {
        for stream in listener.incoming().map_while(Result::ok) {
            let _ = serve(stream, &sender);
        }
    });
    (format!("http://{address}/"), outcomes)
}

static ONE_SHELL: Mutex<()> = Mutex::new(());

fn shell(home: &Home) -> Command {
    let home = home.path();
    let mut command = Command::new(SHELL);
    command
        .env("HOME", home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"));
    command
}

#[cfg(target_os = "linux")]
struct Guide(std::path::PathBuf);

#[cfg(target_os = "linux")]
impl Guide {
    fn beside_the_shell() -> Guide {
        let folder = std::path::Path::new(SHELL).with_file_name("guides");
        std::fs::create_dir_all(&folder).expect("the folder of the guides");
        std::fs::write(folder.join("start-fresh.txt"), "guide").expect("the guide");
        Guide(folder)
    }
}

#[cfg(target_os = "linux")]
impl Drop for Guide {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(self.0.join("start-fresh.txt"));
        let _ = std::fs::remove_dir(&self.0);
    }
}

#[cfg(target_os = "linux")]
fn with_an_editor(home: &Home, command: &mut Command) {
    use std::os::unix::fs::PermissionsExt;
    let home = home.path();
    let (editor, applications, config) = (home.join("editor"), home.join("data/applications"), home.join("config"));
    for folder in [&applications, &config] {
        std::fs::create_dir_all(folder).expect("a folder of the editor");
    }
    std::fs::write(&editor, "#!/bin/sh\n{ echo \"file=$1\"; env; } > \"$0.part\"\nmv \"$0.part\" \"$0.started\"\n").expect("the editor");
    std::fs::set_permissions(&editor, std::fs::Permissions::from_mode(0o755)).expect("an editor that starts");
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=Editor\nExec={} %f\nMimeType=text/plain;\n",
        editor.display()
    );
    std::fs::write(applications.join("editor.desktop"), entry).expect("the entry of the editor");
    std::fs::write(config.join("mimeapps.list"), "[Default Applications]\ntext/plain=editor.desktop\n").expect("the default editor");
    command.env("SNAP", "/snap/code/1").env_remove("DBUS_SYSTEM_BUS_ADDRESS");
}

#[cfg(target_os = "linux")]
fn opened_as_the_user_started_ownmcp(home: &Home, guide: &Guide) {
    let started = std::fs::read_to_string(home.path().join("editor.started")).expect("the editor started");
    let has = |wanted: &str| started.lines().any(|line| line == wanted);
    assert!(
        has(&format!("file={}", guide.0.join("start-fresh.txt").display())),
        "the editor got another file: {started}"
    );
    assert!(has("SNAP=/snap/code/1"), "the editor lost a variable of the user: {started}");
    assert!(!started.contains("DBUS_SYSTEM_BUS_ADDRESS="), "the editor got a variable of OwnMCP: {started}");
}

fn start(remote: &str, mode: &str) -> (Home, Shell, Arc<Mutex<Vec<String>>>) {
    let home = home(&format!("grants-{mode}"));
    let mut command = shell(&home);
    #[cfg(target_os = "linux")]
    with_an_editor(&home, &mut command);
    let mut child = command
        .env("OWNMCP_PROBE_REMOTE", remote)
        .env("OWNMCP_PROBE_MODE", mode)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap_or_else(|error| panic!("the shell does not start: {error}"));
    let stderr = child.stderr.take().unwrap_or_else(|| panic!("the shell has no stderr"));
    let lines = Arc::new(Mutex::new(Vec::new()));
    let written = Arc::clone(&lines);
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            written.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(line);
        }
    });
    let shell = home.shell(child);
    (home, shell, lines)
}

fn outcome<'a>(lines: &'a [String], name: &str) -> &'a str {
    let prefix = format!("shown probe {name} ");
    lines
        .iter()
        .find_map(|line| line.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("the probe reported no outcome for {name} in {lines:#?}"))
}

fn position(lines: &[String], after: usize, wanted: impl Fn(&str) -> bool) -> usize {
    lines
        .iter()
        .skip(after)
        .position(|line| wanted(line))
        .map(|index| index + after)
        .unwrap_or_else(|| panic!("no expected line after line {after} in {lines:#?}"))
}

fn released(line: &str) -> Option<[usize; 3]> {
    let mut counts = line.strip_prefix("released ")?.split(' ').skip(1).step_by(2).map(|count| count.parse().ok());
    Some([counts.next()??, counts.next()??, counts.next()??])
}

#[cfg(target_os = "linux")]
fn private_data(home: &Home) {
    use std::os::unix::fs::PermissionsExt;
    let data = home.path().join("data/dev.ownmcp.desktop");
    let mode = std::fs::metadata(&data).map(|metadata| metadata.permissions().mode() & 0o777).ok();
    assert_eq!(mode, Some(0o700), "the app data directory {} has another mode", data.display());
}

#[cfg(not(target_os = "linux"))]
fn private_data(_: &Home) {}

#[test]
fn the_main_view_reaches_exactly_its_nine_commands_and_the_drag_and_a_remote_document_reaches_none() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let (remote, outcomes) = fixture();
    #[cfg(target_os = "linux")]
    let guide = Guide::beside_the_shell();
    let (home, _shell, lines) = start(&remote, "commands");
    let deadline = std::time::Instant::now() + COLD_START;
    while !lines
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .iter()
        .any(|line| line == "started")
    {
        assert!(std::time::Instant::now() < deadline, "the shell wrote no started line within {COLD_START:?}");
        std::thread::sleep(Duration::from_millis(100));
    }
    private_data(&home);
    let reported = outcomes.recv_timeout(COLD_START);
    std::thread::sleep(Duration::from_secs(2));
    let lines = lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    let reported = reported.unwrap_or_else(|_| panic!("the remote document reported nothing within {COLD_START:?}: {lines:#?}"));

    for name in COMMANDS {
        match REFUSED.iter().find(|(refused, _)| *refused == name) {
            Some((_, expected)) => assert_eq!(outcome(&lines, name), *expected, "the main view got another answer from {name}: {lines:#?}"),
            None => assert!(outcome(&lines, name).starts_with("ok "), "the main view got no result from {name}: {lines:#?}"),
        }
        assert!(lines.contains(&format!("entered {name}")), "the handler never received {name}: {lines:#?}");
    }
    #[cfg(target_os = "linux")]
    opened_as_the_user_started_ownmcp(&home, &guide);
    assert_eq!(
        outcome(&lines, DRAG),
        "refused window not found",
        "the main view got another answer from {DRAG}: {lines:#?}"
    );
    for name in OUTSIDERS {
        assert!(outcome(&lines, name).contains("not allowed"), "the main view reached {name}: {lines:#?}");
    }
    let entered: Vec<&str> = lines.iter().filter_map(|line| line.strip_prefix("entered ")).collect();
    assert!(
        entered.iter().all(|name| COMMANDS.contains(name)),
        "the handler received an outsider: {entered:?}"
    );
    assert_eq!(
        entered.iter().filter(|name| **name == "shown").count(),
        lines.iter().filter(|line| line.starts_with("shown ")).count(),
        "the handler entries and the shown lines differ: {lines:#?}"
    );

    let kept = outcome(&lines, "rpc_open").trim_start_matches("ok ").split(' ').next().unwrap_or_default();
    let probed = position(&lines, 0, |line| line.starts_with("shown probe plugin:window|set_position "));
    let reload = position(&lines, probed, |line| released(line).is_some());
    let [phases, connections, links] = released(&lines[reload]).unwrap_or_default();
    assert!(phases > 0 && connections > 0 && links == 1, "the reload released too little: {lines:#?}");
    position(&lines, probed, |line| line == format!("settled rpc {kept}"));
    let reloaded = position(&lines, reload, |line| line.starts_with("shown probe reloaded"));
    assert!(
        outcome(&lines[reloaded..], "reopened").starts_with("ok "),
        "the reloaded view opened no connection: {lines:#?}"
    );

    let location = position(&lines, reloaded, |line| line.starts_with("shown probe location "));
    let path = lines[location]
        .strip_prefix(&format!("shown probe location {BUNDLED}"))
        .unwrap_or_else(|| panic!("the main view left the bundled origin: {lines:#?}"));
    assert!(path.is_empty() || path.starts_with('/'), "the main view left the bundled origin: {lines:#?}");

    let navigated = position(&lines, location, |line| released(line).is_some());
    assert!(
        !lines[navigated..].iter().any(|line| line.starts_with("entered ")),
        "the handler received a call from the remote document: {lines:#?}"
    );
    let remote: Vec<(&str, &str)> = reported.lines().filter_map(|line| line.split_once(' ')).collect();
    assert_eq!(
        remote.iter().map(|(name, _)| *name).collect::<Vec<_>>(),
        [&COMMANDS[..], &[DRAG]].concat(),
        "the remote document reported other commands: {reported}"
    );
    assert!(
        remote
            .iter()
            .all(|(_, outcome)| *outcome == "absent" || (outcome.starts_with("refused") && outcome.contains("not allowed"))),
        "the remote document reached a command: {reported}"
    );
}

fn until(lines: &Mutex<Vec<String>>, within: Duration, what: &str, found: impl Fn(&[String]) -> bool) -> Vec<String> {
    let deadline = std::time::Instant::now() + within;
    loop {
        let seen = lines.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
        if found(&seen) {
            return seen;
        }
        assert!(std::time::Instant::now() < deadline, "no {what} within {within:?}: {seen:#?}");
        std::thread::sleep(Duration::from_millis(100));
    }
}

#[test]
fn a_link_pending_across_a_reload_of_the_main_view_is_shown_and_retired_once() {
    let _one = ONE_SHELL.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    let (home, _shell, lines) = start("", "pending");
    until(&lines, COLD_START, "listening probe", |seen| {
        seen.iter().any(|line| line == "shown probe listening")
    });
    let mut forwarding = shell(&home)
        .arg("ownmcp://integration/pending")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap_or_else(|error| panic!("the second shell does not start: {error}"));
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    let forwarded = loop {
        if let Some(status) = forwarding
            .try_wait()
            .unwrap_or_else(|error| panic!("the second shell cannot be awaited: {error}"))
        {
            break status;
        }
        if std::time::Instant::now() > deadline {
            let _ = forwarding.kill();
            let _ = forwarding.wait();
            panic!("the second shell ran longer than 60 s");
        }
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(forwarded.success(), "the second shell ended with {forwarded}");
    let shown = |line: &str, path: &str| {
        line.strip_prefix("shown ")
            .is_some_and(|rest| rest == path || rest.starts_with(&format!("{path} ")))
    };
    let seen = until(&lines, Duration::from_secs(60), "neutral view after the pending link", |seen| {
        seen.iter()
            .position(|line| shown(line, "/integration/pending"))
            .is_some_and(|at| seen[at..].iter().any(|line| shown(line, "/settings")))
    });
    let received = position(&seen, 0, |line| line == "shown probe received");
    let reload = position(&seen, received, |line| released(line).is_some());
    position(&seen, reload, |line| shown(line, "/integration/pending"));
    let counted = |prefix: &str| seen.iter().filter(|line| line.starts_with(prefix)).cloned().collect::<Vec<_>>();
    assert_eq!(
        (
            counted("admitted "),
            counted("retired "),
            seen.iter().filter(|line| shown(line, "/integration/pending")).count()
        ),
        (vec!["admitted 1".to_owned()], vec!["retired 1".to_owned()], 1),
        "the pending link was not shown and retired exactly once: {seen:#?}"
    );
}

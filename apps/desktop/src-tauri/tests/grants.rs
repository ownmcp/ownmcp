use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const COLD_START: Duration = Duration::from_secs(600);
const COMMANDS: [&str; 8] = ["links", "links_applied", "shown", "phases", "phases_close", "rpc_open", "rpc_send", "rpc_close"];
const OUTSIDERS: [&str; 2] = ["quit", "plugin:window|show"];
const BUNDLED: &str = if cfg!(windows) { "http://tauri.localhost" } else { "tauri://localhost" };

struct Shell(Child);

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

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

fn start(remote: &str) -> (Shell, Arc<Mutex<Vec<String>>>, PathBuf) {
    let base = if cfg!(windows) { std::env::temp_dir() } else { PathBuf::from("/tmp") };
    let home = base.join(format!("ownmcp-grants-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&home);
    std::fs::create_dir(&home).unwrap_or_else(|error| panic!("the test cannot create {}: {error}", home.display()));
    let mut child = Command::new(SHELL)
        .env("HOME", &home)
        .env("XDG_DATA_HOME", home.join("data"))
        .env("XDG_CONFIG_HOME", home.join("config"))
        .env("XDG_CACHE_HOME", home.join("cache"))
        .env("OWNMCP_PROBE_REMOTE", remote)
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
    (Shell(child), lines, home)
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
fn private_data(home: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let data = home.join("data/dev.ownmcp.desktop");
    let mode = std::fs::metadata(&data).map(|metadata| metadata.permissions().mode() & 0o777).ok();
    assert_eq!(mode, Some(0o700), "the app data directory {} has another mode", data.display());
}

#[cfg(not(target_os = "linux"))]
fn private_data(_: &std::path::Path) {}

#[test]
fn the_main_view_reaches_exactly_its_eight_commands_and_a_remote_document_reaches_none() {
    let (remote, outcomes) = fixture();
    let (_shell, lines, home) = start(&remote);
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
        assert!(outcome(&lines, name).starts_with("ok "), "the main view got no result from {name}: {lines:#?}");
        assert!(lines.contains(&format!("entered {name}")), "the handler never received {name}: {lines:#?}");
    }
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
    let probed = position(&lines, 0, |line| line.starts_with("shown probe plugin:window|show "));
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
        COMMANDS,
        "the remote document reported other commands: {reported}"
    );
    assert!(
        remote
            .iter()
            .all(|(_, outcome)| *outcome == "absent" || (outcome.starts_with("refused") && outcome.contains("not allowed"))),
        "the remote document reached a command: {reported}"
    );
}

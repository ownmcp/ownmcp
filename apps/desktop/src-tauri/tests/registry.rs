#[path = "registry/server.rs"]
mod server;

use serde_json::{Value, json};
use server::{Served, TARGET, recipes_of};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};
use std::{env, fs, thread};

const SHELL: &str = env!("CARGO_BIN_EXE_ownmcp");
const IDENTIFIER: &str = "dev.ownmcp.desktop";
const ANSWERS: &str = "OWNMCP_REGISTRY_ANSWERS";
const ADDRESS: &str = "127.0.0.1:31812";
const FIRST: &str = "registry-first";
const NEWS: &str = "registry-news";
const COLD_START: Duration = Duration::from_secs(600);
const WITHIN: Duration = Duration::from_secs(10);
const SLOW_QUITS: usize = 5;

fn say(line: &str) {
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{line}").and_then(|()| stdout.flush()).expect("the shell reads");
}

fn ask(method: &str) {
    say(&json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": {} }).to_string());
}

fn engine() {
    let mut answers = fs::File::create(env::var_os(ANSWERS).expect("the test names the file")).expect("the record of the answers");
    let mut later = ["registry.refresh"].into_iter();
    say("ready registry-fixture");
    ask("registry.show");
    for line in std::io::stdin().lock().lines().map_while(Result::ok) {
        if line == "ping" {
            say("pong");
        } else if line.starts_with('{') {
            let reply: Value = serde_json::from_str(&line).expect("a reply");
            writeln!(answers, "{}", reply["result"]).expect("the record takes an answer");
            thread::sleep(Duration::from_millis(20));
            ask(later.next().unwrap_or("registry.show"));
        }
    }
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|byte| format!("{byte:02x}")).collect()
}

fn name_of(scenario: &str) -> String {
    format!("{}.json", digest(&recipes_of(scenario)))
}

fn names(answer: &Value, scenario: &str) -> bool {
    answer["file"]["sha256"] == digest(&recipes_of(scenario))
}

struct Device {
    home: PathBuf,
    installed: PathBuf,
    registry: PathBuf,
}

impl Drop for Device {
    fn drop(&mut self) {
        self.clear();
    }
}

impl Device {
    fn new() -> Device {
        let scratch = if cfg!(windows) { env::temp_dir() } else { PathBuf::from("/tmp") };
        let home = scratch.join(format!("ownmcp-registry-{}", std::process::id()));
        let data = if cfg!(windows) {
            PathBuf::from(env::var_os("APPDATA").expect("Windows names the data folder"))
        } else if cfg!(target_os = "macos") {
            home.join("Library/Application Support")
        } else {
            home.join("data")
        };
        let registry = data.join(IDENTIFIER).join("registry");
        assert!(
            env::var_os("CI").is_some() || !registry.exists(),
            "this test deletes {}, which can belong to an installed OwnMCP. Run it in CI or as another user.",
            registry.display()
        );
        let device = Device {
            home,
            installed: Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("registry-{}", std::process::id())),
            registry,
        };
        device.clear();
        fs::create_dir_all(&device.home).expect("the home of the test");
        fs::create_dir_all(&device.installed).expect("the folder of the app");
        fs::hard_link(SHELL, device.program("ownmcp")).expect("a link to the app");
        fs::hard_link(env::current_exe().expect("the test binary"), device.program("ownmcp-engine")).expect("a link to the engine");
        device
    }

    fn clear(&self) {
        for folder in [&self.registry, &self.installed, &self.home] {
            let started = Instant::now();
            while folder.exists() && started.elapsed() < WITHIN {
                let _ = fs::remove_dir_all(folder);
                thread::sleep(Duration::from_millis(500));
            }
        }
    }

    fn program(&self, name: &str) -> PathBuf {
        self.installed.join(format!("{name}{}", env::consts::EXE_SUFFIX))
    }

    fn line(&self) -> PathBuf {
        self.registry.join("1")
    }

    fn files(&self) -> Vec<String> {
        let entries = fs::read_dir(self.line()).expect("the folder of the line");
        let names = entries.map(|entry| entry.expect("an entry").file_name().to_string_lossy().into_owned());
        let mut files: Vec<String> = names.filter(|name| !["trust", "state.json"].contains(&name.as_str())).collect();
        files.sort();
        files
    }

    fn holds_only_the_first_file(&self) {
        assert_eq!(self.files(), [name_of(FIRST)]);
        assert_eq!(fs::read(self.line().join(name_of(FIRST))).expect("the first file"), recipes_of(FIRST));
        let state = fs::read(self.line().join("state.json")).expect("state.json");
        assert!(names(&serde_json::from_slice(&state).expect("state.json is whole"), FIRST));
    }

    fn starts(&self) -> Shell {
        let answers = self.home.join("answers");
        let _ = fs::remove_file(&answers);
        let mut child = Command::new(self.program("ownmcp"))
            .arg("--background")
            .env("HOME", &self.home)
            .env("XDG_DATA_HOME", self.home.join("data"))
            .env("WEBVIEW2_USER_DATA_FOLDER", self.home.join("webview"))
            .env("XDG_CONFIG_HOME", self.home.join("config"))
            .env("XDG_CACHE_HOME", self.home.join("cache"))
            .env("WEBKIT_DISABLE_DMABUF_RENDERER", "1")
            .env("OWNMCP_PROBE_MODE", "driver")
            .env(ANSWERS, &answers)
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the app starts");
        let stderr = child.stderr.take().expect("the app has a stderr");
        let lines = Arc::new(Mutex::new(Vec::new()));
        let written = Arc::clone(&lines);
        thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                written.lock().unwrap_or_else(PoisonError::into_inner).push(line);
            }
        });
        let mut shell = Shell { child, lines, answers };
        shell.until("started app", |shell| shell.seen().iter().any(|line| line == "started"));
        shell
    }
}

struct Shell {
    child: Child,
    lines: Arc<Mutex<Vec<String>>>,
    answers: PathBuf,
}

impl Drop for Shell {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Shell {
    fn seen(&self) -> Vec<String> {
        self.lines.lock().unwrap_or_else(PoisonError::into_inner).clone()
    }

    fn answers(&self) -> Vec<Value> {
        let record = fs::read_to_string(&self.answers).unwrap_or_default();
        record.lines().filter_map(|line| serde_json::from_str(line).ok()).collect()
    }

    fn until(&mut self, what: &str, done: impl Fn(&Shell) -> bool) {
        let started = Instant::now();
        while !done(self) {
            let ended = self.child.try_wait().expect("the app can be awaited");
            let waits = ended.is_none() && started.elapsed() < COLD_START;
            let last = self.answers().pop();
            assert!(waits, "no {what}: the app ended with {ended:?}, last answer {last:?}, {:#?}", self.seen());
            thread::sleep(Duration::from_millis(20));
        }
    }

    fn until_the_run_ends(&mut self) -> Value {
        let ended = |answers: &[Value]| answers.len() > 2 && answers.last().is_some_and(|answer| answer["running"] == false);
        self.until("end of the run", |shell| ended(&shell.answers()));
        self.answers().pop().expect("an answer")
    }

    fn quits(mut self) -> Duration {
        let mut input = self.child.stdin.take().expect("the app has a stdin");
        let asked = Instant::now();
        writeln!(input, "quit").and_then(|()| input.flush()).expect("the driver takes the step");
        loop {
            if let Some(status) = self.child.try_wait().expect("the app can be awaited") {
                let took = asked.elapsed();
                assert_eq!(status.code(), Some(0), "{:#?}", self.seen());
                return took;
            }
            assert!(asked.elapsed() < WITHIN, "the app still runs {WITHIN:?} after quit: {:#?}", self.seen());
            thread::sleep(Duration::from_millis(2));
        }
    }
}

fn quits_in_the_middle_of_the_file(device: &Device, server: &Served) -> Duration {
    server.trickled.store(0, Ordering::SeqCst);
    let mut shell = device.starts();
    shell.until("first bytes of the news", |_| server.trickled.load(Ordering::SeqCst) > 0);
    shell.until("answer about the run", |shell| shell.answers().len() > 2);
    let answers = shell.answers();
    assert!(names(&answers[0], FIRST) && answers[0]["running"] == false, "{answers:?}");
    assert!(answers.last().is_some_and(|answer| answer["running"] == true), "{answers:?}");
    let took = shell.quits();
    assert!(server.trickled.load(Ordering::SeqCst) < recipes_of(NEWS).len() / 2);
    device.holds_only_the_first_file();
    took
}

fn main() {
    if env::args().nth(1).as_deref() == Some("daemon") {
        return engine();
    }
    let listener = TcpListener::bind(ADDRESS).expect("the address of debug builds is free");
    let server = Served::start(listener, FIRST);
    let device = Device::new();

    let mut shell = device.starts();
    assert!(names(&shell.until_the_run_ends(), FIRST));
    let mut idle = vec![shell.quits()];
    device.holds_only_the_first_file();

    server.serve(NEWS);
    server.slow.store(true, Ordering::SeqCst);
    let busy: Vec<Duration> = (0..SLOW_QUITS).map(|_| quits_in_the_middle_of_the_file(&device, &server)).collect();

    server.slow.store(false, Ordering::SeqCst);
    let loads = server.asked(TARGET);
    let mut shell = device.starts();
    let last = shell.until_the_run_ends();
    let before = &shell.answers()[0];
    assert!(names(before, FIRST) && before["running"] == false, "{before}");
    assert!(names(&last, NEWS) && last.get("failure").is_none(), "{last}");
    assert_eq!(server.asked(TARGET), loads + 1);
    assert_eq!(fs::read(device.line().join(name_of(NEWS))).expect("the news"), recipes_of(NEWS));
    idle.push(shell.quits());

    println!("from quit to the end of the app: without a run {idle:?}, during a run {busy:?}");
}

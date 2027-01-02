use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::io::{AsyncReadExt, AsyncWriteExt, WriteHalf};

const PREFACE: &[u8] = b"ownmcp rpc\n";

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
#[cfg(windows)]
type Stream = tokio::net::windows::named_pipe::NamedPipeClient;

pub struct Proof {
    pub engine: u32,
    pub key: ownmcp_supervisor::Key,
}

fn preface(engine: Option<&Engine>, proof: Option<&Proof>) -> Vec<u8> {
    let known = proof.filter(|proof| engine.is_some_and(|engine| engine.pid == proof.engine));
    known.map_or_else(|| PREFACE.to_vec(), |proof| format!("ownmcp rpc key={}\n", proof.key.reveal()).into_bytes())
}

pub struct Engine {
    pub pid: u32,
    #[cfg(windows)]
    pub process: std::os::windows::io::OwnedHandle,
}

struct Connection {
    engine: Option<Engine>,
    outgoing: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
    reader: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Default)]
struct State {
    page: u64,
    admitted: HashMap<u32, u64>,
    connections: HashMap<u32, Connection>,
}

#[derive(Default)]
pub struct Bridge {
    next: AtomicU32,
    state: Mutex<State>,
}

const RELOADED: &str = "The view loaded another page.";

#[cfg(unix)]
async fn dial(endpoint: &str) -> std::io::Result<(Stream, Option<Engine>)> {
    let stream = Stream::connect(endpoint).await?;
    let engine = stream
        .peer_cred()
        .ok()
        .and_then(|server| server.pid()?.try_into().ok())
        .map(|pid| Engine { pid });
    Ok((stream, engine))
}

#[cfg(windows)]
const BUSY_WINDOW: std::time::Duration = std::time::Duration::from_secs(2);

#[cfg(windows)]
const BUSY_PAUSE: std::time::Duration = std::time::Duration::from_millis(20);

#[cfg(windows)]
async fn free_instance(endpoint: &str) -> std::io::Result<Stream> {
    use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;
    let end = std::time::Instant::now() + BUSY_WINDOW;
    loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint) {
            Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) && std::time::Instant::now() + BUSY_PAUSE <= end => {
                tokio::time::sleep(BUSY_PAUSE).await;
            }
            tried => return tried,
        }
    }
}

#[cfg(windows)]
async fn dial(endpoint: &str) -> std::io::Result<(Stream, Option<Engine>)> {
    let pipe = free_instance(endpoint).await?;
    match crate::pipe::engine_of(endpoint, &pipe) {
        Some(engine) => Ok((pipe, Some(engine))),
        None => Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Another user serves the pipe of the engine.",
        )),
    }
}

async fn pump(mut writer: WriteHalf<Stream>, mut outgoing: tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>) {
    while let Some(bytes) = outgoing.recv().await {
        if writer.write_all(&bytes).await.is_err() {
            return;
        }
    }
    let _ = writer.shutdown().await;
}

impl Bridge {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn admit(&self, channel: u32) -> bool {
        let mut state = self.state();
        let page = state.page;
        match state.admitted.entry(channel) {
            Entry::Vacant(entry) => {
                entry.insert(page);
                true
            }
            Entry::Occupied(_) => false,
        }
    }

    pub async fn open(&self, incoming: Channel<InvokeResponseBody>, endpoint: Option<String>, proof: Option<Proof>) -> Result<u32, String> {
        let page = self.state().admitted.remove(&incoming.id()).ok_or(RELOADED)?;
        let endpoint = endpoint.ok_or("The engine is not ready.")?;
        self.connect(&endpoint, proof.as_ref(), incoming, page).await.map_err(|error| error.to_string())
    }

    async fn connect(&self, endpoint: &str, proof: Option<&Proof>, incoming: Channel<InvokeResponseBody>, page: u64) -> std::io::Result<u32> {
        let (mut stream, engine) = dial(endpoint).await?;
        stream.write_all(&preface(engine.as_ref(), proof)).await?;
        let (mut reader, writer) = tokio::io::split(stream);
        let mut state = self.state();
        if state.page != page {
            return Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, RELOADED));
        }
        let (outgoing, queued) = tokio::sync::mpsc::unbounded_channel();
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        tauri::async_runtime::spawn(pump(writer, queued));
        let reader = tauri::async_runtime::spawn(async move {
            #[cfg(feature = "webview-probe")]
            let _settled = crate::probe::Settled(id);
            let mut buffer = vec![0; 64 * 1024];
            while let Ok(read) = reader.read(&mut buffer).await {
                if read == 0 || incoming.send(InvokeResponseBody::Raw(buffer[..read].to_vec())).is_err() {
                    break;
                }
            }
            let _ = incoming.send(InvokeResponseBody::Raw(Vec::new()));
        });
        state.connections.insert(id, Connection { engine, outgoing, reader });
        Ok(id)
    }

    pub fn send(&self, id: u32, bytes: Vec<u8>) -> bool {
        self.state()
            .connections
            .get(&id)
            .is_some_and(|connection| connection.outgoing.send(bytes).is_ok())
    }

    pub fn allow_front(&self, allow: impl FnOnce(u32)) {
        let state = self.state();
        let newest = state.connections.iter().max_by_key(|(id, _)| **id);
        if let Some(engine) = newest.and_then(|(_, connection)| connection.engine.as_ref()) {
            allow(engine.pid);
        }
    }

    pub fn retire(&self) -> usize {
        let mut state = self.state();
        state.page += 1;
        let connections = std::mem::take(&mut state.connections);
        connections.values().for_each(|connection| connection.reader.abort());
        connections.len()
    }

    pub fn close(&self, id: u32) {
        self.state().connections.remove(&id);
    }

    #[cfg(test)]
    fn admissions(&self) -> usize {
        self.state().admitted.len()
    }
}

#[cfg(all(test, unix))]
mod admission {
    use super::{Bridge, Connection, Engine, Proof};
    use ownmcp_supervisor::Key;
    use std::io::{BufRead, BufReader};
    use std::os::unix::net::UnixListener;
    use tauri::ipc::Channel;
    use tempfile::TempDir;

    fn engine() -> (String, (UnixListener, TempDir)) {
        let folder = tempfile::Builder::new()
            .prefix("ownmcp-bridge-")
            .tempdir()
            .unwrap_or_else(|error| panic!("the test cannot create a folder: {error}"));
        let path = folder.path().join("engine.sock");
        let listener = UnixListener::bind(&path).unwrap_or_else(|error| panic!("the test cannot listen: {error}"));
        (path.to_string_lossy().into_owned(), (listener, folder))
    }

    fn opened(bridge: &Bridge, admitted: bool, retired: bool, endpoint: Option<String>) -> Result<u32, String> {
        let incoming = Channel::new(|_| Ok(()));
        if admitted {
            bridge.admit(incoming.id());
        }
        if retired {
            bridge.retire();
        }
        tauri::async_runtime::block_on(bridge.open(incoming, endpoint, None))
    }

    #[test]
    fn an_open_admitted_before_a_page_load_gets_no_connection() {
        let (endpoint, _engine) = engine();
        let bridge = Bridge::default();
        let refused = [
            opened(&bridge, true, true, Some(endpoint.clone())),
            opened(&bridge, false, false, Some(endpoint)),
        ];
        assert_eq!(refused, [Err(super::RELOADED.into()), Err(super::RELOADED.into())]);
        assert_eq!((bridge.retire(), bridge.admissions()), (0, 0));
    }

    #[test]
    fn an_open_admitted_on_the_current_page_connects() {
        let (endpoint, _engine) = engine();
        let bridge = Bridge::default();
        let opened = opened(&bridge, true, false, Some(endpoint)).unwrap_or_else(|error| panic!("the open failed: {error}"));
        assert!(bridge.send(opened, vec![1]));
        assert_eq!((bridge.retire(), bridge.admissions()), (1, 0));
    }

    fn first_line(proof: Option<Proof>) -> String {
        let (endpoint, (listener, _folder)) = engine();
        let bridge = Bridge::default();
        let incoming = Channel::new(|_| Ok(()));
        bridge.admit(incoming.id());
        tauri::async_runtime::block_on(bridge.open(incoming, Some(endpoint), proof)).unwrap_or_else(|error| panic!("the open failed: {error}"));
        let (stream, _) = listener.accept().unwrap_or_else(|error| panic!("nobody called: {error}"));
        let mut line = String::new();
        BufReader::new(stream)
            .read_line(&mut line)
            .unwrap_or_else(|error| panic!("the call is unreadable: {error}"));
        line
    }

    #[test]
    fn the_key_goes_to_the_process_that_got_it_alone() {
        let key = Key::random().unwrap_or_else(|| panic!("the system gave no key"));
        let to = |engine| first_line(Some(Proof { engine, key: key.clone() }));
        let own = std::process::id();
        assert_eq!(
            (to(own), to(own + 1), first_line(None)),
            (
                format!("ownmcp rpc key={}\n", key.reveal()),
                "ownmcp rpc\n".to_owned(),
                "ownmcp rpc\n".to_owned()
            )
        );
    }

    #[test]
    fn a_second_admission_of_a_pending_channel_keeps_the_first_page() {
        let (endpoint, _engine) = engine();
        let bridge = Bridge::default();
        let incoming = Channel::new(|_| Ok(()));
        let first = bridge.admit(incoming.id());
        bridge.retire();
        let second = bridge.admit(incoming.id());
        let opened = tauri::async_runtime::block_on(bridge.open(incoming, Some(endpoint), None));
        assert_eq!((first, second, opened), (true, false, Err(super::RELOADED.into())));
    }

    #[test]
    fn the_newest_connection_names_the_engine_that_may_come_to_the_front() {
        let bridge = Bridge::default();
        for (id, pid) in [(7, 70), (9, 90), (8, 80)] {
            let (outgoing, _) = tokio::sync::mpsc::unbounded_channel();
            let reader = tauri::async_runtime::spawn(async {});
            let engine = Some(Engine { pid });
            bridge.state().connections.insert(id, Connection { engine, outgoing, reader });
        }
        let mut allowed = Vec::new();
        bridge.allow_front(|pid| allowed.push(pid));
        bridge.close(9);
        bridge.allow_front(|pid| allowed.push(pid));
        assert_eq!(allowed, [90, 80]);
    }

    #[test]
    fn an_open_without_an_engine_leaves_no_admission() {
        let bridge = Bridge::default();
        let refused: Vec<Result<u32, String>> = (0..3).map(|_| opened(&bridge, true, false, None)).collect();
        assert_eq!(refused, vec![Err("The engine is not ready.".to_owned()); 3]);
        assert_eq!(bridge.admissions(), 0);
    }
}

#[cfg(all(test, windows))]
pub mod tests {
    use super::{Bridge, PREFACE, RELOADED};
    use std::sync::Arc;
    use std::time::{Duration, Instant};
    use tauri::ipc::Channel;
    use tokio::io::AsyncReadExt;
    use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_PIPE_BUSY, LocalFree};
    use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    pub fn user() -> String {
        crate::pipe::current_user().unwrap_or_else(|| panic!("the SID of the current user is unreadable"))
    }

    pub fn server(name: &str) -> NamedPipeServer {
        instance(name, true)
    }

    fn instance(name: &str, first: bool) -> NamedPipeServer {
        let owner = user();
        let sddl: Vec<u16> = format!("O:{owner}D:P(A;;GA;;;{owner})").encode_utf16().chain([0]).collect();
        let mut descriptor = std::ptr::null_mut();
        let converted = unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl.as_ptr(), SDDL_REVISION_1, &mut descriptor, std::ptr::null_mut()) };
        assert_ne!(converted, 0, "the test cannot build the security descriptor");
        let mut attributes = SECURITY_ATTRIBUTES {
            nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: descriptor,
            bInheritHandle: 0,
        };
        let server = unsafe {
            ServerOptions::new()
                .first_pipe_instance(first)
                .create_with_security_attributes_raw(name, (&raw mut attributes).cast())
        }
        .unwrap_or_else(|error| panic!("the test cannot create {name}: {error}"));
        unsafe { LocalFree(descriptor) };
        server
    }

    async fn first_bytes(mut server: NamedPipeServer) -> Vec<u8> {
        let mut seen = Vec::new();
        if server.connect().await.is_err() {
            return seen;
        }
        let mut buffer = [0; 64];
        while seen.len() < PREFACE.len() {
            match server.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => seen.extend_from_slice(&buffer[..read]),
            }
        }
        seen
    }

    fn error_of<T>(tried: std::io::Result<T>) -> Option<u32> {
        tried.err().and_then(|error| error.raw_os_error()).map(i32::cast_unsigned)
    }

    fn taken(name: &str) -> NamedPipeClient {
        let holder = ClientOptions::new()
            .open(name)
            .unwrap_or_else(|error| panic!("the test cannot take the instance of {name}: {error}"));
        assert_eq!(error_of(ClientOptions::new().open(name)), Some(ERROR_PIPE_BUSY), "{name} has a free instance");
        holder
    }

    async fn served(name: String) -> (bool, Vec<u8>, Vec<u32>) {
        answered(&name, tauri::async_runtime::spawn(first_bytes(server(&name)))).await
    }

    async fn served_after_a_wait(name: String) -> (bool, Vec<u8>, Vec<u32>) {
        let _first = server(&name);
        let _holder = taken(&name);
        let freed = name.clone();
        let next = async move {
            tokio::time::sleep(Duration::from_millis(300)).await;
            first_bytes(instance(&freed, false)).await
        };
        answered(&name, tauri::async_runtime::spawn(next)).await
    }

    async fn answered(name: &str, reading: tauri::async_runtime::JoinHandle<Vec<u8>>) -> (bool, Vec<u8>, Vec<u32>) {
        let bridge = Bridge::default();
        let opened = bridge.connect(name, None, Channel::new(|_| Ok(())), 0).await.is_ok();
        let mut allowed = Vec::new();
        bridge.allow_front(|pid| allowed.push(pid));
        let seen = tokio::time::timeout(std::time::Duration::from_secs(10), reading)
            .await
            .unwrap_or_else(|_| panic!("the pipe server read nothing within 10 s"))
            .unwrap_or_else(|error| panic!("the pipe server failed: {error}"));
        (opened, seen, allowed)
    }

    #[test]
    fn a_pipe_whose_name_carries_another_users_sid_gets_no_byte_and_no_right_to_the_front() {
        let name = format!(r"\\.\pipe\ownmcp-bridge-{}-S-1-5-18", std::process::id());
        assert_eq!(tauri::async_runtime::block_on(served(name)), (false, Vec::new(), Vec::new()));
    }

    #[test]
    fn the_pipe_of_the_current_user_gets_the_preface_and_its_process_the_right_to_the_front() {
        let name = format!(r"\\.\pipe\ownmcp-bridge-{}-{}", std::process::id(), user());
        assert_eq!(tauri::async_runtime::block_on(served(name)), (true, PREFACE.to_vec(), vec![std::process::id()]));
    }

    #[test]
    fn a_call_arrives_at_a_busy_pipe_that_gets_a_free_instance() {
        let name = format!(r"\\.\pipe\ownmcp-busy-{}-{}", std::process::id(), user());
        assert_eq!(
            tauri::async_runtime::block_on(served_after_a_wait(name)),
            (true, PREFACE.to_vec(), vec![std::process::id()])
        );
    }

    #[test]
    fn a_busy_pipe_whose_name_carries_another_users_sid_gets_no_byte_once_it_is_free() {
        let name = format!(r"\\.\pipe\ownmcp-busy-{}-S-1-5-18", std::process::id());
        assert_eq!(tauri::async_runtime::block_on(served_after_a_wait(name)), (false, Vec::new(), Vec::new()));
    }

    async fn failure(name: &str) -> (Option<u32>, Duration) {
        let started = Instant::now();
        let bridge = Bridge::default();
        let call = bridge.connect(name, None, Channel::new(|_| Ok(())), 0);
        let tried = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .unwrap_or_else(|_| panic!("the call to {name} did not end within 10 s"));
        (error_of(tried), started.elapsed())
    }

    #[test]
    fn a_call_to_a_pipe_that_stays_busy_fails_after_two_seconds() {
        let name = format!(r"\\.\pipe\ownmcp-full-{}-{}", std::process::id(), user());
        let (error, waited) = tauri::async_runtime::block_on(async {
            let _server = server(&name);
            let _holder = taken(&name);
            failure(&name).await
        });
        assert_eq!(error, Some(ERROR_PIPE_BUSY));
        assert!(
            (Duration::from_millis(1_900)..Duration::from_secs(4)).contains(&waited),
            "the call waited {waited:?}"
        );
    }

    #[test]
    fn a_call_to_an_absent_pipe_fails_at_once() {
        let name = format!(r"\\.\pipe\ownmcp-absent-{}-{}", std::process::id(), user());
        let (error, waited) = tauri::async_runtime::block_on(failure(&name));
        assert_eq!(error, Some(ERROR_FILE_NOT_FOUND));
        assert!(waited < Duration::from_secs(1), "the call waited {waited:?}");
    }

    fn calling(bridge: &Arc<Bridge>, name: &str) -> tauri::async_runtime::JoinHandle<Result<(), String>> {
        let (bridge, name) = (bridge.clone(), name.to_owned());
        tauri::async_runtime::spawn(async move {
            let opened = bridge.connect(&name, None, Channel::new(|_| Ok(())), 0).await;
            opened.map(drop).map_err(|error| error.to_string())
        })
    }

    #[test]
    fn three_calls_at_once_arrive_at_a_server_with_one_free_instance() {
        let name = format!(r"\\.\pipe\ownmcp-three-{}-{}", std::process::id(), user());
        let (opened, seen) = tauri::async_runtime::block_on(async {
            let mut free = server(&name);
            let listened = name.clone();
            let serving = tauri::async_runtime::spawn(async move {
                let mut readings = Vec::new();
                for _ in 0..3 {
                    free.connect().await.unwrap_or_else(|error| panic!("the server got no client: {error}"));
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    let taken = std::mem::replace(&mut free, instance(&listened, false));
                    readings.push(tauri::async_runtime::spawn(first_bytes(taken)));
                }
                let mut seen = Vec::new();
                for reading in readings {
                    seen.push(reading.await.unwrap_or_else(|error| panic!("a reading failed: {error}")));
                }
                seen
            });
            let bridge = Arc::new(Bridge::default());
            let calls = [(); 3].map(|()| calling(&bridge, &name));
            let mut opened = Vec::new();
            for call in calls {
                opened.push(call.await.unwrap_or_else(|error| panic!("a call failed: {error}")));
            }
            let seen = tokio::time::timeout(Duration::from_secs(10), serving).await;
            (opened, seen.ok().and_then(Result::ok))
        });
        assert_eq!((opened, seen), (vec![Ok(()); 3], Some(vec![PREFACE.to_vec(); 3])));
    }

    #[test]
    fn a_call_that_waits_for_a_busy_pipe_across_a_page_load_gets_no_connection() {
        let name = format!(r"\\.\pipe\ownmcp-reload-{}-{}", std::process::id(), user());
        let bridge = Arc::new(Bridge::default());
        let refused = tauri::async_runtime::block_on(async {
            let _first = server(&name);
            let _holder = taken(&name);
            let call = calling(&bridge, &name);
            tokio::time::sleep(Duration::from_millis(100)).await;
            bridge.retire();
            let _next = instance(&name, false);
            call.await.unwrap_or_else(|error| panic!("the call failed: {error}"))
        });
        assert_eq!((refused, bridge.retire()), (Err(RELOADED.to_owned()), 0));
    }

    fn appeared(path: &std::path::Path) -> String {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(60);
        loop {
            if let Ok(text) = std::fs::read_to_string(path)
                && !text.trim().is_empty()
            {
                return text.trim().to_owned();
            }
            assert!(std::time::Instant::now() < deadline, "{} did not appear within 60 s", path.display());
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
    }

    fn fixture(pipe: &str, result: &str) -> (String, std::path::PathBuf, String) {
        let name = std::env::var(pipe).unwrap_or_else(|_| panic!("{pipe} names no pipe"));
        let result = std::path::PathBuf::from(std::env::var(result).unwrap_or_else(|_| panic!("{result} names no file")));
        let server_user = appeared(&result.with_extension("ready"));
        assert!(name.ends_with(&format!("-{}", user())), "the pipe {name} does not carry the current user's SID");
        (name, result, server_user)
    }

    #[test]
    #[ignore = "needs a pipe that a second local user serves, set up by the desktop workflow on Windows"]
    fn a_pipe_that_another_user_serves_under_the_engines_name_gets_no_byte() {
        let (name, result, server_user) = fixture("OWNMCP_FOREIGN_PIPE", "OWNMCP_FOREIGN_RESULT");
        assert_ne!(server_user, user(), "the pipe server runs as the current user");
        let _holder = tauri::async_runtime::block_on(async { taken(&name) });
        let bridge = Bridge::default();
        let opened = tauri::async_runtime::block_on(bridge.connect(&name, None, Channel::new(|_| Ok(())), 0)).is_ok();
        let mut allowed = Vec::new();
        bridge.allow_front(|pid| allowed.push(pid));
        assert_eq!((opened, appeared(&result), allowed), (false, "0".to_owned(), Vec::new()));
    }

    #[test]
    #[ignore = "needs the control pipe that the same fixture serves as the current user, set up by the desktop workflow on Windows"]
    fn a_pipe_that_the_current_user_serves_through_the_fixture_gets_the_preface() {
        let (name, result, server_user) = fixture("OWNMCP_CONTROL_PIPE", "OWNMCP_CONTROL_RESULT");
        assert_eq!(server_user, user(), "the control pipe server runs as another user");
        let _holder = tauri::async_runtime::block_on(async { taken(&name) });
        let bridge = Bridge::default();
        let opened = tauri::async_runtime::block_on(bridge.connect(&name, None, Channel::new(|_| Ok(())), 0)).is_ok();
        let mut allowed = Vec::new();
        bridge.allow_front(|pid| allowed.push(pid.to_string()));
        bridge.retire();
        let server = appeared(&result.with_extension("pid"));
        assert_eq!((opened, appeared(&result), allowed), (true, PREFACE.len().to_string(), vec![server]));
    }
}

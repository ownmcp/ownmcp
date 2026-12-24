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
async fn dial(endpoint: &str) -> std::io::Result<(Stream, Option<Engine>)> {
    let pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint)?;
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

    pub async fn open(&self, incoming: Channel<InvokeResponseBody>, endpoint: Option<String>) -> Result<u32, String> {
        let page = self.state().admitted.remove(&incoming.id()).ok_or(RELOADED)?;
        let endpoint = endpoint.ok_or("The engine is not ready.")?;
        self.connect(&endpoint, incoming, page).await.map_err(|error| error.to_string())
    }

    async fn connect(&self, endpoint: &str, incoming: Channel<InvokeResponseBody>, page: u64) -> std::io::Result<u32> {
        let (mut stream, engine) = dial(endpoint).await?;
        stream.write_all(PREFACE).await?;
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
    use super::{Bridge, Connection, Engine};
    use std::os::unix::net::UnixListener;
    use tauri::ipc::Channel;

    fn engine(name: &str) -> (String, UnixListener) {
        let path = std::env::temp_dir().join(format!("ownmcp-bridge-{}-{name}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap_or_else(|error| panic!("the test cannot listen: {error}"));
        (path.to_string_lossy().into_owned(), listener)
    }

    fn opened(bridge: &Bridge, admitted: bool, retired: bool, endpoint: Option<String>) -> Result<u32, String> {
        let incoming = Channel::new(|_| Ok(()));
        if admitted {
            bridge.admit(incoming.id());
        }
        if retired {
            bridge.retire();
        }
        tauri::async_runtime::block_on(bridge.open(incoming, endpoint))
    }

    #[test]
    fn an_open_admitted_before_a_page_load_gets_no_connection() {
        let (endpoint, _listener) = engine("retired");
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
        let (endpoint, _listener) = engine("current");
        let bridge = Bridge::default();
        let opened = opened(&bridge, true, false, Some(endpoint)).unwrap_or_else(|error| panic!("the open failed: {error}"));
        assert!(bridge.send(opened, vec![1]));
        assert_eq!((bridge.retire(), bridge.admissions()), (1, 0));
    }

    #[test]
    fn a_second_admission_of_a_pending_channel_keeps_the_first_page() {
        let (endpoint, _listener) = engine("duplicate");
        let bridge = Bridge::default();
        let incoming = Channel::new(|_| Ok(()));
        let first = bridge.admit(incoming.id());
        bridge.retire();
        let second = bridge.admit(incoming.id());
        let opened = tauri::async_runtime::block_on(bridge.open(incoming, Some(endpoint)));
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
    use super::{Bridge, PREFACE};
    use tauri::ipc::Channel;
    use tokio::io::AsyncReadExt;
    use tokio::net::windows::named_pipe::{NamedPipeServer, ServerOptions};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    pub fn user() -> String {
        crate::pipe::current_user().unwrap_or_else(|| panic!("the SID of the current user is unreadable"))
    }

    pub fn server(name: &str) -> NamedPipeServer {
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
                .first_pipe_instance(true)
                .create_with_security_attributes_raw(name, (&raw mut attributes).cast())
        }
        .unwrap_or_else(|error| panic!("the test cannot create {name}: {error}"));
        unsafe { LocalFree(descriptor) };
        server
    }

    async fn served(name: String) -> (bool, Vec<u8>, Vec<u32>) {
        let mut server = server(&name);
        let reading = tauri::async_runtime::spawn(async move {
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
        });
        let bridge = Bridge::default();
        let opened = bridge.connect(&name, Channel::new(|_| Ok(())), 0).await.is_ok();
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
        let bridge = Bridge::default();
        let opened = tauri::async_runtime::block_on(bridge.connect(&name, Channel::new(|_| Ok(())), 0)).is_ok();
        let mut allowed = Vec::new();
        bridge.allow_front(|pid| allowed.push(pid));
        assert_eq!((opened, appeared(&result), allowed), (false, "0".to_owned(), Vec::new()));
    }

    #[test]
    #[ignore = "needs the control pipe that the same fixture serves as the current user, set up by the desktop workflow on Windows"]
    fn a_pipe_that_the_current_user_serves_through_the_fixture_gets_the_preface() {
        let (name, result, server_user) = fixture("OWNMCP_CONTROL_PIPE", "OWNMCP_CONTROL_RESULT");
        assert_eq!(server_user, user(), "the control pipe server runs as another user");
        let bridge = Bridge::default();
        let opened = tauri::async_runtime::block_on(bridge.connect(&name, Channel::new(|_| Ok(())), 0)).is_ok();
        let mut allowed = Vec::new();
        bridge.allow_front(|pid| allowed.push(pid.to_string()));
        bridge.retire();
        let server = appeared(&result.with_extension("pid"));
        assert_eq!((opened, appeared(&result), allowed), (true, PREFACE.len().to_string(), vec![server]));
    }
}

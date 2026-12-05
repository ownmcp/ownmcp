use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Mutex, MutexGuard};
use tauri::ipc::{Channel, InvokeResponseBody};
use tokio::io::{AsyncReadExt, AsyncWriteExt, WriteHalf};

const PREFACE: &[u8] = b"ownmcp rpc\n";

#[cfg(unix)]
type Stream = tokio::net::UnixStream;
#[cfg(windows)]
type Stream = tokio::net::windows::named_pipe::NamedPipeClient;

struct Connection {
    outgoing: tokio::sync::mpsc::UnboundedSender<Vec<u8>>,
    reader: tauri::async_runtime::JoinHandle<()>,
}

#[derive(Default)]
struct Open {
    page: u64,
    admitted: HashMap<u32, u64>,
    connections: HashMap<u32, Connection>,
}

#[derive(Default)]
pub struct Bridge {
    next: AtomicU32,
    open: Mutex<Open>,
}

#[cfg(unix)]
async fn dial(endpoint: &str) -> std::io::Result<Stream> {
    tokio::net::UnixStream::connect(endpoint).await
}

#[cfg(windows)]
async fn dial(endpoint: &str) -> std::io::Result<Stream> {
    let pipe = tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint)?;
    if crate::pipe::ours(endpoint, &pipe) {
        Ok(pipe)
    } else {
        Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Another user serves the pipe of the engine.",
        ))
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
    fn open(&self) -> MutexGuard<'_, Open> {
        self.open.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn admit(&self, channel: u32) {
        let mut open = self.open();
        let page = open.page;
        open.admitted.insert(channel, page);
    }

    pub async fn connect(&self, endpoint: &str, incoming: Channel<InvokeResponseBody>) -> std::io::Result<u32> {
        let page = {
            let mut open = self.open();
            let current = open.page;
            open.admitted.remove(&incoming.id()).unwrap_or(current)
        };
        let mut stream = dial(endpoint).await?;
        stream.write_all(PREFACE).await?;
        let (mut reader, writer) = tokio::io::split(stream);
        let mut open = self.open();
        if open.page != page {
            return Err(std::io::Error::new(std::io::ErrorKind::ConnectionAborted, "The view loaded another page."));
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
        open.connections.insert(id, Connection { outgoing, reader });
        Ok(id)
    }

    pub fn send(&self, id: u32, bytes: Vec<u8>) -> bool {
        self.open()
            .connections
            .get(&id)
            .is_some_and(|connection| connection.outgoing.send(bytes).is_ok())
    }

    pub fn retire(&self) -> usize {
        let mut open = self.open();
        open.page += 1;
        let connections = std::mem::take(&mut open.connections);
        connections.values().for_each(|connection| connection.reader.abort());
        connections.len()
    }

    pub fn close(&self, id: u32) {
        self.open().connections.remove(&id);
    }
}

#[cfg(all(test, unix))]
mod admission {
    use super::Bridge;
    use std::os::unix::net::UnixListener;
    use tauri::ipc::Channel;

    fn engine(name: &str) -> (String, UnixListener) {
        let path = std::env::temp_dir().join(format!("ownmcp-bridge-{}-{name}.sock", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let listener = UnixListener::bind(&path).unwrap_or_else(|error| panic!("the test cannot listen: {error}"));
        (path.to_string_lossy().into_owned(), listener)
    }

    #[test]
    fn an_open_admitted_before_a_page_load_gets_no_connection() {
        let (endpoint, _listener) = engine("retired");
        let bridge = Bridge::default();
        let incoming = Channel::new(|_| Ok(()));
        bridge.admit(incoming.id());
        bridge.retire();
        let opened = tauri::async_runtime::block_on(bridge.connect(&endpoint, incoming));
        assert_eq!(
            (opened.map_err(|error| error.kind()), bridge.retire()),
            (Err(std::io::ErrorKind::ConnectionAborted), 0)
        );
    }

    #[test]
    fn an_open_admitted_on_the_current_page_connects() {
        let (endpoint, _listener) = engine("current");
        let bridge = Bridge::default();
        let incoming = Channel::new(|_| Ok(()));
        bridge.admit(incoming.id());
        let opened = tauri::async_runtime::block_on(bridge.connect(&endpoint, incoming)).unwrap_or_else(|error| panic!("the open failed: {error}"));
        assert!(bridge.send(opened, vec![1]));
        assert_eq!(bridge.retire(), 1);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::{Bridge, PREFACE};
    use tauri::ipc::Channel;
    use tokio::io::AsyncReadExt;
    use tokio::net::windows::named_pipe::ServerOptions;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;

    fn user() -> String {
        crate::pipe::current_user().unwrap_or_else(|| panic!("the SID of the current user is unreadable"))
    }

    async fn served(name: String) -> (bool, Vec<u8>) {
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
        let mut server = unsafe {
            ServerOptions::new()
                .first_pipe_instance(true)
                .create_with_security_attributes_raw(&name, (&raw mut attributes).cast())
        }
        .unwrap_or_else(|error| panic!("the test cannot create {name}: {error}"));
        unsafe { LocalFree(descriptor) };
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
        let opened = Bridge::default().connect(&name, Channel::new(|_| Ok(()))).await.is_ok();
        let seen = tokio::time::timeout(std::time::Duration::from_secs(10), reading)
            .await
            .unwrap_or_else(|_| panic!("the pipe server read nothing within 10 s"))
            .unwrap_or_else(|error| panic!("the pipe server failed: {error}"));
        (opened, seen)
    }

    #[test]
    fn a_pipe_whose_name_carries_another_users_sid_gets_no_byte() {
        let name = format!(r"\\.\pipe\ownmcp-bridge-{}-S-1-5-18", std::process::id());
        assert_eq!(tauri::async_runtime::block_on(served(name)), (false, Vec::new()));
    }

    #[test]
    fn the_pipe_of_the_current_user_gets_the_preface() {
        let name = format!(r"\\.\pipe\ownmcp-bridge-{}-{}", std::process::id(), user());
        assert_eq!(tauri::async_runtime::block_on(served(name)), (true, PREFACE.to_vec()));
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

    #[test]
    #[ignore = "needs a pipe that a second local user serves, set up by the desktop workflow on Windows"]
    fn a_pipe_that_another_user_serves_under_the_engines_name_gets_no_byte() {
        let name = std::env::var("OWNMCP_FOREIGN_PIPE").unwrap_or_else(|_| panic!("OWNMCP_FOREIGN_PIPE names no pipe"));
        let result = std::path::PathBuf::from(std::env::var("OWNMCP_FOREIGN_RESULT").unwrap_or_else(|_| panic!("OWNMCP_FOREIGN_RESULT names no file")));
        let server_user = appeared(&result.with_extension("ready"));
        assert_ne!(server_user, user(), "the pipe server runs as the current user");
        assert!(name.ends_with(&format!("-{}", user())), "the pipe {name} does not carry the current user's SID");
        let opened = tauri::async_runtime::block_on(Bridge::default().connect(&name, Channel::new(|_| Ok(())))).is_ok();
        assert_eq!((opened, appeared(&result)), (false, "0".to_owned()));
    }
}

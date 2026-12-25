use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;
use std::{fs, thread};

pub const TARGET: &str = "recipes.json";
const PER_BYTE: Duration = Duration::from_millis(500);

pub fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../release/tuf/fixtures")
}

pub fn recipes_of(scenario: &str) -> Vec<u8> {
    let mut files = fs::read_dir(fixtures().join(scenario).join("targets")).expect("the fixture has targets");
    let file = files.next().expect("the fixture has one file").expect("the fixture is readable");
    fs::read(file.path()).expect("the fixture is readable")
}

#[derive(Clone)]
pub enum Reply {
    Body(Vec<u8>),
    Status(u16),
}

#[derive(Default)]
pub struct Served {
    replies: Mutex<HashMap<String, Reply>>,
    asked: Mutex<Vec<String>>,
    pub silence: Mutex<()>,
    pub slow: AtomicBool,
    pub trickled: AtomicUsize,
}

impl Served {
    pub fn start(listener: TcpListener, scenario: &str) -> Arc<Served> {
        let served = Arc::new(Served::default());
        served.serve(scenario);
        let shared = Arc::clone(&served);
        thread::spawn(move || {
            for stream in listener.incoming().map_while(Result::ok) {
                let served = Arc::clone(&shared);
                thread::spawn(move || served.answer(stream));
            }
        });
        served
    }

    pub fn serve(&self, scenario: &str) {
        self.replies.lock().expect("the replies").clear();
        for folder in ["metadata", "targets"] {
            for entry in fs::read_dir(fixtures().join(scenario).join(folder)).expect("the fixture exists") {
                let entry = entry.expect("the fixture is readable");
                if let Ok(body) = fs::read(entry.path()) {
                    self.reply(&entry.file_name().to_string_lossy(), Reply::Body(body));
                }
            }
        }
    }

    pub fn reply(&self, name: &str, reply: Reply) {
        self.replies.lock().expect("the replies").insert(name.to_owned(), reply);
    }

    pub fn asked(&self, name: &str) -> usize {
        self.asked.lock().expect("the record").iter().filter(|asked| asked.ends_with(name)).count()
    }

    fn answer(&self, stream: TcpStream) -> std::io::Result<()> {
        let mut lines = BufReader::new(&stream).lines();
        let request = lines.next().transpose()?.unwrap_or_default();
        let mut from = 0;
        while let Some(line) = lines.next().transpose()?.filter(|line| !line.is_empty()) {
            let range = line.strip_prefix("range: bytes=").and_then(|range| range.strip_suffix('-'));
            from = range.and_then(|range| range.parse().ok()).unwrap_or(from);
        }
        let name = request.split_whitespace().nth(1).and_then(|path| path.rsplit('/').next()).unwrap_or_default();
        self.asked.lock().expect("the record").push(name.to_owned());
        drop(self.silence.lock().unwrap_or_else(PoisonError::into_inner));
        let reply = self.replies.lock().expect("the replies").get(name).cloned().unwrap_or(Reply::Status(404));
        let (status, body) = match reply {
            Reply::Body(body) if from > 0 => (206, body[from..].to_vec()),
            Reply::Body(body) => (200, body),
            Reply::Status(status) => (status, Vec::new()),
        };
        let mut stream = &stream;
        write!(
            stream,
            "HTTP/1.1 {status} Fixture\r\naccept-ranges: bytes\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            body.len()
        )?;
        if name.ends_with(TARGET) && self.slow.load(Ordering::SeqCst) {
            return self.trickle(stream, &body);
        }
        stream.write_all(&body)
    }

    fn trickle(&self, mut stream: &TcpStream, body: &[u8]) -> std::io::Result<()> {
        for byte in body {
            stream.write_all(&[*byte])?;
            self.trickled.fetch_add(1, Ordering::SeqCst);
            thread::sleep(PER_BYTE);
        }
        Ok(())
    }
}

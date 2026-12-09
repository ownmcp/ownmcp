use ownmcp_trust::write_atomic;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};
use std::{env, fs, thread};

const TARGET: &str = "OWNMCP_TRUST_CRASH_TARGET";
const FILL: usize = 8 << 20;

fn payload(fill: u8) -> Vec<u8> {
    [b"{\"fill\":\"".as_slice(), &vec![fill; FILL], b"\"}"].concat()
}

fn ready(path: &Path) -> PathBuf {
    path.with_extension("ready")
}

fn whole(path: &Path) -> bool {
    let bytes = fs::read(path).expect("the state file exists after the first write");
    b"ab".iter().any(|&fill| bytes == payload(fill))
}

#[test]
#[ignore = "the crash test runs this writer as its child process"]
fn writer() {
    let path = PathBuf::from(env::var_os(TARGET).expect("the crash test names the target"));
    let payloads = [payload(b'a'), payload(b'b')];
    write_atomic(&path, &payloads[0]).expect("the writer writes");
    fs::write(ready(&path), b"").expect("the writer reports its first write");
    for bytes in payloads.iter().cycle() {
        write_atomic(&path, bytes).expect("the writer writes");
    }
}

#[test]
fn a_killed_writer_leaves_one_whole_state() {
    let directory = tempfile::tempdir().expect("a temporary directory");
    let path = directory.path().join("trust.json");
    for round in 0..40_u64 {
        let _ = fs::remove_file(ready(&path));
        let mut child = Command::new(env::current_exe().expect("the test binary path"))
            .args(["--exact", "writer", "--ignored", "--test-threads=1"])
            .env(TARGET, &path)
            .spawn()
            .expect("the writer starts");
        let started = Instant::now();
        while !ready(&path).exists() {
            assert!(started.elapsed() < Duration::from_secs(60), "the writer never finished its first write");
            thread::sleep(Duration::from_millis(5));
        }
        thread::sleep(Duration::from_millis(round * 7 % 60));
        child.kill().expect("the writer is killed");
        child.wait().expect("the writer exits");
        assert!(whole(&path), "round {round} left a torn state file");
    }
}

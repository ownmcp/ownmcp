use std::fs::File;
use std::io::{Read, Result, Seek, SeekFrom, copy};
use std::path::Path;
use std::process::Stdio;

const LOG_BYTES: u64 = 5_000_000;

fn keep_the_end(log: &Path, bytes: u64) -> Result<()> {
    let mut end = File::open(log)?;
    end.seek(SeekFrom::Start(bytes.saturating_sub(LOG_BYTES)))?;
    copy(&mut end.take(LOG_BYTES), &mut File::create(log.with_extension("old.log"))?)?;
    Ok(())
}

pub fn limit(log: &Path) {
    let Some(bytes) = log.metadata().ok().map(|metadata| metadata.len()).filter(|bytes| *bytes > LOG_BYTES) else {
        return;
    };
    let _ = keep_the_end(log, bytes);
    let _ = File::options().write(true).open(log).and_then(|file| file.set_len(0));
}

pub fn appended(log: &Path) -> Stdio {
    limit(log);
    File::options().create(true).append(true).open(log).map_or_else(|_| Stdio::null(), Stdio::from)
}

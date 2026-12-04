use std::io::{BufRead, ErrorKind};

pub const RECORD_BYTES: usize = 65_536;

pub fn records<R: BufRead>(mut reader: R, limit: usize) -> impl Iterator<Item = String> {
    std::iter::from_fn(move || {
        let mut record = Vec::new();
        loop {
            let available = match reader.fill_buf() {
                Ok([]) => return None,
                Ok(available) => available,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => return None,
            };
            let (taken, ended) = available
                .iter()
                .position(|&byte| byte == b'\n')
                .map_or((available.len(), false), |end| (end + 1, true));
            if taken > limit - record.len() {
                return None;
            }
            record.extend_from_slice(&available[..taken]);
            reader.consume(taken);
            if ended {
                record.pop();
                if record.last() == Some(&b'\r') {
                    record.pop();
                }
                return String::from_utf8(record).ok();
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufReader, Cursor};

    #[test]
    fn a_record_of_the_ceiling_with_its_line_feed_passes_and_an_unfinished_record_ends_at_the_next_byte() {
        let mut input = vec![b'a'; RECORD_BYTES - 1];
        input.push(b'\n');
        input.extend(vec![b'b'; RECORD_BYTES + 1]);
        let mut reader = BufReader::with_capacity(4_096, Cursor::new(input));
        let lengths: Vec<usize> = records(&mut reader, RECORD_BYTES).map(|record| record.len()).collect();
        let consumed = usize::try_from(reader.get_ref().position()).unwrap_or(usize::MAX) - reader.buffer().len();
        assert_eq!((lengths, consumed), (vec![RECORD_BYTES - 1], 2 * RECORD_BYTES));
    }

    #[test]
    fn a_carriage_return_is_dropped_and_an_unfinished_record_at_the_ceiling_is_discarded_at_the_end_of_input() {
        let mut input = b"pi".to_vec();
        input.extend_from_slice(b"ng\r\nready /tmp/x\n");
        input.extend(vec![b'b'; RECORD_BYTES]);
        let seen: Vec<String> = records(Cursor::new(input), RECORD_BYTES).collect();
        assert_eq!(seen, vec!["ping".to_owned(), "ready /tmp/x".to_owned()]);
    }
}

//! JSONL control frames and progress events. The main thread alone owns stdout.
use super::{Failure, CANCELLED, INTERNAL, MAX_REQUEST, PROTOCOL};
use serde_json::{json, Value};
use std::{
    io::{self, BufRead, Write},
    sync::atomic::Ordering,
};

pub(super) fn read_frame(input: impl BufRead) -> io::Result<Vec<u8>> {
    let mut line = Vec::new();
    // Allow a full-size frame followed by CRLF, but never buffer an unbounded line.
    input.take(MAX_REQUEST + 3).read_until(b'\n', &mut line)?;
    if line.last() == Some(&b'\n') {
        line.pop();
        if line.last() == Some(&b'\r') {
            line.pop();
        }
    }
    if line.len() as u64 > MAX_REQUEST {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(line)
}

pub(super) fn watch_cancel(run_id: &str, request_id: &str) {
    let cancel = json!({"type":"cancel", "requestId":request_id, "runId":run_id});
    // EOF is normal for one-shot callers. Never wait for this reader at shutdown.
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        while let Ok(line) = read_frame(&mut input) {
            if line.is_empty() {
                break;
            }
            if serde_json::from_slice::<Value>(&line).is_ok_and(|frame| frame == cancel) {
                CANCELLED.store(true, Ordering::Relaxed);
                break;
            }
        }
    });
}

pub(super) enum Event {
    Start,
    Progress(&'static str, &'static str),
}

impl Event {
    pub(super) fn write(self, run_id: &str, request_id: &str) -> Result<(), Failure> {
        let mut event = match self {
            Self::Start => json!({"type":"start"}),
            Self::Progress(stage, state) => {
                json!({"type":"progress", "stage":stage, "state":state})
            }
        };
        event["protocolVersion"] = PROTOCOL.into();
        event["runId"] = run_id.into();
        event["requestId"] = request_id.into();
        write_json(&event)
    }
}

pub(super) fn write_json(value: &Value) -> Result<(), Failure> {
    let mut stdout = io::stdout().lock();
    writeln!(stdout, "{value}")
        .and_then(|_| stdout.flush())
        .map_err(|_| INTERNAL)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_are_bounded_and_leave_the_next_line_for_cancellation() {
        let mut input = vec![b'x'; MAX_REQUEST as usize];
        input.extend_from_slice(b"\r\ncancel\nlast");
        let mut input = &input[..];
        assert_eq!(read_frame(&mut input).unwrap().len(), MAX_REQUEST as usize);
        assert_eq!(read_frame(&mut input).unwrap(), b"cancel");
        assert_eq!(read_frame(&mut input).unwrap(), b"last");
        assert!(read_frame(&mut input).unwrap().is_empty());
        let extra = vec![b'x'; MAX_REQUEST as usize + 1];
        assert!(read_frame(&extra[..]).is_err());
    }
}

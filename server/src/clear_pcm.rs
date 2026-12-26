// SPDX-License-Identifier: GPL-3.0-or-later

use std::io::{BufRead, BufReader, Read};
use std::process::{ChildStdout, Command, Stdio};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::telemetry;

const MAX_RECORD: u64 = 896;
const MAX_PENDING: usize = 32;
const FRAME_SAMPLES: u64 = 160;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", deny_unknown_fields)]
enum Record {
    #[serde(rename = "clear-pcm-start")]
    Start { version: u8 },
    #[serde(rename = "clear-pcm-reset")]
    Reset,
    #[serde(rename = "clear-pcm")]
    Pcm {
        verdict: Verdict,
        slot: u8,
        epoch: String,
        #[serde(rename = "samplePos")]
        sample_pos: u64,
        tg: u16,
        src: u32,
        pcm: String,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Verdict {
    Clear,
}

#[derive(Default)]
struct Validator {
    started: bool,
    position: Option<u64>,
}

impl Validator {
    fn parse(&mut self, bytes: &[u8]) -> Result<Record, &'static str> {
        let record = serde_json::from_slice(bytes).map_err(|_| "invalid decoder PCM record")?;
        match &record {
            Record::Start { version: 1 } if !self.started => self.started = true,
            Record::Reset if self.started => (),
            Record::Pcm {
                slot: 0,
                epoch,
                sample_pos,
                tg,
                src,
                pcm,
                ..
            } if self.started
                && !epoch.starts_with('0')
                && epoch.bytes().all(|b| b.is_ascii_digit())
                && matches!(epoch.parse::<u64>(), Ok(1..))
                && *sample_pos <= MAX_SAFE_INTEGER
                && *sample_pos % FRAME_SAMPLES == 0
                && self
                    .position
                    .map_or(true, |position| *sample_pos > position)
                && *tg != 0
                && (1..=0xffffff).contains(src)
                && pcm.len() == FRAME_SAMPLES as usize * 4
                && pcm.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
            {
                self.position = Some(*sample_pos);
            }
            _ => return Err("unsupported or out-of-order decoder PCM record"),
        }
        Ok(record)
    }
}

pub fn enable(command: &mut Command) {
    command.env("DSD_NEO_CLEAR_PCM", "1").stdout(Stdio::piped());
}

pub struct Pipe {
    records: Receiver<Result<Record, &'static str>>,
    started: bool,
    ended: bool,
}

impl Pipe {
    pub fn new(output: ChildStdout) -> Self {
        let (sender, records) = mpsc::sync_channel(MAX_PENDING);
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let mut validator = Validator::default();
            let mut line = Vec::with_capacity(MAX_RECORD as usize);
            loop {
                line.clear();
                let record = match reader
                    .by_ref()
                    .take(MAX_RECORD)
                    .read_until(b'\n', &mut line)
                {
                    Ok(0) => break,
                    Ok(_) if line.ends_with(b"\n") => validator.parse(&line),
                    Ok(_) => Err("unterminated or oversized decoder PCM record"),
                    Err(_) => Err("cannot read decoder PCM pipe"),
                };
                let failed = record.is_err();
                // Backpressure is bounded by both bytes and records. Dropping the consumer on
                // cancellation also releases a reader waiting for room in the queue.
                if sender.send(record).is_err() || failed {
                    break;
                }
            }
        });
        Self {
            records,
            started: false,
            ended: false,
        }
    }

    fn accept(
        &mut self,
        record: Result<Record, &'static str>,
        publish: bool,
    ) -> Result<(), String> {
        match record? {
            Record::Start { .. } => self.started = true,
            record if publish => telemetry::write_line(&record)?,
            _ => (),
        }
        Ok(())
    }

    pub fn poll(&mut self, publish: bool) -> Result<(), String> {
        for _ in 0..MAX_PENDING {
            match self.records.try_recv() {
                Ok(record) => self.accept(record, publish)?,
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.ended = true;
                    break;
                }
            }
        }
        Ok(())
    }

    pub fn finish(&mut self) -> Result<(), String> {
        // Do not forward buffered audio after the decoder has exited. Still require its
        // versioned marker; an old, unpatched decoder may otherwise exit successfully.
        if !self.ended {
            loop {
                match self.records.recv_timeout(Duration::from_millis(100)) {
                    Ok(record) => self.accept(record, false)?,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        return Err("decoder PCM pipe did not close".into());
                    }
                }
            }
        }
        if !self.started {
            return Err("decoder does not provide the version 1 clear PCM pipe".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_explicit_verdict_and_strict_monotonic_pcm() {
        let mut gate = Validator::default();
        let mut frame = serde_json::json!({"type":"clear-pcm", "verdict":"clear", "slot":0,
            "epoch":"123", "samplePos":0, "tg":1, "src":2, "pcm":"0000".repeat(160)});
        let parse = |gate: &mut Validator, frame: &serde_json::Value| {
            gate.parse(frame.to_string().as_bytes()).is_ok()
        };
        assert!(!parse(&mut gate, &frame));
        assert!(gate
            .parse(br#"{"type":"clear-pcm-start","version":1}"#)
            .is_ok());
        frame["verdict"] = serde_json::json!("unknown");
        assert!(!parse(&mut gate, &frame));
        frame["verdict"] = serde_json::json!("clear");
        assert!(parse(&mut gate, &frame));
        assert!(gate.parse(br#"{"type":"clear-pcm-reset"}"#).is_ok());
        assert!(!parse(&mut gate, &frame));
        frame["samplePos"] = serde_json::json!(160);
        frame["slot"] = serde_json::json!(1);
        assert!(!parse(&mut gate, &frame));
        frame["slot"] = serde_json::json!(0);
        frame["pcm"] = serde_json::json!("ffee");
        assert!(!parse(&mut gate, &frame));
    }
}

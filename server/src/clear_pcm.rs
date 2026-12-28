// SPDX-License-Identifier: GPL-3.0-or-later

use std::io::{BufRead, BufReader, Read};
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{config::DmrScope, telemetry};

const MAX_RECORD: u64 = 896;
const MAX_PENDING: usize = 64;
const FRAME_SAMPLES: u64 = 160;
const MAX_SAFE_INTEGER: u64 = (1 << 53) - 1;
const PIPE_CLOSE_LIMIT: Duration = Duration::from_millis(100);

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", deny_unknown_fields)]
enum Record {
    #[serde(rename = "clear-pcm-start")]
    Start { version: u8 },
    #[serde(rename = "clear-pcm-reset")]
    Reset {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        slot: Option<u8>,
    },
    #[serde(rename = "clear-pcm")]
    Pcm {
        verdict: Verdict,
        slot: u8,
        epoch: String,
        #[serde(rename = "samplePos")]
        sample_pos: u64,
        tg: u32,
        src: u32,
        pcm: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        protocol: Option<Protocol>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cc: Option<u8>,
    },
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Verdict {
    Clear,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
enum Protocol {
    Dmr,
}

#[derive(Clone, Copy)]
pub enum Mode {
    P25,
    Dmr(Option<DmrScope>),
}

impl Mode {
    fn version(self) -> u8 {
        match self {
            Self::P25 => 1,
            Self::Dmr(_) => 2,
        }
    }

    fn allows(self, slot: u8, protocol: &Option<Protocol>, cc: Option<u8>, tg: u32) -> bool {
        match (self, protocol, cc) {
            (Self::P25, None, None) => slot == 0 && (1..=0xffff).contains(&tg),
            (Self::Dmr(scope), Some(Protocol::Dmr), Some(cc @ 0..=15)) => {
                slot <= 1
                    && (1..=0xff_ffff).contains(&tg)
                    && scope.map_or(true, |scope| scope.cc == cc && scope.tg == tg)
            }
            _ => false,
        }
    }
}

#[derive(Default)]
struct Lane {
    position: Option<u64>,
    identity: Option<(String, u32, u32, Option<u8>)>,
}

struct Validator {
    mode: Mode,
    started: bool,
    lanes: [Lane; 2],
}

impl Validator {
    fn new(mode: Mode) -> Self {
        Self {
            mode,
            started: false,
            lanes: [Lane::default(), Lane::default()],
        }
    }

    fn parse(&mut self, bytes: &[u8]) -> Result<Record, &'static str> {
        let record = serde_json::from_slice(bytes).map_err(|_| "invalid decoder PCM record")?;
        match &record {
            Record::Start { version } if !self.started && *version == self.mode.version() => {
                self.started = true
            }
            Record::Reset { slot: None } if self.started => {
                self.lanes[0].identity = None;
                self.lanes[1].identity = None;
            }
            Record::Reset {
                slot: Some(slot @ 0..=1),
            } if self.started && matches!(self.mode, Mode::Dmr(_)) => {
                self.lanes[*slot as usize].identity = None;
            }
            Record::Pcm {
                slot,
                epoch,
                sample_pos,
                tg,
                src,
                pcm,
                protocol,
                cc,
                ..
            } if self.started
                && self.mode.allows(*slot, protocol, *cc, *tg)
                && !epoch.starts_with('0')
                && epoch.bytes().all(|b| b.is_ascii_digit())
                && matches!(epoch.parse::<u64>(), Ok(1..))
                && *sample_pos <= MAX_SAFE_INTEGER
                && *sample_pos % FRAME_SAMPLES == 0
                && (1..=0xffffff).contains(src)
                && pcm.len() == FRAME_SAMPLES as usize * 4
                && pcm.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) =>
            {
                let lane = &mut self.lanes[*slot as usize];
                if lane.position.is_some_and(|pos| *sample_pos <= pos)
                    || lane
                        .identity
                        .as_ref()
                        .is_some_and(|id| (&id.0, id.1, id.2, id.3) != (epoch, *tg, *src, *cc))
                {
                    return Err("decoder PCM changed identity without a reset or moved backwards");
                }
                lane.position = Some(*sample_pos);
                lane.identity
                    .get_or_insert_with(|| (epoch.clone(), *tg, *src, *cc));
            }
            _ => return Err("unsupported or out-of-order decoder PCM record"),
        }
        Ok(record)
    }
}

pub fn enable(command: &mut Command, mode: Mode) {
    command.env("DSD_NEO_CLEAR_PCM", "1").stdout(Stdio::piped());
    if let Mode::Dmr(Some(scope)) = mode {
        command
            .env("DSD_NEO_CLEAR_DMR_CC", scope.cc.to_string())
            .env("DSD_NEO_CLEAR_DMR_TG", scope.tg.to_string());
    }
}

pub struct Pipe {
    records: Receiver<Result<Record, &'static str>>,
    started: bool,
    ended: bool,
    startup_deadline: std::time::Instant,
}

impl Pipe {
    pub fn new(output: impl Read + Send + 'static, mode: Mode) -> Self {
        let (sender, records) = mpsc::sync_channel(MAX_PENDING);
        thread::spawn(move || {
            let mut reader = BufReader::new(output);
            let mut validator = Validator::new(mode);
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
            startup_deadline: std::time::Instant::now() + Duration::from_secs(5),
        }
    }

    fn accept(&mut self, record: Record, publish: bool) -> Result<(), String> {
        match record {
            Record::Start { .. } => self.started = true,
            record if publish => telemetry::write_line(&record)?,
            _ => (),
        }
        Ok(())
    }

    pub fn poll(&mut self, publish: bool) -> Result<(), String> {
        for record in self.read_batch()? {
            self.accept(record, publish && !self.ended)?;
        }
        if !self.started && std::time::Instant::now() >= self.startup_deadline {
            return Err("decoder did not start the requested clear PCM pipe".into());
        }
        Ok(())
    }

    fn read_batch(&mut self) -> Result<Vec<Record>, String> {
        // Coalesce across resets already in this read batch: queued old-lane frames are stale.
        let mut batch = Vec::with_capacity(MAX_PENDING);
        for _ in 0..MAX_PENDING {
            match self.records.try_recv() {
                Ok(record) => {
                    let record = record?;
                    if let Record::Reset { slot } = &record {
                        batch.retain(|prior| !matches!(prior, Record::Pcm { slot: old, .. } if slot.map_or(true, |slot| slot == *old)));
                    }
                    batch.push(record);
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    self.ended = true;
                    break;
                }
            }
        }
        Ok(batch)
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    pub fn ready(&self) -> bool {
        self.started && !self.ended
    }

    pub fn finish(&mut self, bounded: bool) -> Result<(), String> {
        // Do not forward buffered audio after the decoder has exited. Still require its
        // versioned marker; an old, unpatched decoder may otherwise exit successfully.
        if !self.ended {
            let started = Instant::now();
            loop {
                let remaining = if bounded {
                    PIPE_CLOSE_LIMIT.saturating_sub(started.elapsed())
                } else {
                    PIPE_CLOSE_LIMIT
                };
                if remaining.is_zero() {
                    return Err("decoder PCM pipe did not close".into());
                }
                match self.records.recv_timeout(remaining) {
                    Ok(record) => self.accept(record?, false)?,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        return Err("decoder PCM pipe did not close".into());
                    }
                }
            }
        }
        if !self.started {
            return Err("decoder does not provide the requested clear PCM pipe".into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_explicit_verdict_and_strict_monotonic_pcm() {
        let mut gate = Validator::new(Mode::P25);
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

    #[test]
    fn validates_dmr_scope_and_independent_slot_epochs() {
        let mut gate = Validator::new(Mode::Dmr(Some(DmrScope { cc: 1, tg: 1 })));
        assert!(gate
            .parse(br#"{"type":"clear-pcm-start","version":1}"#)
            .is_err());
        assert!(gate
            .parse(br#"{"type":"clear-pcm-start","version":2}"#)
            .is_ok());
        let mut frame = serde_json::json!({"type":"clear-pcm", "verdict":"clear", "protocol":"dmr",
            "slot":0, "epoch":"1", "samplePos":0, "tg":1, "cc":1, "src":2, "pcm":"0000".repeat(160)});
        let parse = |gate: &mut Validator, frame: &serde_json::Value| {
            gate.parse(frame.to_string().as_bytes()).is_ok()
        };
        assert!(parse(&mut gate, &frame));
        frame["slot"] = serde_json::json!(1);
        frame["epoch"] = serde_json::json!("2");
        frame["cc"] = serde_json::json!(2);
        assert!(!parse(&mut gate, &frame));
        frame["cc"] = serde_json::json!(1);
        frame["tg"] = serde_json::json!(2);
        assert!(!parse(&mut gate, &frame));
        frame["tg"] = serde_json::json!(1);
        assert!(parse(&mut gate, &frame));
        assert!(gate
            .parse(br#"{"type":"clear-pcm-reset","slot":0}"#)
            .is_ok());
        frame["samplePos"] = serde_json::json!(160);
        frame["src"] = serde_json::json!(3);
        assert!(!parse(&mut gate, &frame));
        frame["slot"] = serde_json::json!(0);
        assert!(parse(&mut gate, &frame));
        frame["epoch"] = serde_json::json!("3");
        frame["samplePos"] = serde_json::json!(320);
        assert!(!parse(&mut gate, &frame));
        assert!(gate.parse(br#"{"type":"clear-pcm-reset"}"#).is_ok());
        assert!(parse(&mut gate, &frame));
        frame["samplePos"] = serde_json::json!(160);
        assert!(!parse(&mut gate, &frame));
    }

    #[test]
    fn dmr_reset_discards_queued_audio_from_the_previous_epoch() {
        let (sender, records) = mpsc::sync_channel(MAX_PENDING);
        let mut pipe = Pipe {
            records,
            started: true,
            ended: false,
            startup_deadline: Instant::now(),
        };
        let mut gate = Validator::new(Mode::Dmr(Some(DmrScope { cc: 1, tg: 1 })));
        gate.parse(br#"{"type":"clear-pcm-start","version":2}"#)
            .unwrap();
        let mut frame = serde_json::json!({"type":"clear-pcm", "verdict":"clear", "protocol":"dmr",
            "slot":0, "epoch":"1", "samplePos":0, "tg":1, "cc":1, "src":2, "pcm":"0000".repeat(160)});
        sender
            .send(gate.parse(frame.to_string().as_bytes()))
            .unwrap();
        sender
            .send(gate.parse(br#"{"type":"clear-pcm-reset"}"#))
            .unwrap();
        frame["epoch"] = serde_json::json!("2");
        frame["samplePos"] = serde_json::json!(160);
        sender
            .send(gate.parse(frame.to_string().as_bytes()))
            .unwrap();
        assert!(matches!(pipe.read_batch().unwrap().as_slice(), [
            Record::Reset { slot: None }, Record::Pcm { epoch, sample_pos: 160, .. }
        ] if epoch == "2"));
    }
}

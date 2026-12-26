// SPDX-License-Identifier: GPL-3.0-or-later

use std::fmt::Write as _;
use std::io::{self, BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::process::Command;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const NATIVE_PROTOCOL: u8 = 1;
// packages/remote/src/protocol.ts; the integration smoke checks that schema against real output.
const REMOTE_PROTOCOL: u8 = 3;
const MAX_LINE: usize = 256 * 1024;
const STARTUP_LIMIT: Duration = Duration::from_secs(5);
const IO_INTERVAL: Duration = Duration::from_millis(50);
const MAX_SLOTS: usize = 8;

pub struct Endpoint {
    address: SocketAddr,
    token: String,
}

impl Endpoint {
    #[cfg(test)]
    pub(crate) fn test(address: SocketAddr) -> Self {
        Self {
            address,
            token: "test".into(),
        }
    }

    pub fn new(command: &mut Command) -> Result<Self, String> {
        // The native CLI doesn't accept a pre-bound socket. Reserve an ephemeral port, then
        // release it immediately before spawn; readiness also requires per-attempt credentials.
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .map_err(|err| format!("cannot reserve private decoder port: {err}"))?;
        let address = listener.local_addr().map_err(|err| err.to_string())?;
        let mut secret = [0; 32];
        getrandom::getrandom(&mut secret)
            .map_err(|err| format!("cannot generate private decoder credential: {err}"))?;
        let mut token = String::with_capacity(secret.len() * 2);
        for byte in secret {
            write!(&mut token, "{byte:02x}").expect("writing to a String cannot fail");
        }
        command
            .args([
                "--api",
                &address.port().to_string(),
                "--api-bind",
                "127.0.0.1",
            ])
            .env("DSD_NEO_API_TOKEN", &token);
        Ok(Self { address, token })
    }
}

pub struct Feed {
    state: State,
    input: &'static str,
    startup_deadline: Instant,
}

enum State {
    Waiting(Endpoint),
    Connecting(Connection, Endpoint, Step),
    Connected(Connection),
    Ended,
}

enum Step {
    Welcome,
    Auth,
    Subscribe,
}

impl Feed {
    pub fn new(endpoint: Endpoint, input: &'static str) -> Self {
        Self {
            state: State::Waiting(endpoint),
            input,
            startup_deadline: Instant::now() + STARTUP_LIMIT,
        }
    }

    /// Drive the child connection on the supervisor thread. Never wait on another task when stopping.
    pub fn poll(&mut self) -> Result<(), String> {
        if !self.ready() && Instant::now() >= self.startup_deadline {
            return Err(
                "private decoder telemetry did not report status before its startup deadline"
                    .into(),
            );
        }
        if let State::Connected(connection) = &self.state {
            if connection.last_status.elapsed() >= STARTUP_LIMIT {
                return Err("private decoder stopped reporting status".into());
            }
        }
        match &mut self.state {
            State::Waiting(endpoint) => {
                if let Some(connection) = Connection::open(endpoint.address)? {
                    let State::Waiting(endpoint) = std::mem::replace(&mut self.state, State::Ended)
                    else {
                        unreachable!("waiting state was just checked");
                    };
                    self.state = State::Connecting(connection, endpoint, Step::Welcome);
                }
            }
            State::Connecting(connection, endpoint, step) => match connection.read()? {
                Read::Message(frame) => match step {
                    Step::Welcome => {
                        if frame["type"] != "welcome"
                            || frame["protocol"] != NATIVE_PROTOCOL
                            || frame["auth_required"] != true
                        {
                            return Err(
                                "private decoder did not offer authenticated protocol 1".into()
                            );
                        }
                        connection.request(
                            json!({"id": 1, "cmd": "auth", "params": {"token": endpoint.token}}),
                        )?;
                        *step = Step::Auth;
                    }
                    Step::Auth => {
                        if frame["id"] != 1 || frame["ok"] != true || frame["authenticated"] != true
                        {
                            return Err("private decoder authentication failed".into());
                        }
                        connection.request(json!({"id": 2, "cmd": "subscribe", "params": {"topics": ["status", "system", "call"]}}))?;
                        *step = Step::Subscribe;
                    }
                    Step::Subscribe if frame["id"] == 2 => {
                        if frame["ok"] != true {
                            return Err("native decoder rejected the telemetry subscription".into());
                        }
                        let State::Connecting(connection, _, _) =
                            std::mem::replace(&mut self.state, State::Ended)
                        else {
                            unreachable!("handshake state was just checked");
                        };
                        self.state = State::Connected(connection);
                    }
                    Step::Subscribe => {}
                },
                Read::Pending => {}
                Read::Eof => return Err("private decoder closed during authentication".into()),
            },
            State::Connected(connection) => {
                // Bound the amount read in one turn so a busy decoder cannot drown out Stop.
                for _ in 0..8 {
                    match connection.read()? {
                        Read::Message(frame) => {
                            let Some(message) = project(frame)? else {
                                continue;
                            };
                            if matches!(&message, Frame::Status { .. }) {
                                connection.last_status = Instant::now();
                                if !connection.ready {
                                    connection.ready = true;
                                    health(self.input, true, None)?;
                                }
                            }
                            emit(message)?;
                        }
                        Read::Pending => break,
                        Read::Eof => {
                            if !connection.ready {
                                return Err(
                                    "decoder telemetry closed before a status snapshot".into()
                                );
                            }
                            self.state = State::Ended;
                            clear(self.input, None)?;
                            break;
                        }
                    }
                }
                if let State::Connected(connection) = &mut self.state {
                    if connection.ready && connection.health_due.elapsed() >= Duration::from_secs(3)
                    {
                        connection.health_due = Instant::now();
                        health(self.input, true, None)?;
                    }
                }
            }
            State::Ended => {}
        }
        Ok(())
    }

    pub fn ready(&self) -> bool {
        matches!(&self.state, State::Connected(connection) if connection.ready)
            || matches!(self.state, State::Ended)
    }

    pub fn ended(&self) -> bool {
        matches!(self.state, State::Ended)
    }

    pub fn finish_at_deadline(&mut self) -> Result<(), String> {
        let State::Connected(connection) = &mut self.state else {
            return Err("private decoder telemetry was not connected at cleanup".into());
        };
        // Validate any buffered frames without publishing them after termination. Bound the
        // drain as we do during reception; a final partial/invalid frame is ambiguous.
        for _ in 0..8 {
            match connection.read_frame(true)? {
                Read::Message(frame) => {
                    project(frame)?;
                }
                Read::Eof => return Ok(()),
                Read::Pending => break,
            }
        }
        Err("private decoder telemetry did not close cleanly after termination".into())
    }
}

struct Connection {
    reader: BufReader<TcpStream>,
    line: Vec<u8>,
    ready: bool,
    health_due: Instant,
    last_status: Instant,
}

enum Read {
    Message(Value),
    Pending,
    Eof,
}

impl Connection {
    fn open(address: SocketAddr) -> Result<Option<Self>, String> {
        let socket = match TcpStream::connect_timeout(&address, IO_INTERVAL) {
            Ok(socket) => socket,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::ConnectionRefused | io::ErrorKind::TimedOut
                ) =>
            {
                return Ok(None);
            }
            Err(err) => return Err(format!("cannot connect to private decoder: {err}")),
        };
        socket
            .set_read_timeout(Some(IO_INTERVAL))
            .map_err(|err| err.to_string())?;
        socket
            .set_write_timeout(Some(IO_INTERVAL))
            .map_err(|err| err.to_string())?;
        Ok(Some(Self {
            reader: BufReader::new(socket),
            line: Vec::new(),
            ready: false,
            health_due: Instant::now(),
            last_status: Instant::now(),
        }))
    }

    fn request(&mut self, request: Value) -> Result<(), String> {
        writeln!(self.reader.get_mut(), "{request}")
            .map_err(|_| "cannot send private decoder request".into())
    }

    fn read(&mut self) -> Result<Read, String> {
        self.read_frame(false)
    }

    fn read_frame(&mut self, terminated: bool) -> Result<Read, String> {
        let part = match self.reader.fill_buf() {
            Ok([]) if self.line.is_empty() => return Ok(Read::Eof),
            Ok([]) => return Err("truncated private decoder frame".into()),
            Ok(part) => part,
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                ) =>
            {
                return Ok(Read::Pending);
            }
            Err(err) if err.kind() == io::ErrorKind::Interrupted => return Ok(Read::Pending),
            // Windows can reset the peer when the decoder is force-terminated. Accept that
            // only after the supervisor has confirmed its own termination and an intact feed.
            Err(err)
                if cfg!(windows)
                    && terminated
                    && err.kind() == io::ErrorKind::ConnectionReset
                    && self.line.is_empty() =>
            {
                return Ok(Read::Eof);
            }
            Err(err) => return Err(format!("cannot read private decoder telemetry: {err}")),
        };
        let newline = part.iter().position(|byte| *byte == b'\n');
        let end = newline.unwrap_or(part.len());
        if self.line.len() + end > MAX_LINE {
            return Err("private decoder frame exceeds its protocol limit".into());
        }
        self.line.extend_from_slice(&part[..end]);
        self.reader.consume(end + usize::from(newline.is_some()));
        if newline.is_some() {
            let frame = serde_json::from_slice(&self.line)
                .map_err(|_| "invalid JSON from private decoder".to_owned());
            self.line.clear();
            return frame.map(Read::Message);
        }
        // A partial frame during normal reception can be continued next turn; after termination
        // there can only be already-buffered data or an ambiguous truncated frame.
        if terminated {
            Err("truncated private decoder frame".into())
        } else {
            Ok(Read::Pending)
        }
    }
}

#[derive(Deserialize, Serialize)]
struct Status {
    #[serde(default)]
    available: bool,
    synctype: i32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    protocol: Option<String>,
    #[serde(default)]
    tunable: bool,
}

#[derive(Deserialize, Serialize)]
struct CallSlot {
    slot: u8,
    state: u8,
    tg_id: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    protocol_label: Option<String>,
    enc: Option<bool>,
}

#[derive(Deserialize, Serialize)]
struct Calls {
    slots: Vec<CallSlot>,
}

enum Frame {
    Status { data: Status },
    System { data: Option<System> },
    Call { data: Calls },
}

// The pinned native status feed includes no authoritative system identity here. Use its own
// protocol and requested receive centre as the small Remote system readout, not a voice-channel
// frequency or one inferred from a call.
#[derive(Deserialize, Serialize)]
struct System {
    protocol: String,
    center_freq_hz: u32,
    synctype: i32,
}

fn project(value: Value) -> Result<Option<Frame>, String> {
    match value["type"].as_str() {
        Some("status") => {
            let mut data: Status = serde_json::from_value(value)
                .map_err(|_| "invalid native status frame".to_owned())?;
            // This feed has no tuning or other control session.
            data.tunable = false;
            Ok(Some(Frame::Status { data }))
        }
        Some("system") => {
            // Early snapshots may have no known protocol or centre. Clearing the readout in
            // that case also avoids presenting the previous receiver's system after a restart.
            let data: Option<System> = serde_json::from_value(value).ok();
            Ok(Some(Frame::System { data }))
        }
        Some("call") => {
            let mut data: Calls = serde_json::from_value(value)
                .map_err(|_| "invalid native call frame".to_owned())?;
            if data.slots.len() > MAX_SLOTS {
                return Err("native call frame has too many slots".into());
            }
            data.slots.retain_mut(|slot| {
                if slot.slot >= MAX_SLOTS as u8 || !matches!(slot.state, 2 | 3) {
                    return false;
                }
                // Pinned native `enc: false` includes both unresolved and clear calls. Keep
                // the local activity summary, but never label those calls clear or identify them.
                slot.tg_id = 0;
                slot.enc = slot.enc.filter(|value| *value);
                true
            });
            Ok(Some(Frame::Call { data }))
        }
        _ => Ok(None),
    }
}

fn emit(frame: Frame) -> Result<(), String> {
    let (topic, data) = match frame {
        Frame::Status { data } => ("status", json!(data)),
        Frame::System { data } => ("system", data.map_or_else(|| json!({}), |data| json!(data))),
        Frame::Call { data } => ("call", json!(data)),
    };
    write_line(&json!({"v": REMOTE_PROTOCOL, "type": "live", "topic": topic, "data": data}))
}

pub fn health(input: &'static str, up: bool, recovery: Option<&str>) -> Result<(), String> {
    let mut frame = json!({
        "v": REMOTE_PROTOCOL, "type": "health", "receiver": {"id": "main", "name": "Main receiver"},
        "up": up, "input": input
    });
    if let Some(state) = recovery {
        frame["recovery"] = json!(state);
    }
    write_line(&frame)
}

pub fn clear(input: &'static str, recovery: Option<&str>) -> Result<(), String> {
    health(input, false, recovery)?;
    emit(Frame::Call {
        data: Calls { slots: Vec::new() },
    })?;
    emit(Frame::System { data: None })?;
    emit(Frame::Status {
        data: Status {
            available: false,
            synctype: -1,
            protocol: None,
            tunable: false,
        },
    })
}

pub fn write_line(frame: &impl Serialize) -> Result<(), String> {
    let stdout = io::stdout();
    let mut out = stdout.lock();
    serde_json::to_writer(&mut out, frame)
        .map_err(|err| format!("cannot write headless output: {err}"))?;
    writeln!(out)
        .and_then(|_| out.flush())
        .map_err(|err| format!("cannot write headless telemetry: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn call_projection_cannot_promote_native_false_to_clear_or_expose_identifiers() {
        let frame = json!({"type":"call","slots":[
            {"slot":0,"state":2,"tg_id":741,"src_id":123,"protocol_label":"P25p1","enc":false,"kid":42,"secret":"omit"},
            {"slot":1,"state":3,"tg_id":742,"enc":true,"algid":43},
            {"slot":2,"state":1,"tg_id":0},
            {"slot":8,"state":2,"tg_id":743}
        ]});
        let Some(Frame::Call { data }) = project(frame).unwrap() else {
            panic!("call frame was not projected");
        };
        assert_eq!(
            serde_json::to_value(data).unwrap(),
            json!({"slots":[
                {"slot":0,"state":2,"tg_id":0,"protocol_label":"P25p1","enc":null},
                {"slot":1,"state":3,"tg_id":0,"enc":true}
            ]})
        );
    }

    #[test]
    fn removes_native_status_details_and_does_not_advertise_tuning() {
        let frame = json!({"type":"status","available":true,"synctype":4,"protocol":"P25p1","tunable":true,
            "message":{"text":"radio activity"},"slots":[{"src_id":734}],"decryption":{"key":"omit"}});
        let Some(Frame::Status { data }) = project(frame).unwrap() else {
            panic!("status frame was not projected");
        };
        assert_eq!(
            serde_json::to_value(data).unwrap(),
            json!({
                "available":true,"synctype":4,"protocol":"P25p1","tunable":false
            })
        );
    }

    #[test]
    fn private_credentials_are_unique_and_never_arguments() {
        let mut first = Command::new("decoder");
        let mut second = Command::new("decoder");
        let a = Endpoint::new(&mut first).unwrap();
        let b = Endpoint::new(&mut second).unwrap();
        assert_eq!(a.address.ip(), Ipv4Addr::LOCALHOST);
        assert_ne!(a.token, b.token);
        assert_eq!(a.token.len(), 64);
        assert!(first.get_args().all(|arg| arg != a.token.as_str()));
    }

    #[test]
    fn refuses_to_authenticate_to_a_tokenless_decoder() {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let endpoint = Endpoint {
            address: listener.local_addr().unwrap(),
            token: "must-not-be-sent".into(),
        };
        let mut feed = Feed::new(endpoint, "iq");
        feed.poll().unwrap();
        let (mut socket, _) = listener.accept().unwrap();
        socket.set_read_timeout(Some(IO_INTERVAL)).unwrap();
        writeln!(
            socket,
            r#"{{"type":"welcome","protocol":1,"auth_required":false}}"#
        )
        .unwrap();
        assert!(feed
            .poll()
            .unwrap_err()
            .contains("authenticated protocol 1"));
        drop(feed);
        let mut received = Vec::new();
        io::Read::read_to_end(&mut socket, &mut received).unwrap();
        assert!(received.is_empty());
    }
}

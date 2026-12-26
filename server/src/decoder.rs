// SPDX-License-Identifier: GPL-3.0-or-later

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde::Serialize;

use crate::{
    clear_pcm,
    config::{Config, Input},
    shutdown, telemetry,
};

const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(20);
const STOP_GRACE: Duration = Duration::from_millis(500);
const REAP_TIMEOUT: Duration = Duration::from_secs(2);
const RECEIVE_BACKOFF: [Duration; 5] = [
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
    Duration::from_secs(8),
];

pub enum Action {
    Check,
    Replay,
    Receive,
}

pub enum Output {
    Quiet,
    Pcm(PathBuf),
    Telemetry,
    ClearPcm,
    ClearPcmWithTerminal,
}

impl Output {
    pub fn clear_pcm(&self) -> bool {
        matches!(self, Self::ClearPcm | Self::ClearPcmWithTerminal)
    }
}

pub fn run(config: &Config, action: Action, output: Output) -> Result<ExitCode, String> {
    let (timeout, success) = match action {
        Action::Check => (Some(PREFLIGHT_TIMEOUT), "Decoder CLI preflight passed."),
        Action::Replay => (config.timeout, "Decoder replay exited successfully."),
        Action::Receive => (config.timeout, "Decoder receive session exited."),
    };
    if shutdown::requested() {
        return Ok(ExitCode::from(130));
    }
    let started = Instant::now();
    let tagged = output.clear_pcm();
    let terminal = matches!(output, Output::ClearPcmWithTerminal);
    let telemetry_input =
        (tagged || matches!(output, Output::Telemetry)).then_some(match config.input {
            Input::Iq(_) => "iq",
            Input::Rtl(_) => "rtl-sdr",
            Input::Wav(_) => "wav",
        });
    let pcm = match output {
        Output::Pcm(path) => Some(open_pcm(&path)?),
        _ => None,
    };
    if let Some(input) = telemetry_input {
        telemetry::health(input, false, None)?;
    }
    let pcm_mode = tagged.then(|| {
        if matches!(config.mode, crate::config::Mode::Dmr) {
            clear_pcm::Mode::Dmr(config.dmr_scope)
        } else {
            clear_pcm::Mode::P25
        }
    });
    let mut result = supervise_decoder(
        started,
        timeout,
        receive_backoff(&action, tagged),
        telemetry_input,
        terminal,
        || {
            let mut command = decoder_command(config, pcm.is_some());
            let mut endpoint = None;
            if matches!(action, Action::Check) {
                command
                    .args(["--api", "0", "--print-config"])
                    .stdout(Stdio::null());
            } else if let Some(file) = &pcm {
                command.args(["--api", "0"]).stdout(
                    file.try_clone()
                        .map_err(|err| format!("cannot share PCM output: {err}"))?,
                );
            } else if telemetry_input.is_some() {
                command.stdout(Stdio::null());
                // Unlike normal CLI runs, do not forward any native text to the local host adapter.
                command.stderr(Stdio::null());
                endpoint = Some(telemetry::Endpoint::new(&mut command)?);
                if let Some(mode) = pcm_mode {
                    clear_pcm::enable(&mut command, mode);
                }
            } else {
                command.args(["--api", "0"]);
            }
            let mut child = command.spawn().map_err(|err| {
                format!("cannot start decoder {}: {err}", config.decoder.display())
            })?;
            let audio = child
                .stdout
                .take()
                .zip(pcm_mode)
                .map(|(out, mode)| clear_pcm::Pipe::new(out, mode));
            Ok((child, endpoint, audio))
        },
    );
    if let Some(input) = telemetry_input {
        let failed = (matches!(action, Action::Receive) && result.is_err()).then_some("failed");
        let output_result = telemetry::clear(input, failed);
        // A disconnected parent can't read the last line. Keep the original failure if it caused shutdown.
        if let Err(error) = output_result {
            return Err(result.err().map_or(error, SessionError::message));
        }
    }
    if terminal {
        // An interruption during deadline cleanup takes precedence over the configured limit.
        if matches!(result, Err(SessionError::DeadlineReaped(_))) && shutdown::requested() {
            result = Ok(SessionEnd::Interrupted);
        }
        telemetry::write_line(&TerminalRecord::new(
            timeout.expect("configured receive deadline"),
            &result,
        ))?;
    }
    let result = result.map_err(SessionError::message)?;
    match result {
        SessionEnd::Completed => {
            if telemetry_input.is_none() {
                println!("{success}");
            }
            Ok(ExitCode::SUCCESS)
        }
        SessionEnd::Interrupted => {
            eprintln!("dsdweb-headless: decoder interrupted");
            Ok(ExitCode::from(130))
        }
    }
}

fn receive_backoff(action: &Action, tagged: bool) -> &'static [Duration] {
    // A scoped listening attempt must stop if the serial cannot be opened or the child exits.
    // The operator can authorize a new attempt; native in-process recovery stays on its open device.
    if matches!(action, Action::Receive) && !tagged {
        &RECEIVE_BACKOFF
    } else {
        &[]
    }
}

fn open_pcm(path: &Path) -> Result<File, String> {
    // One open file spans every attempt. Children inherit duplicates of the same append-only
    // handle; no attempt reopens the path, truncates data or follows a replacement file.
    OpenOptions::new()
        .append(true)
        .create_new(true)
        .open(path)
        .map_err(|err| format!("cannot create PCM output {}: {err}", path.display()))
}

#[derive(Debug, PartialEq, Eq)]
enum SessionEnd {
    Completed,
    Interrupted,
}

#[derive(Debug)]
enum SessionError {
    DeadlineReaped(Duration),
    NativeExit(ExitStatus),
    Failed(String),
}

impl SessionError {
    fn message(self) -> String {
        match self {
            Self::DeadlineReaped(limit) => timeout_error(limit),
            Self::NativeExit(status) => format!("decoder failed ({status})"),
            Self::Failed(error) => error,
        }
    }
}

impl From<String> for SessionError {
    fn from(error: String) -> Self {
        Self::Failed(error)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "kebab-case")]
enum TerminalOutcome {
    DeadlineReaped,
    NativeExit,
    Failed,
    Interrupted,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TerminalRecord {
    #[serde(rename = "type")]
    kind: &'static str,
    version: u8,
    timeout_seconds: u64,
    outcome: TerminalOutcome,
}

impl TerminalRecord {
    fn new(timeout: Duration, result: &Result<SessionEnd, SessionError>) -> Self {
        let outcome = match result {
            Err(SessionError::DeadlineReaped(_)) => TerminalOutcome::DeadlineReaped,
            Ok(SessionEnd::Completed) | Err(SessionError::NativeExit(_)) => {
                TerminalOutcome::NativeExit
            }
            Err(SessionError::Failed(_)) => TerminalOutcome::Failed,
            Ok(SessionEnd::Interrupted) => TerminalOutcome::Interrupted,
        };
        Self {
            kind: "receiver-terminal",
            version: 1,
            timeout_seconds: timeout.as_secs(),
            outcome,
        }
    }
}

#[cfg(test)]
fn supervise(
    started: Instant,
    timeout: Option<Duration>,
    backoff: &[Duration],
    mut spawn: impl FnMut() -> Result<Child, String>,
) -> Result<SessionEnd, String> {
    supervise_decoder(started, timeout, backoff, None, false, || {
        spawn().map(|child| (child, None, None))
    })
    .map_err(SessionError::message)
}

fn supervise_decoder(
    started: Instant,
    timeout: Option<Duration>,
    backoff: &[Duration],
    telemetry_input: Option<&'static str>,
    terminal: bool,
    mut spawn: impl FnMut() -> Result<Attempt, String>,
) -> Result<SessionEnd, SessionError> {
    let mut retries = backoff.iter().copied().enumerate();
    loop {
        if shutdown::requested() {
            return Ok(SessionEnd::Interrupted);
        }
        if let Some(limit) = timeout.filter(|limit| started.elapsed() >= *limit) {
            return Err(timeout_error(limit).into());
        }
        let (child, endpoint, mut audio) = spawn()?;
        let mut decoder = Decoder(Some(child));
        let mut feed = endpoint
            .zip(telemetry_input)
            .map(|(endpoint, input)| telemetry::Feed::new(endpoint, input));
        // Keep native exit handling common even if exit races our deadline termination.
        let wait = match decoder.wait(started, timeout, feed.as_mut(), audio.as_mut(), terminal) {
            Ok(Outcome::TimedOut(limit)) if terminal => match decoder.stop_at_deadline() {
                Ok(Some(status)) => Ok(Outcome::Exited(status)),
                Ok(None) => {
                    feed.as_mut()
                        .expect("checked telemetry at deadline")
                        .finish_at_deadline()
                        .map_err(|error| format!("{}; {error}", timeout_error(limit)))?;
                    audio
                        .as_mut()
                        .expect("checked PCM at deadline")
                        .finish(true)
                        .map_err(|error| format!("{}; {error}", timeout_error(limit)))?;
                    return Err(SessionError::DeadlineReaped(limit));
                }
                Err(error) => return Err(format!("{}; {error}", timeout_error(limit)).into()),
            },
            wait => wait,
        };
        match wait {
            Ok(Outcome::Exited(status)) if status.success() => {
                if let Some(audio) = &mut audio {
                    audio.finish(terminal)?;
                }
                if let Some(feed) = &mut feed {
                    // Drain any last frames already delivered to the socket before the native exit.
                    feed.poll()?;
                    if !feed.ready() {
                        return Err(SessionError::Failed(
                            "decoder exited before private telemetry became ready".into(),
                        ));
                    }
                }
                return Ok(SessionEnd::Completed);
            }
            Ok(Outcome::Exited(status)) => {
                // The pinned decoder uses exit 1 for terminal USB failures. Startup failures
                // can share that exit code, so retry them under the same finite budget.
                if status.code() != Some(1) || backoff.is_empty() {
                    return Err(SessionError::NativeExit(status));
                }
                let Some((retry, delay)) = retries.next() else {
                    return Err(SessionError::Failed(format!(
                        "decoder failed ({status}); all {} receive retries exhausted",
                        backoff.len()
                    )));
                };
                drop(feed);
                drop(audio);
                if let Some(input) = telemetry_input {
                    telemetry::clear(input, Some("retrying"))?;
                }
                eprintln!(
                    "dsdweb-headless: decoder failed ({status}); retry {}/{} in {} ms with the same RTL-SDR serial and settings",
                    retry + 1,
                    backoff.len(),
                    delay.as_millis()
                );
                let delay = timeout.map_or(delay, |limit| {
                    delay.min(limit.saturating_sub(started.elapsed()))
                });
                wait_retry(delay);
            }
            Ok(Outcome::Interrupted) => {
                decoder
                    .stop(true)
                    .map_err(|err| format!("interrupted; {err}"))?;
                return Ok(SessionEnd::Interrupted);
            }
            Ok(Outcome::TimedOut(limit)) => {
                return Err(stop_after_error(&mut decoder, timeout_error(limit)).into());
            }
            Err(error) => return Err(stop_after_error(&mut decoder, error).into()),
        }
    }
}

type Attempt = (Child, Option<telemetry::Endpoint>, Option<clear_pcm::Pipe>);

fn timeout_error(limit: Duration) -> String {
    format!("decoder timed out after {} seconds", limit.as_secs())
}

fn wait_retry(delay: Duration) {
    let started = Instant::now();
    while !shutdown::requested() {
        let remaining = delay.saturating_sub(started.elapsed());
        if remaining.is_zero() {
            return;
        }
        thread::sleep(POLL_INTERVAL.min(remaining));
    }
}

fn decoder_command(config: &Config, pcm: bool) -> Command {
    let mut command = Command::new(&config.decoder);
    command.stdin(Stdio::null());
    for (key, _) in std::env::vars_os() {
        if key
            .to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("DSD_NEO_")
        {
            command.env_remove(key);
        }
    }
    command.env("DSD_NEO_NO_BOOTSTRAP", "1");
    command.args(["--frontend", "none", "--rdio-mode", "off"]);
    let output = if pcm { "-" } else { "null" };
    command.args([config.mode.argument(), "-o", output]);
    match &config.input {
        Input::Wav(path) => {
            command.arg("-i").arg(path);
        }
        Input::Iq(path) => {
            command
                .arg("--iq-replay")
                .arg(path)
                .args(["--iq-replay-rate", "realtime"]);
        }
        Input::Rtl(settings) => {
            command.arg("-i").arg(settings.input_spec());
        }
    }
    command
}

struct Decoder(Option<Child>);

enum Outcome {
    Exited(ExitStatus),
    Interrupted,
    TimedOut(Duration),
}

fn stop_after_error(decoder: &mut Decoder, error: String) -> String {
    match decoder.stop(false) {
        Ok(()) => error,
        Err(cleanup) => format!("{error}; {cleanup}"),
    }
}

impl Decoder {
    fn wait(
        &mut self,
        started: Instant,
        timeout: Option<Duration>,
        mut feed: Option<&mut telemetry::Feed>,
        mut audio: Option<&mut clear_pcm::Pipe>,
        terminal: bool,
    ) -> Result<Outcome, String> {
        loop {
            if shutdown::requested() {
                return Ok(Outcome::Interrupted);
            }
            if let Some(status) = self.poll()? {
                return Ok(Outcome::Exited(status));
            }
            let mut delay = POLL_INTERVAL;
            if let Some(limit) = timeout {
                let remaining = limit.saturating_sub(started.elapsed());
                // Terminal mode polls both pipes even at the deadline, before killing the child.
                if remaining.is_zero() && !terminal {
                    return Ok(Outcome::TimedOut(limit));
                }
                delay = delay.min(remaining);
            }
            if let Some(feed) = &mut feed {
                let feed_result = feed.poll();
                if feed_result.is_err() || feed.ended() {
                    // A terminal receiver failure can close its telemetry socket just before
                    // exiting. Give the decoder a bounded chance to report that exit for retry.
                    if shutdown::requested() {
                        return Ok(Outcome::Interrupted);
                    }
                    let grace = timeout.map_or(Duration::from_millis(250), |limit| {
                        Duration::from_millis(250).min(limit.saturating_sub(started.elapsed()))
                    });
                    if let Some(status) = self.wait_for_exit(grace)? {
                        return Ok(Outcome::Exited(status));
                    }
                    if let Some(limit) =
                        timeout.filter(|limit| !terminal && started.elapsed() >= *limit)
                    {
                        return Ok(Outcome::TimedOut(limit));
                    }
                    feed_result?;
                    return Err(
                        "private decoder telemetry closed while the decoder was still running"
                            .into(),
                    );
                }
            }
            if let Some(audio) = &mut audio {
                // Telemetry can block briefly. Don't publish that attempt's queued audio if
                // it exited, was interrupted, or passed the deadline while we were reading.
                if terminal {
                    if shutdown::requested() {
                        return Ok(Outcome::Interrupted);
                    }
                    if let Some(status) = self.poll()? {
                        return Ok(Outcome::Exited(status));
                    }
                }
                audio.poll(
                    (!terminal || timeout.is_some_and(|limit| started.elapsed() < limit))
                        && feed
                            .as_ref()
                            .is_some_and(|feed| feed.ready() && !feed.ended()),
                )?;
                if audio.ended() {
                    let grace = Duration::from_millis(250);
                    let grace = timeout.map_or(grace, |limit| {
                        grace.min(limit.saturating_sub(started.elapsed()))
                    });
                    if let Some(status) = self.wait_for_exit(grace)? {
                        return Ok(Outcome::Exited(status));
                    }
                    if let Some(limit) =
                        timeout.filter(|limit| !terminal && started.elapsed() >= *limit)
                    {
                        return Ok(Outcome::TimedOut(limit));
                    }
                    return Err("decoder clear PCM pipe closed while receiving".into());
                }
            }
            if terminal {
                if shutdown::requested() {
                    return Ok(Outcome::Interrupted);
                }
                if let Some(limit) = timeout.filter(|limit| started.elapsed() >= *limit) {
                    if !feed
                        .as_ref()
                        .is_some_and(|feed| feed.ready() && !feed.ended())
                    {
                        return Err(
                            "private decoder telemetry was not ready at the receive deadline"
                                .into(),
                        );
                    }
                    if !audio.as_ref().is_some_and(|audio| audio.ready()) {
                        return Err(
                            "decoder clear PCM pipe was not ready at the receive deadline".into(),
                        );
                    }
                    return Ok(Outcome::TimedOut(limit));
                }
            }
            thread::sleep(delay);
        }
    }

    fn poll(&mut self) -> Result<Option<ExitStatus>, String> {
        let child = self.0.as_mut().expect("decoder is still owned");
        let status = child
            .try_wait()
            .map_err(|err| format!("cannot wait for decoder: {err}"))?;
        if status.is_some() {
            self.0 = None;
        }
        Ok(status)
    }

    fn wait_for_exit(&mut self, limit: Duration) -> Result<Option<ExitStatus>, String> {
        let started = Instant::now();
        loop {
            if let Some(status) = self.poll()? {
                return Ok(Some(status));
            }
            let remaining = limit.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Ok(None);
            }
            thread::sleep(POLL_INTERVAL.min(remaining));
        }
    }

    fn stop_at_deadline(&mut self) -> Result<Option<ExitStatus>, String> {
        match self.poll() {
            Ok(Some(status)) => return Ok(Some(status)),
            Ok(None) => (),
            Err(error) => return Err(stop_after_error(self, error)),
        }
        let child = self.0.as_mut().expect("decoder is still owned");
        let terminate = deadline::terminate(child);
        match self.wait_for_exit(REAP_TIMEOUT) {
            Ok(Some(status)) if !deadline::terminated(status) => Ok(Some(status)),
            Ok(Some(_)) => terminate.map(|()| None).map_err(termination_error),
            Ok(None) => Err(terminate.err().map_or_else(
                || "decoder did not exit within 2 seconds of termination".into(),
                termination_error,
            )),
            Err(error) => Err(stop_after_error(self, error)),
        }
    }

    fn stop(&mut self, interrupted: bool) -> Result<(), String> {
        if interrupted {
            #[cfg(target_os = "linux")]
            shutdown::request_decoder_stop(self.0.as_ref().expect("decoder is still owned"));
            // On Windows a Ctrl+C in the same console can already have reached the decoder.
            // Poll briefly before force-terminating; on a programmatic parent-only event it may not exit first.
            if matches!(self.wait_for_exit(STOP_GRACE), Ok(Some(_))) {
                return Ok(());
            }
        }
        let child = self.0.as_mut().expect("decoder is still owned");
        let kill = child.kill();
        if self.wait_for_exit(REAP_TIMEOUT)?.is_some() {
            return Ok(());
        }
        match kill {
            Ok(()) => Err("decoder did not exit within 2 seconds of termination".into()),
            Err(err) => Err(termination_error(err)),
        }
    }
}

fn termination_error(error: std::io::Error) -> String {
    format!("could not terminate decoder: {error}")
}

// Require the exit status of our termination as well as a successful kill and reap. Native
// exit can race termination; Windows Child::kill uses the same code (1) as a native failure.
#[cfg(target_os = "linux")]
mod deadline {
    use std::os::unix::process::ExitStatusExt;
    use std::process::{Child, ExitStatus};

    pub fn terminate(child: &mut Child) -> std::io::Result<()> {
        child.kill()
    }

    pub fn terminated(status: ExitStatus) -> bool {
        status.signal() == Some(9) // SIGKILL, sent by Child::kill
    }
}

#[cfg(windows)]
mod deadline {
    use std::io;
    use std::os::windows::io::{AsRawHandle, RawHandle};
    use std::process::{Child, ExitStatus};

    const EXIT_CODE: i32 = 0x44534457;

    pub fn terminate(child: &mut Child) -> io::Result<()> {
        #[link(name = "kernel32")]
        extern "system" {
            fn TerminateProcess(process: RawHandle, exit_code: u32) -> i32;
        }

        // This is the owned child handle, with the same access as Child::kill.
        if unsafe { TerminateProcess(child.as_raw_handle(), EXIT_CODE as u32) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn terminated(status: ExitStatus) -> bool {
        status.code() == Some(EXIT_CODE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retries_after_exit_one_and_preserves_pcm_across_attempts() {
        let path = std::env::temp_dir().join(format!("dsdweb-recovery-{}.pcm", std::process::id()));
        let file = open_pcm(&path).unwrap();
        let mut exits = [1, 0].into_iter();
        let result = supervise(Instant::now(), None, &[Duration::ZERO], || {
            fixture_child(exits.next().expect("at most two attempts"))
                .stdout(file.try_clone().unwrap())
                .spawn()
                .map_err(|err| err.to_string())
        });
        drop(file);
        let data = std::fs::read(&path);
        std::fs::remove_file(&path).unwrap();
        assert_eq!(result.unwrap(), SessionEnd::Completed);
        let data = data.unwrap();
        let first = data.windows(2).position(|pair| pair == [1, 0]).unwrap();
        let second = data.windows(2).position(|pair| pair == [0, 0]).unwrap();
        assert!(
            first < second,
            "first attempt's marker must precede the second attempt's marker"
        );
    }

    #[test]
    fn stops_after_exhausting_the_retry_budget() {
        let mut attempts = 0;
        let result = supervise(Instant::now(), None, &[Duration::ZERO; 2], || {
            attempts += 1;
            fixture_child(1)
                .stdout(Stdio::null())
                .spawn()
                .map_err(|err| err.to_string())
        });
        assert_eq!(attempts, 3);
        assert!(result
            .unwrap_err()
            .contains("all 2 receive retries exhausted"));
    }

    #[test]
    fn does_not_retry_unrelated_exit_codes_or_spawn_failures() {
        let mut attempts = 0;
        let result = supervise(Instant::now(), None, &[Duration::ZERO; 2], || {
            attempts += 1;
            fixture_child(42)
                .stdout(Stdio::null())
                .spawn()
                .map_err(|err| err.to_string())
        });
        assert_eq!(attempts, 1);
        assert!(result.unwrap_err().contains("42"));
        let result = supervise(Instant::now(), None, &[Duration::ZERO; 2], || {
            attempts += 1;
            Err("not executable".into())
        });
        assert_eq!(attempts, 2);
        assert_eq!(result.unwrap_err(), "not executable");
    }

    #[test]
    fn session_deadline_also_limits_backoff() {
        let mut attempts = 0;
        let started = Instant::now();
        let result = supervise_decoder(
            started,
            Some(Duration::from_secs(1)),
            &[Duration::from_secs(4)],
            None,
            true,
            || {
                attempts += 1;
                fixture_child(1)
                    .stdout(Stdio::null())
                    .spawn()
                    .map(|child| (child, None, None))
                    .map_err(|err| err.to_string())
            },
        );
        assert_eq!(attempts, 1);
        assert!(
            matches!(result, Err(SessionError::Failed(error)) if error.contains("timed out after 1 seconds"))
        );
        assert!(started.elapsed() < Duration::from_secs(3));
    }

    #[test]
    fn terminal_record_requires_a_live_ready_pipeline_and_a_reaped_deadline() {
        let limit = Duration::from_secs(2);
        for (scenario, outcome) in [
            ("deadline", "deadline-reaped"),
            ("native-exit", "native-exit"),
            ("telemetry-closed", "failed"),
            ("telemetry-late-invalid", "failed"),
            ("pcm-closed", "failed"),
            ("pcm-unready", "failed"),
        ] {
            let mut attempts = 0;
            let result = supervise_decoder(
                Instant::now(),
                Some(limit),
                receive_backoff(&Action::Receive, Output::ClearPcmWithTerminal.clear_pcm()),
                Some("rtl-sdr"),
                true,
                || {
                    attempts += 1;
                    assert_eq!(
                        attempts, 1,
                        "scoped clear PCM must not restart the native process"
                    );
                    terminal_fixture(scenario)
                },
            );
            assert_eq!(attempts, 1);
            let record = serde_json::to_value(TerminalRecord::new(limit, &result)).unwrap();
            assert_eq!(
                record,
                serde_json::json!({
                    "type": "receiver-terminal", "version": 1, "timeoutSeconds": 2, "outcome": outcome
                }),
                "{scenario}: {result:?}",
            );
        }
    }

    fn terminal_fixture(scenario: &str) -> Result<Attempt, String> {
        use std::net::{Ipv4Addr, TcpListener};

        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let endpoint = telemetry::Endpoint::test(address);
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "decoder::tests::fixture_receive"])
            .env("HEADLESS_TEST_ADDR", address.to_string())
            .env("HEADLESS_TEST_SCENARIO", scenario)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        // libtest prints its own banner before invoking the fixture. Strip it from the test
        // stream; real native stdout goes directly to Pipe.
        let output = std::io::BufReader::new(child.stdout.take().unwrap());
        let output = FixtureOutput {
            output,
            banner: true,
        };
        let audio = clear_pcm::Pipe::new(
            output,
            clear_pcm::Mode::Dmr(Some(crate::config::DmrScope { cc: 1, tg: 1 })),
        );
        Ok((child, Some(endpoint), Some(audio)))
    }

    struct FixtureOutput {
        output: std::io::BufReader<std::process::ChildStdout>,
        banner: bool,
    }

    impl std::io::Read for FixtureOutput {
        fn read(&mut self, bytes: &mut [u8]) -> std::io::Result<usize> {
            use std::io::BufRead;

            if self.banner {
                let mut line = Vec::new();
                loop {
                    line.clear();
                    if self.output.read_until(b'\n', &mut line)? == 0 {
                        return Ok(0);
                    }
                    if line == b"fixture-start\n" || line == b"fixture-start\r\n" {
                        break;
                    }
                }
                self.banner = false;
            }
            self.output.read(bytes)
        }
    }

    #[test]
    #[ignore = "child process for the terminal outcome test"]
    fn fixture_receive() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::{Shutdown, TcpListener};

        let Ok(address) = std::env::var("HEADLESS_TEST_ADDR") else {
            return;
        };
        let scenario = std::env::var("HEADLESS_TEST_SCENARIO").unwrap();
        let listener = TcpListener::bind(address).unwrap();
        let (socket, _) = listener.accept().unwrap();
        socket
            .set_read_timeout(Some(Duration::from_secs(4)))
            .unwrap();
        let mut socket = BufReader::new(socket);
        writeln!(
            socket.get_mut(),
            r#"{{"type":"welcome","protocol":1,"auth_required":true}}"#
        )
        .unwrap();
        let mut line = String::new();
        socket.read_line(&mut line).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&line).unwrap()["params"]["token"],
            "test"
        );
        writeln!(
            socket.get_mut(),
            r#"{{"id":1,"ok":true,"authenticated":true}}"#
        )
        .unwrap();
        line.clear();
        socket.read_line(&mut line).unwrap();
        writeln!(
            socket.get_mut(),
            "{{\"id\":2,\"ok\":true}}\n{{\"type\":\"status\",\"available\":true,\"synctype\":-1}}"
        )
        .unwrap();
        let mut out = std::io::stdout().lock();
        writeln!(out, "\nfixture-start").unwrap();
        if scenario != "pcm-unready" {
            writeln!(out, r#"{{"type":"clear-pcm-start","version":2}}"#).unwrap();
        }
        out.flush().unwrap();
        match scenario.as_str() {
            "native-exit" => {
                thread::sleep(Duration::from_millis(1100));
                // A final checked frame may be queued during a failing attempt. Its native
                // epoch must never carry forward to a new listening attempt.
                writeln!(out, r#"{{"type":"clear-pcm","verdict":"clear","protocol":"dmr","slot":0,"epoch":"1","samplePos":0,"tg":1,"src":2,"cc":1,"pcm":"{}"}}"#, "0000".repeat(160)).unwrap();
                std::process::exit(1);
            }
            "telemetry-closed" => {
                thread::sleep(Duration::from_millis(1775));
                socket.get_mut().shutdown(Shutdown::Both).unwrap();
            }
            "telemetry-late-invalid" => {
                socket.get_mut().write_all(b"{\"type\":\"").unwrap();
            }
            "pcm-closed" => {
                thread::sleep(Duration::from_millis(1775));
                fixture_close_stdout();
            }
            _ => (),
        }
        thread::sleep(Duration::from_secs(5));
    }

    #[cfg(target_os = "linux")]
    fn fixture_close_stdout() {
        extern "C" {
            fn close(fd: i32) -> i32;
        }
        assert_eq!(unsafe { close(1) }, 0);
    }

    #[cfg(windows)]
    fn fixture_close_stdout() {
        use std::os::windows::io::RawHandle;
        #[link(name = "kernel32")]
        extern "system" {
            fn GetStdHandle(kind: u32) -> RawHandle;
            fn CloseHandle(handle: RawHandle) -> i32;
        }
        assert_ne!(unsafe { CloseHandle(GetStdHandle(-11_i32 as u32)) }, 0);
    }

    fn fixture_child(exit: i32) -> Command {
        let mut command = Command::new(std::env::current_exe().unwrap());
        command
            .args(["--ignored", "--exact", "decoder::tests::fixture_decoder"])
            .env("HEADLESS_TEST_DECODER_EXIT", exit.to_string())
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        command
    }

    #[test]
    #[ignore = "child process for the retry tests"]
    fn fixture_decoder() {
        use std::io::Write;

        let Some(exit) = std::env::var_os("HEADLESS_TEST_DECODER_EXIT") else {
            return;
        };
        let exit = exit.to_str().unwrap().parse::<u8>().unwrap();
        // Write a two-byte sample marker directly; the parent ignores libtest's text.
        std::io::stdout().write_all(&[exit, 0]).unwrap();
        std::io::stdout().flush().unwrap();
        std::process::exit(i32::from(exit));
    }

    #[test]
    fn terminates_and_reaps_a_running_decoder_after_timeout() {
        // The test runner's own executable makes a direct child on both platforms.
        // No shell, real decoder, platform package, or radio is needed.
        let child = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "decoder::tests::sleeping_decoder"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let started = Instant::now();
        let mut decoder = Decoder(Some(child));
        let limit = Duration::from_millis(100);
        let result = decoder.wait(started, Some(limit), None, None, false);
        if decoder.0.is_some() {
            decoder.stop(false).unwrap();
        }
        assert!(matches!(result.unwrap(), Outcome::TimedOut(duration) if duration == limit));
        assert!(decoder.0.is_none());
        assert!(started.elapsed() < REAP_TIMEOUT + Duration::from_secs(1));
    }

    #[test]
    #[ignore = "child process for the timeout test"]
    fn sleeping_decoder() {
        thread::sleep(Duration::from_secs(5));
    }
}

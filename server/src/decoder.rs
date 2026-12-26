// SPDX-License-Identifier: GPL-3.0-or-later

use std::fs::{File, OpenOptions};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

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
    Telemetry { clear_pcm: bool },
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
    let telemetry_input =
        matches!(output, Output::Telemetry { .. }).then_some(match config.input {
            Input::Iq(_) => "iq",
            Input::Rtl(_) => "rtl-sdr",
            Input::Wav(_) => "wav",
        });
    let tagged = matches!(output, Output::Telemetry { clear_pcm: true });
    let pcm = match output {
        Output::Pcm(path) => Some(open_pcm(&path)?),
        _ => None,
    };
    // A scoped listening attempt must stop if the serial cannot be opened or the child exits.
    // The operator can authorize a new attempt; native in-process recovery stays on its open device.
    let backoff = if matches!(action, Action::Receive) && !tagged {
        &RECEIVE_BACKOFF[..]
    } else {
        &[]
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
    let result = supervise_decoder(started, timeout, backoff, telemetry_input, pcm_mode, || {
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
        let child = command
            .spawn()
            .map_err(|err| format!("cannot start decoder {}: {err}", config.decoder.display()))?;
        Ok((child, endpoint))
    });
    if let Some(input) = telemetry_input {
        let failed = (matches!(action, Action::Receive) && result.is_err()).then_some("failed");
        let output_result = telemetry::clear(input, failed);
        // A disconnected parent can't read the last line. Keep the original failure if it caused shutdown.
        if result.is_ok() {
            output_result?;
        }
    }
    let result = result?;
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

#[cfg(test)]
fn supervise(
    started: Instant,
    timeout: Option<Duration>,
    backoff: &[Duration],
    mut spawn: impl FnMut() -> Result<Child, String>,
) -> Result<SessionEnd, String> {
    supervise_decoder(started, timeout, backoff, None, None, || {
        spawn().map(|child| (child, None))
    })
}

fn supervise_decoder(
    started: Instant,
    timeout: Option<Duration>,
    backoff: &[Duration],
    telemetry_input: Option<&'static str>,
    pcm_mode: Option<clear_pcm::Mode>,
    mut spawn: impl FnMut() -> Result<(Child, Option<telemetry::Endpoint>), String>,
) -> Result<SessionEnd, String> {
    let mut retries = backoff.iter().copied().enumerate();
    loop {
        if shutdown::requested() {
            return Ok(SessionEnd::Interrupted);
        }
        if let Some(limit) = timeout.filter(|limit| started.elapsed() >= *limit) {
            return Err(timeout_error(limit));
        }
        let (mut child, endpoint) = spawn()?;
        let mut audio = child
            .stdout
            .take()
            .zip(pcm_mode)
            .map(|(out, mode)| clear_pcm::Pipe::new(out, mode));
        let mut decoder = Decoder(Some(child));
        let mut feed = endpoint
            .zip(telemetry_input)
            .map(|(endpoint, input)| telemetry::Feed::new(endpoint, input));
        let wait = decoder.wait(started, timeout, feed.as_mut(), audio.as_mut());
        match wait {
            Ok(Outcome::Exited(status)) if status.success() => {
                if let Some(audio) = &mut audio {
                    audio.finish()?;
                }
                if let Some(feed) = &mut feed {
                    // Drain any last frames already delivered to the socket before the native exit.
                    feed.poll()?;
                    if !feed.ready() {
                        return Err("decoder exited before private telemetry became ready".into());
                    }
                }
                return Ok(SessionEnd::Completed);
            }
            Ok(Outcome::Exited(status)) => {
                // The pinned decoder uses exit 1 for terminal USB failures. Startup failures
                // can share that exit code, so retry them under the same finite budget.
                if status.code() != Some(1) || backoff.is_empty() {
                    return Err(format!("decoder failed ({status})"));
                }
                let Some((retry, delay)) = retries.next() else {
                    return Err(format!(
                        "decoder failed ({status}); all {} receive retries exhausted",
                        backoff.len()
                    ));
                };
                drop(feed);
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
                return Err(stop_after_error(&mut decoder, timeout_error(limit)));
            }
            Err(error) => return Err(stop_after_error(&mut decoder, error)),
        }
    }
}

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
                if remaining.is_zero() {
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
                    if let Some(limit) = timeout.filter(|limit| started.elapsed() >= *limit) {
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
                audio.poll(
                    feed.as_ref()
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
                    if let Some(limit) = timeout.filter(|limit| started.elapsed() >= *limit) {
                        return Ok(Outcome::TimedOut(limit));
                    }
                    return Err("decoder clear PCM pipe closed while receiving".into());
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
            Err(err) => Err(format!("could not terminate decoder: {err}")),
        }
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
        let result = supervise(
            started,
            Some(Duration::from_secs(1)),
            &[Duration::from_secs(4)],
            || {
                attempts += 1;
                fixture_child(1)
                    .stdout(Stdio::null())
                    .spawn()
                    .map_err(|err| err.to_string())
            },
        );
        assert_eq!(attempts, 1);
        assert!(result.unwrap_err().contains("timed out after 1 seconds"));
        assert!(started.elapsed() < Duration::from_secs(3));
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
        let result = decoder.wait(started, Some(limit), None, None);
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

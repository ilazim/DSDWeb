// SPDX-License-Identifier: GPL-3.0-or-later

use std::fs::OpenOptions;
use std::path::Path;
use std::process::{Child, Command, ExitCode, ExitStatus, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use crate::{
    config::{Config, Input},
    shutdown,
};

const PREFLIGHT_TIMEOUT: Duration = Duration::from_secs(5);
const POLL_INTERVAL: Duration = Duration::from_millis(20);
const STOP_GRACE: Duration = Duration::from_millis(500);
const REAP_TIMEOUT: Duration = Duration::from_secs(2);

pub enum Action {
    Check,
    Replay,
    Receive,
}

pub fn run(config: &Config, action: Action, pcm: Option<&Path>) -> Result<ExitCode, String> {
    let (timeout, success) = match action {
        Action::Check => (Some(PREFLIGHT_TIMEOUT), "Decoder CLI preflight passed."),
        Action::Replay => (config.timeout, "Decoder replay exited successfully."),
        Action::Receive => (config.timeout, "Decoder receive session exited."),
    };
    if shutdown::requested() {
        return Ok(ExitCode::from(130));
    }
    let mut command = decoder_command(config, pcm.is_some());
    if matches!(action, Action::Check) {
        command.arg("--print-config").stdout(Stdio::null());
    } else if let Some(path) = pcm {
        let output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .map_err(|err| format!("cannot create PCM output {}: {err}", path.display()))?;
        command.stdout(output);
    }

    let child = command
        .spawn()
        .map_err(|err| format!("cannot start decoder {}: {err}", config.decoder.display()))?;
    // Drop the parent's copy of the PCM file handle as soon as the child has inherited it.
    drop(command);
    let mut decoder = Decoder(Some(child));
    match decoder.wait(timeout) {
        Ok(Outcome::Exited(status)) if status.success() => {
            println!("{success}");
            Ok(ExitCode::SUCCESS)
        }
        Ok(Outcome::Exited(status)) => Err(format!("decoder failed ({status})")),
        Ok(Outcome::Interrupted) => {
            decoder
                .stop(true)
                .map_err(|err| format!("interrupted; {err}"))?;
            eprintln!("dsdweb-headless: decoder interrupted");
            Ok(ExitCode::from(130))
        }
        Ok(Outcome::TimedOut(limit)) => {
            let error = format!("decoder timed out after {} seconds", limit.as_secs());
            Err(stop_after_error(&mut decoder, error))
        }
        Err(error) => Err(stop_after_error(&mut decoder, error)),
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
    command.args(["--api", "0", "--frontend", "none", "--rdio-mode", "off"]);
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
    fn wait(&mut self, timeout: Option<Duration>) -> Result<Outcome, String> {
        let started = Instant::now();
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

    fn wait_for_stop(&mut self, limit: Duration) -> Result<bool, String> {
        let started = Instant::now();
        loop {
            if self.poll()?.is_some() {
                return Ok(true);
            }
            let remaining = limit.saturating_sub(started.elapsed());
            if remaining.is_zero() {
                return Ok(false);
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
            if matches!(self.wait_for_stop(STOP_GRACE), Ok(true)) {
                return Ok(());
            }
        }
        let child = self.0.as_mut().expect("decoder is still owned");
        let kill = child.kill();
        if self.wait_for_stop(REAP_TIMEOUT)? {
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
        let result = decoder.wait(Some(limit));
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

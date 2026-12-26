// SPDX-License-Identifier: GPL-3.0-or-later

mod clear_pcm;
mod config;
mod decoder;
mod shutdown;
mod telemetry;

use std::path::{Path, PathBuf};
use std::process::ExitCode;

use config::{Config, Input};

const USAGE: &str = "Usage: dsdweb-headless check --config <file>
       dsdweb-headless <replay|receive> --config <file> [--pcm <new-file>]
       dsdweb-headless <replay|receive> --config <file> --telemetry
       dsdweb-headless replay --config <file> --clear-pcm

  check    Validate the source and ask the decoder to parse its options, without starting reception.
  replay   Run one local WAV or I/Q capture and exit at EOF.
  receive  Run one foreground RTL-SDR session; retry native receiver failures on the same serial.
  --pcm    Write raw decoded audio to a new file; audio is discarded by default.
  --telemetry  Pipe receiver health, status and call state as Remote v3 JSON lines (no audio).
  --clear-pcm  Also pipe checked clear blocks (patched P25 Phase 1 I/Q replay only).

Configuration: UTF-8 text, one key=value per line; # starts a comment line.
  decoder          Path to a trusted native dsd-neo executable from the pinned submodule.
  source           wav (default), iq or rtl.
  input            WAV file or I/Q .json sidecar; required for wav and iq.
  rtl_serial       Exact USB serial; required for rtl.
  frequency_hz     1000000..2200000000; required for rtl.
  gain_db          0 (automatic) or 1..49; required for rtl.
  ppm              -1000..1000; required for rtl.
  mode             auto (default), p25-phase1 or dmr.
  timeout_seconds  1..86400 for the whole session, including retries (default 60 for replay, unlimited for receive).
Relative configuration paths resolve from that file's directory; --pcm is relative to the current directory.";

fn run() -> Result<ExitCode, String> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let (verb, path, output) = match args.as_slice() {
        [arg] if arg == "--help" || arg == "-h" => {
            println!("{USAGE}");
            return Ok(ExitCode::SUCCESS);
        }
        [arg] if arg == "--version" || arg == "-V" => {
            println!("dsdweb-headless {}", env!("CARGO_PKG_VERSION"));
            return Ok(ExitCode::SUCCESS);
        }
        [verb, flag, path]
            if flag == "--config" && (verb == "check" || verb == "replay" || verb == "receive") =>
        {
            (verb, path, decoder::Output::Quiet)
        }
        [verb, flag, path, output_flag, output]
            if flag == "--config"
                && output_flag == "--pcm"
                && (verb == "replay" || verb == "receive") =>
        {
            (verb, path, decoder::Output::Pcm(PathBuf::from(output)))
        }
        [verb, flag, path, output_flag]
            if flag == "--config"
                && output_flag == "--telemetry"
                && (verb == "replay" || verb == "receive") =>
        {
            (verb, path, decoder::Output::Telemetry { clear_pcm: false })
        }
        [verb, flag, path, output_flag]
            if verb == "replay" && flag == "--config" && output_flag == "--clear-pcm" =>
        {
            (verb, path, decoder::Output::Telemetry { clear_pcm: true })
        }
        _ => {
            eprintln!("{USAGE}");
            return Ok(ExitCode::from(2));
        }
    };

    let config = Config::load(Path::new(path))?;
    if matches!(output, decoder::Output::Telemetry { clear_pcm: true })
        && !(matches!(config.input, Input::Iq(_)) && matches!(config.mode, config::Mode::P25Phase1))
    {
        return Err("--clear-pcm requires source=iq and mode=p25-phase1".into());
    }
    let action = match (verb.to_str(), &config.input) {
        (Some("check"), _) => decoder::Action::Check,
        (Some("replay"), Input::Wav(_) | Input::Iq(_)) => decoder::Action::Replay,
        (Some("receive"), Input::Rtl(_)) => decoder::Action::Receive,
        (Some("receive"), _) => return Err("receive requires source=rtl".into()),
        _ => return Err("replay requires source=wav or source=iq".into()),
    };
    shutdown::install()?;
    decoder::run(&config, action, output)
}

fn main() -> ExitCode {
    match run() {
        Ok(status) => status,
        Err(error) => {
            eprintln!("dsdweb-headless: {error}");
            ExitCode::FAILURE
        }
    }
}

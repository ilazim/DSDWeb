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
       dsdweb-headless <replay|receive> --config <file> --clear-pcm

  check    Validate the source and ask the decoder to parse its options, without starting reception.
  replay   Run one local WAV or I/Q capture and exit at EOF.
  receive  Run one foreground RTL-SDR session; retry native receiver failures on the same serial.
  --pcm    Write raw decoded audio to a new file; audio is discarded by default.
  --telemetry  Pipe receiver health, status and call state as Remote v3 JSON lines (no audio).
  --clear-pcm  Also pipe checked clear blocks (DMR I/Q or scoped RTL-SDR; P25 Phase 1 I/Q).

Configuration: UTF-8 text, one key=value per line; # starts a comment line.
  decoder          Path to a trusted native dsd-neo executable from the pinned submodule.
  source           wav (default), iq or rtl.
  input            WAV file or I/Q .json sidecar; required for wav and iq.
  rtl_serial       Exact USB serial; required for rtl.
  frequency_hz     1000000..2200000000; required for rtl.
  gain_db          0 (automatic) or 1..49; required for rtl.
  ppm              -1000..1000; required for rtl.
  mode             auto (default), p25-phase1 or dmr.
  dmr_cc, dmr_tg    Required color code (0..15) and group (1..16777215) for live clear DMR audio.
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
            (verb, path, decoder::Output::Telemetry)
        }
        [verb, flag, path, output_flag]
            if (verb == "replay" || verb == "receive")
                && flag == "--config"
                && output_flag == "--clear-pcm" =>
        {
            (verb, path, decoder::Output::ClearPcm)
        }
        [verb, flag, path, output_flag, terminal_flag]
            if verb == "receive"
                && flag == "--config"
                && output_flag == "--clear-pcm"
                && terminal_flag == "--terminal-outcome" =>
        {
            (verb, path, decoder::Output::ClearPcmWithTerminal)
        }
        _ => {
            eprintln!("{USAGE}");
            return Ok(ExitCode::from(2));
        }
    };

    let config = Config::load(Path::new(path))?;
    if output.clear_pcm()
        && !matches!(
            (&config.input, &config.mode, config.dmr_scope),
            (Input::Iq(_), config::Mode::P25Phase1 | config::Mode::Dmr, _)
                | (Input::Rtl(_), config::Mode::Dmr, Some(_))
        )
    {
        return Err("--clear-pcm requires P25 Phase 1 or DMR I/Q replay, or RTL-SDR DMR with dmr_cc and dmr_tg".into());
    }
    let action = match (verb.to_str(), &config.input) {
        (Some("check"), _) => decoder::Action::Check,
        (Some("replay"), Input::Wav(_) | Input::Iq(_)) => decoder::Action::Replay,
        (Some("receive"), Input::Rtl(_)) => decoder::Action::Receive,
        (Some("receive"), _) => return Err("receive requires source=rtl".into()),
        _ => return Err("replay requires source=wav or source=iq".into()),
    };
    if matches!(output, decoder::Output::ClearPcmWithTerminal) && config.timeout.is_none() {
        return Err("--terminal-outcome requires timeout_seconds".into());
    }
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

// SPDX-License-Identifier: GPL-3.0-or-later

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::Duration;

const MAX_CONFIG_BYTES: u64 = 16 * 1024;
const MAX_RTL_SERIAL_BYTES: usize = 127;

type Settings<'a> = BTreeMap<&'a str, &'a str>;

pub struct Config {
    pub decoder: PathBuf,
    pub input: Input,
    pub mode: Mode,
    pub timeout: Option<Duration>,
    pub dmr_scope: Option<DmrScope>,
}

#[derive(Clone, Copy)]
pub struct DmrScope {
    pub cc: u8,
    pub tg: u32,
}

pub enum Input {
    Wav(PathBuf),
    Iq(PathBuf),
    Rtl(RtlSettings),
}

pub struct RtlSettings {
    serial: String,
    frequency_hz: u32,
    gain_db: u8,
    ppm: i16,
}

impl RtlSettings {
    fn parse(settings: &Settings<'_>) -> Result<Self, String> {
        let serial = required(settings, "rtl_serial")?;
        if serial.len() > MAX_RTL_SERIAL_BYTES
            || !serial
                .bytes()
                .all(|byte| matches!(byte, b' '..=b'~') && !matches!(byte, b':' | b'"'))
        {
            return Err(
                "rtl_serial must be 1 to 127 printable ASCII bytes without ':' or '\"'".into(),
            );
        }
        // Validate the CLI frequency range here; the selected tuner checks its actual coverage.
        let frequency_hz = required(settings, "frequency_hz")?
            .parse::<u32>()
            .ok()
            .filter(|value| (1_000_000..=2_200_000_000).contains(value))
            .ok_or("frequency_hz must be an integer from 1000000 through 2200000000")?;
        let gain_db = required(settings, "gain_db")?
            .parse::<u8>()
            .ok()
            .filter(|value| *value <= 49)
            .ok_or("gain_db must be 0 (automatic) or an integer from 1 through 49")?;
        let ppm = required(settings, "ppm")?
            .parse::<i16>()
            .ok()
            .filter(|value| (-1000..=1000).contains(value))
            .ok_or("ppm must be an integer from -1000 through 1000")?;
        Ok(Self {
            serial: serial.to_owned(),
            frequency_hz,
            gain_db,
            ppm,
        })
    }

    pub fn input_spec(&self) -> String {
        // Always force serial lookup, even for a serial such as `1` that looks like a device index.
        format!(
            "rtl:serial={}:{}:{}:{}:48:0:2:bias=off",
            self.serial, self.frequency_hz, self.gain_db, self.ppm
        )
    }
}

pub enum Mode {
    Auto,
    P25Phase1,
    Dmr,
}

impl Mode {
    pub fn argument(&self) -> &'static str {
        match self {
            Self::Auto => "-fa",
            Self::P25Phase1 => "-f1",
            Self::Dmr => "-fs",
        }
    }
}

impl Config {
    pub fn load(path: &Path) -> Result<Self, String> {
        let absolute = std::env::current_dir()
            .map_err(|err| format!("cannot get the current directory: {err}"))?
            .join(path);
        let result = Self::read(&absolute);
        result.map_err(|err| format!("{}: {err}", path.display()))
    }

    fn read(path: &Path) -> Result<Self, String> {
        if !fs::metadata(path).map_err(|err| err.to_string())?.is_file() {
            return Err("configuration must be a regular file".into());
        }
        let mut bytes = Vec::new();
        File::open(path)
            .and_then(|file| file.take(MAX_CONFIG_BYTES + 1).read_to_end(&mut bytes))
            .map_err(|err| err.to_string())?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            return Err("configuration exceeds 16 KiB".into());
        }
        let text = std::str::from_utf8(&bytes).map_err(|_| "configuration must be UTF-8")?;
        let settings = parse(text.trim_start_matches('\u{feff}'))?;
        let directory = path
            .parent()
            .ok_or("configuration has no parent directory")?;
        let decoder = required_path(&settings, directory, "decoder")?;
        #[cfg(windows)]
        if !has_extension(&decoder, "exe") {
            return Err("decoder must be an .exe file on Windows".into());
        }
        let source = settings.get("source").copied().unwrap_or("wav");
        let input = match source {
            "wav" | "iq" => {
                reject_keys(&settings, &["rtl_serial", "frequency_hz", "gain_db", "ppm"])?;
                let path = required_path(&settings, directory, "input")?;
                if source == "iq" {
                    if !has_extension(&path, "json") {
                        return Err("I/Q input must be a .json sidecar for a local capture".into());
                    }
                    Input::Iq(path)
                } else {
                    check_wav_header(&path)
                        .map_err(|err| format!("input {}: {err}", path.display()))?;
                    Input::Wav(path)
                }
            }
            "rtl" => {
                reject_keys(&settings, &["input"])?;
                Input::Rtl(RtlSettings::parse(&settings)?)
            }
            _ => return Err("source must be wav, iq or rtl".into()),
        };
        let mode = match settings.get("mode").copied().unwrap_or("auto") {
            "auto" => Mode::Auto,
            "p25-phase1" => Mode::P25Phase1,
            "dmr" => Mode::Dmr,
            _ => return Err("mode must be auto, p25-phase1 or dmr".into()),
        };
        let dmr_scope = if settings.contains_key("dmr_cc") || settings.contains_key("dmr_tg") {
            if !matches!(input, Input::Rtl(_)) || !matches!(mode, Mode::Dmr) {
                return Err("dmr_cc and dmr_tg require source=rtl and mode=dmr".into());
            }
            let cc = required(&settings, "dmr_cc")?
                .parse()
                .ok()
                .filter(|cc| *cc <= 15)
                .ok_or("dmr_cc must be an integer from 0 through 15")?;
            let tg = required(&settings, "dmr_tg")?
                .parse()
                .ok()
                .filter(|tg| (1..=0xff_ffff).contains(tg))
                .ok_or("dmr_tg must be an integer from 1 through 16777215")?;
            Some(DmrScope { cc, tg })
        } else {
            None
        };
        let default_timeout = if matches!(input, Input::Rtl(_)) {
            None
        } else {
            Some("60")
        };
        let timeout = settings
            .get("timeout_seconds")
            .copied()
            .or(default_timeout)
            .map(parse_timeout)
            .transpose()?;
        Ok(Self {
            decoder,
            input,
            mode,
            timeout,
            dmr_scope,
        })
    }
}

fn parse_timeout(raw: &str) -> Result<Duration, String> {
    raw.parse::<u64>()
        .ok()
        .filter(|value| (1..=86400).contains(value))
        .map(Duration::from_secs)
        .ok_or_else(|| "timeout_seconds must be an integer from 1 through 86400".into())
}

fn parse(source: &str) -> Result<Settings<'_>, String> {
    let mut settings = BTreeMap::new();
    for (index, raw_line) in source.lines().enumerate() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let number = index + 1;
        let (key, value) = line
            .split_once('=')
            .ok_or_else(|| format!("line {number}: expected key=value"))?;
        let (key, value) = (key.trim(), value.trim());
        if !matches!(
            key,
            "decoder"
                | "source"
                | "input"
                | "mode"
                | "timeout_seconds"
                | "dmr_cc"
                | "dmr_tg"
                | "rtl_serial"
                | "frequency_hz"
                | "gain_db"
                | "ppm"
        ) {
            return Err(format!("line {number}: unknown setting {key:?}"));
        }
        if value.is_empty() || value.contains('\0') {
            return Err(format!("line {number}: invalid value for {key}"));
        }
        if settings.insert(key, value).is_some() {
            return Err(format!("line {number}: duplicate setting {key}"));
        }
    }
    Ok(settings)
}

fn reject_keys(settings: &Settings<'_>, names: &[&str]) -> Result<(), String> {
    for name in names {
        if settings.contains_key(name) {
            return Err(format!("setting {name} is not valid for this source"));
        }
    }
    Ok(())
}

fn required<'a>(settings: &Settings<'a>, name: &str) -> Result<&'a str, String> {
    settings
        .get(name)
        .copied()
        .ok_or_else(|| format!("missing required setting {name}"))
}

fn required_path(settings: &Settings<'_>, directory: &Path, name: &str) -> Result<PathBuf, String> {
    let path = directory.join(required(settings, name)?);
    // Absolute input paths cannot be mistaken for an upstream device spec or option.
    if !path.is_absolute() {
        return Err(format!("{name} must resolve to an absolute file path"));
    }
    let metadata =
        fs::metadata(&path).map_err(|err| format!("{name} {}: {err}", path.display()))?;
    if !metadata.is_file() {
        return Err(format!("{name} {} must be a regular file", path.display()));
    }
    Ok(path)
}

fn has_extension(path: &Path, expected: &str) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case(expected))
}

fn check_wav_header(path: &Path) -> io::Result<()> {
    if !has_extension(path, "wav") {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "expected a .wav file",
        ));
    }
    let mut header = [0; 12];
    File::open(path)?.read_exact(&mut header)?;
    if !matches!(&header[..4], b"RIFF" | b"RIFX" | b"RF64") || &header[8..] != b"WAVE" {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "missing WAV container header",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const TUNING: &str = "rtl_serial=1234\nfrequency_hz=851375000\ngain_db=27\nppm=-3";

    #[test]
    fn numeric_serial_is_never_an_index() {
        let settings = RtlSettings::parse(&parse(TUNING).unwrap()).unwrap();
        assert_eq!(
            settings.input_spec(),
            "rtl:serial=1234:851375000:27:-3:48:0:2:bias=off"
        );
    }

    #[test]
    fn all_rtl_settings_are_required() {
        for key in ["rtl_serial", "frequency_hz", "gain_db", "ppm"] {
            let mut settings = parse(TUNING).unwrap();
            settings.remove(key);
            assert_eq!(
                RtlSettings::parse(&settings).err().unwrap(),
                format!("missing required setting {key}")
            );
        }
    }

    #[test]
    fn rejects_invalid_serial_and_tuning() {
        let overlong_serial = "A".repeat(128);
        for (key, value) in [
            ("rtl_serial", "123:1:0"),
            ("rtl_serial", "device\"name"),
            ("rtl_serial", "ä"),
            ("rtl_serial", overlong_serial.as_str()),
            ("frequency_hz", "0"),
            ("frequency_hz", "851.375M"),
            ("frequency_hz", "2200000001"),
            ("gain_db", "-1"),
            ("gain_db", "50"),
            ("ppm", "-1001"),
            ("ppm", "1001"),
        ] {
            let mut settings = parse(TUNING).unwrap();
            settings.insert(key, value);
            let err = RtlSettings::parse(&settings)
                .err()
                .expect("invalid tuning must fail");
            assert!(err.starts_with(key), "{key}={value}: {err}");
        }
    }

    #[test]
    fn accepts_tuning_boundaries_and_explicit_auto_gain() {
        let settings = parse("rtl_serial=0\nfrequency_hz=1000000\ngain_db=0\nppm=-1000").unwrap();
        assert_eq!(
            RtlSettings::parse(&settings).unwrap().input_spec(),
            "rtl:serial=0:1000000:0:-1000:48:0:2:bias=off"
        );
        let settings =
            parse("rtl_serial=00000001\nfrequency_hz=2200000000\ngain_db=49\nppm=1000").unwrap();
        assert!(RtlSettings::parse(&settings).is_ok());
    }
}

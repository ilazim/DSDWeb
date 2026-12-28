// SPDX-License-Identifier: GPL-3.0-or-later

use std::sync::atomic::{AtomicBool, Ordering};

static REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(target_os = "linux")]
const SIGTERM: std::ffi::c_int = 15;

pub fn requested() -> bool {
    REQUESTED.load(Ordering::Relaxed)
}

#[cfg(target_os = "linux")]
pub fn request_decoder_stop(child: &std::process::Child) {
    use std::ffi::c_int;

    extern "C" {
        fn kill(pid: c_int, number: c_int) -> c_int;
    }

    // A positive PID from our still-unreaped child can't refer to a different process.
    // Ignore failure here: the caller checks whether the child exited, then uses Child::kill.
    unsafe { kill(child.id() as c_int, SIGTERM) };
}

#[cfg(target_os = "linux")]
pub fn install() -> Result<(), String> {
    use std::ffi::c_int;

    extern "C" {
        fn signal(number: c_int, handler: extern "C" fn(c_int)) -> usize;
    }

    extern "C" fn request_shutdown(_number: c_int) {
        REQUESTED.store(true, Ordering::Relaxed);
    }

    const SIGHUP: c_int = 1;
    const SIGINT: c_int = 2;

    // The handler only stores to a lock-free atomic. Linux's SIG_ERR is (void *) -1.
    for number in [SIGHUP, SIGINT, SIGTERM] {
        if unsafe { signal(number, request_shutdown) } == usize::MAX {
            return Err(format!("cannot register signal {number}"));
        }
    }
    Ok(())
}

#[cfg(windows)]
pub fn install() -> Result<(), String> {
    #[link(name = "kernel32")]
    extern "system" {
        fn SetConsoleCtrlHandler(handler: extern "system" fn(u32) -> i32, add: i32) -> i32;
    }

    extern "system" fn request_shutdown(event: u32) -> i32 {
        if matches!(event, 0 | 1) {
            REQUESTED.store(true, Ordering::Relaxed);
            return 1;
        }
        0
    }

    // The handler stays registered until process exit and handles only Ctrl+C and Ctrl+Break.
    if unsafe { SetConsoleCtrlHandler(request_shutdown, 1) } == 0 {
        return Err(format!(
            "cannot register console handler: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(not(any(target_os = "linux", windows)))]
compile_error!("dsdweb-headless supports Windows and Linux");

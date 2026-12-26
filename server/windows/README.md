# Windows receiver job wrapper

`receiver-job.c` is a standalone Win32 launcher for Windows 11 x64. It is not part of the portable archive or the supplied Task Scheduler recipe. Build it using the local MinGW-w64 compiler already used for native receiver builds:

```powershell
gcc.exe -std=c17 -Wall -Wextra -Werror -O2 -municode -static -o C:\path\receiver-job.exe server\windows\receiver-job.c -ladvapi32
```

Run it as the intended receiver account. Supply absolute local paths; the state directory must be the same private directory configured in `host.json`. Run the usual mailbox commands from a separate shell.

```powershell
& C:\path\receiver-job.exe $Node "$Package\receiver-host.mjs" $Config $State
& $Node "$Package\receiver-host.mjs" stop $State
```

By default the launcher shares the caller's console and starts Node in a separate console process group. Ctrl+C or Ctrl+Break directed to the wrapper starts the existing `stop` command inside the same job and allows up to 25 seconds for that command and the supervisor to exit. `--no-window` before `$Node` starts the children without a new visible window; use the separate mailbox command for planned stops in a noninteractive run. The executable does not install or register anything, alter account privileges, or modify the host configuration or private state.

The wrapper uses an unnamed, non-inheritable job with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and no breakaway flags. It creates the supervisor suspended with `PROC_THREAD_ATTRIBUTE_JOB_LIST`, atomically joining the job before any supervisor code can run, and only then resumes it. If the OS cannot attach the job (including an incompatible parent job), startup fails. Child cleanup uses this invocation's job and process handles. An abnormal supervisor exit or an expired graceful deadline can leave descendants; if the job is not already empty, the wrapper terminates it and waits up to four seconds for zero active processes. It returns `124` after verified forced cleanup or `125` for a wrapper error; otherwise it returns the supervisor's exit code. Abrupt wrapper termination closes the last job handle and lets Windows terminate the tree.

## Opt-in Service Control Manager mode

Use the stable SCM name `DSDWebReceiver`, type `SERVICE_WIN32_OWN_PROCESS`, and the following binary argument layout. This is the installed binary command line, not a command to run interactively. The executable does not register a service. Do not supply extra arguments to `StartService`; configuration comes only from the installed arguments.

```text
"C:\path\receiver-job.exe" --service "C:\path\node.exe" "C:\path\receiver-host.mjs" "C:\private\host.json" "C:\private\state"
```

`--service` uses noninteractive child processes and cannot be combined with `--no-window`. Outside SCM it exits `125` with Win32 error `1063` and does not start Node. SCM sees `START_PENDING` during validation and launch, then `RUNNING` once the contained Node supervisor has been resumed. **`RUNNING` does not indicate receiver readiness.** The wrapper never reads `ready`; confirm a live response with `node receiver-host.mjs counts <state>`. A stale readiness marker is not a startup signal.

The SCM handler only signals the stop event. The service worker reports `STOP_PENDING`, starts the existing stop client in the same job when the mailbox is available, and gives it and the supervisor up to 25 seconds to exit. If stopped before the lock appears, it allows one second for the supervisor to exit or publish its lock, then uses the job fallback if needed. It reports `STOPPED` after cleanup and closing the job handle; nonzero exits are reported as service-specific failures, including `124` after verified forced cleanup and `125` for unverified cleanup. The wrapper does not request a system-wide shutdown delay; hard shutdown can leave a stale lock.

Use a dedicated unprivileged account with `Log on as a service`. Keep the executable, runtime, and config read-only to that account, and state private and writable. The supplied state directory must belong exclusively to this service; disable the scheduled task and do not run a foreground `serve` against it. A pre-existing or inaccessible `host.lock` blocks SCM startup. The wrapper does not retire locks, alter the profile or grants, configure service recovery, or forward child output to the Event Log. Its diagnostics contain operation names and error codes; SCM exposes the terminal service-specific code.

Before production use, qualify this entry point in a disposable Windows VM with the intended account and no interactive login. Check SCM startup, stop during startup and during synthetic replay, stop timeouts, wrapper death, and restart refusal with a stale lock. Confirm real Chrome, bridge, receiver, and decoder descendants remain in the job under Session 0 and that listeners close. Verify that a saved grant still works and a revoked grant remains revoked after a clean restart. Qualify Chrome sandbox and nested-job compatibility separately; job containment does not provide a browser sandbox. Automatic crash recovery requires a separate, reviewed keeper and lock-retirement design.

## Hardware-free check

The tests use private scratch state and dummy Node processes. They cover direct SCM-mode refusal with stale state present, forced termination of the job owner, an abnormal supervisor exit leaving a descendant, and normal mailbox stop. They do not register a service or start Chrome, the bridge, or the receiver. Set `DSDWEB_RECEIVER_JOB_EXE` to the wrapper built above and run:

```powershell
node --test server/windows/receiver-job.test.mjs
```

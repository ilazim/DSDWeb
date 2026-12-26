# Windows receiver job wrapper

`receiver-job.c` is a standalone Win32 launcher for Windows 11 x64. It is not part of the portable archive or the supplied Task Scheduler recipe. Build it using the local MinGW-w64 compiler already used for native receiver builds:

```powershell
gcc.exe -std=c17 -Wall -Wextra -Werror -O2 -municode -static -o C:\path\receiver-job.exe server\windows\receiver-job.c
```

Run it as the intended receiver account. Supply absolute local paths; the state directory must be the same private directory configured in `host.json`. Run the usual mailbox commands from a separate shell.

```powershell
& C:\path\receiver-job.exe $Node "$Package\receiver-host.mjs" $Config $State
& $Node "$Package\receiver-host.mjs" stop $State
```

By default the launcher shares the caller's console and starts Node in a separate console process group. Ctrl+C or Ctrl+Break directed to the wrapper starts the existing `stop` command inside the same job and allows up to 25 seconds for that command and the supervisor to exit. `--no-window` before `$Node` starts the children without a new visible window; use the separate mailbox command for planned stops in a noninteractive run. The executable does not install or register anything, alter account privileges, or modify the host configuration or private state.

The wrapper uses an unnamed, non-inheritable job with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and no breakaway flags. It creates the supervisor suspended with `PROC_THREAD_ATTRIBUTE_JOB_LIST`, atomically joining the job before any supervisor code can run, and only then resumes it. If the OS cannot attach the job (including an incompatible parent job), startup fails. Child cleanup uses this invocation's job and process handles. An abnormal supervisor exit or an expired graceful deadline can leave descendants; if the job is not already empty, the wrapper terminates it and waits up to four seconds for zero active processes. It returns `124` after verified forced cleanup or `125` for a wrapper error; otherwise it returns the supervisor's exit code. Abrupt wrapper termination closes the last job handle and lets Windows terminate the tree.

This is process containment, not stale-lock recovery. The wrapper leaves `host.lock` and the durable grants/profile unchanged, including after a crash. Before manually retiring a stale lock, prevent concurrent restarts and verify the prior run is stopped. A future service wrapper needs to preserve containment across SCM stop, failure, and restart and supply its own verified lock-retirement protocol. Test this in a disposable Windows VM under the intended noninteractive account, including nested job compatibility with Task Scheduler/SCM and live Chromium child creation, before wiring it into a service or an archive.

## Hardware-free check

The tests use private scratch state and dummy Node processes. They cover forced termination of the job owner, an abnormal supervisor exit leaving a descendant, and normal mailbox stop. They do not start Chrome, the bridge, or the receiver. Set `DSDWEB_RECEIVER_JOB_EXE` to the wrapper built above and run:

```powershell
node --test server/windows/receiver-job.test.mjs
```

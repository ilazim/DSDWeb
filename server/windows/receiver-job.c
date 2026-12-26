// SPDX-License-Identifier: GPL-3.0-or-later

#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <wchar.h>
#include <direct.h>

#define COMMAND_LIMIT 32767
#define GRACE_MS 25000
#define EXIT_SETTLE_MS 250
#define DRAIN_MS 4000
#define START_HINT_MS 5000
#define NO_LOCK_SETTLE_MS 1000
#define STOP_HINT_MS (NO_LOCK_SETTLE_MS + DRAIN_MS + 1000)
#define WRAPPER_ERROR 125
#define FORCED_EXIT 124

enum run_mode { FOREGROUND, HIDDEN, SCM };

struct receiver_config {
    const wchar_t *node;
    const wchar_t *launcher;
    const wchar_t *config;
    const wchar_t *state;
    enum run_mode mode;
};

static HANDLE stop_event;
static SERVICE_STATUS_HANDLE service_status_handle;
static DWORD service_result = WRAPPER_ERROR;
static wchar_t service_name[] = L"DSDWebReceiver";
static struct receiver_config service_config;

static void report(const wchar_t *operation, DWORD error)
{
    fwprintf(stderr, L"Receiver job: %ls failed (Win32 %lu).\n", operation, error);
}

static BOOL WINAPI console_control(DWORD event)
{
    if (event != CTRL_C_EVENT && event != CTRL_BREAK_EVENT) return FALSE;
    SetEvent(stop_event);
    return TRUE;
}

static DWORD WINAPI service_control(DWORD control, DWORD event_type, LPVOID event_data, LPVOID context)
{
    (void)event_type;
    (void)event_data;
    if (control == SERVICE_CONTROL_STOP || control == SERVICE_CONTROL_SHUTDOWN) {
        return SetEvent((HANDLE)context) ? ERROR_SUCCESS : GetLastError();
    }
    // SCM already retains the most recent status. No lifecycle work runs on this thread.
    if (control == SERVICE_CONTROL_INTERROGATE) return ERROR_SUCCESS;
    return ERROR_CALL_NOT_IMPLEMENTED;
}

static BOOL service_status(DWORD state, DWORD checkpoint, DWORD wait_hint, DWORD result)
{
    SERVICE_STATUS status = {0};
    status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    status.dwCurrentState = state;
    status.dwControlsAccepted = state == SERVICE_RUNNING ? SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN : 0;
    status.dwCheckPoint = checkpoint;
    status.dwWaitHint = wait_hint;
    if (state == SERVICE_STOPPED && result != 0) {
        status.dwWin32ExitCode = ERROR_SERVICE_SPECIFIC_ERROR;
        status.dwServiceSpecificExitCode = result;
    }
    if (SetServiceStatus(service_status_handle, &status)) return TRUE;
    report(L"report service status", GetLastError());
    return FALSE;
}

static BOOL absolute_path(const wchar_t *path)
{
    const wchar_t drive = path[0] | 0x20;
    return drive >= L'a' && drive <= L'z' && path[1] == L':' && path[2] == L'\\';
}

static BOOL launch(HANDLE job, const struct receiver_config *config, const wchar_t *verb,
                   const wchar_t *target, HANDLE *process)
{
    const wchar_t *arguments[] = {config->node, config->launcher, verb, target};
    wchar_t command[COMMAND_LIMIT];
    wchar_t *out = command;
    size_t remaining = COMMAND_LIMIT;
    for (size_t i = 0; i < ARRAYSIZE(arguments); ++i) {
        // Quoted Windows argv is unambiguous with no internal quote or terminal backslash.
        const wchar_t *arg = arguments[i];
        size_t length = wcslen(arg);
        if (!length || wcspbrk(arg, L"\"\r\n") || arg[length - 1] == L'\\' || length + 3 >= remaining) {
            SetLastError(ERROR_INVALID_PARAMETER);
            return FALSE;
        }
        *out++ = L'"';
        wmemcpy(out, arg, length);
        out += length;
        *out++ = L'"';
        *out++ = L' ';
        remaining -= length + 3;
    }
    out[-1] = L'\0';

    STARTUPINFOEXW startup = {0};
    startup.StartupInfo.cb = sizeof(startup);
    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    if (!size) return FALSE;
    startup.lpAttributeList = malloc(size);
    if (!startup.lpAttributeList) {
        SetLastError(ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    DWORD error = ERROR_SUCCESS;
    if (InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &size)) {
        PROCESS_INFORMATION child = {0};
        // Creation-time assignment closes the orphan window between CreateProcess and assignment.
        // The new process never receives a copy of the private job handle.
        const DWORD flags = config->mode == FOREGROUND ? CREATE_NEW_PROCESS_GROUP : CREATE_NO_WINDOW;
        if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                       &job, sizeof(job), NULL, NULL)
            || !CreateProcessW(config->node, command, NULL, NULL, FALSE,
                               EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | flags,
                               NULL, NULL, &startup.StartupInfo, &child)) {
            error = GetLastError();
        } else {
            *process = child.hProcess;
            if (ResumeThread(child.hThread) == (DWORD)-1) error = GetLastError();
        }
        if (child.hThread) CloseHandle(child.hThread);
        DeleteProcThreadAttributeList(startup.lpAttributeList);
    } else {
        error = GetLastError();
    }
    free(startup.lpAttributeList);
    SetLastError(error);
    return error == ERROR_SUCCESS;
}

static BOOL job_drained(HANDLE job, DWORD timeout)
{
    ULONGLONG deadline = GetTickCount64() + timeout;
    do {
        JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
        if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &accounting,
                                       sizeof(accounting), NULL)) return FALSE;
        if (accounting.ActiveProcesses == 0) return TRUE;
        if (GetTickCount64() >= deadline) break;
        Sleep(25);
    } while (TRUE);
    SetLastError(WAIT_TIMEOUT);
    return FALSE;
}

static DWORD mailbox_status(const wchar_t *state)
{
    // No write is made here. The Node stop command owns the protocol and opens the current lock.
    wchar_t path[COMMAND_LIMIT];
    if (swprintf(path, ARRAYSIZE(path), L"%ls\\host.lock", state) < 0) return ERROR_FILENAME_EXCED_RANGE;
    if (GetFileAttributesW(path) != INVALID_FILE_ATTRIBUTES) return ERROR_SUCCESS;
    return GetLastError();
}

static DWORD run_receiver(const struct receiver_config *config)
{
    const BOOL service = config->mode == SCM;
    wchar_t *state = _wfullpath(NULL, config->state, 0);
    if (!state) {
        report(L"resolve state directory", ERROR_INVALID_NAME);
        return WRAPPER_ERROR;
    }
    const size_t length = wcslen(state);
    if (length > 3 && state[length - 1] == L'\\') state[length - 1] = L'\0';
    const DWORD attributes = GetFileAttributesW(state);
    if (length <= 3 || attributes == INVALID_FILE_ATTRIBUTES || !(attributes & FILE_ATTRIBUTE_DIRECTORY)) {
        report(L"open state directory", ERROR_DIRECTORY);
        free(state);
        return WRAPPER_ERROR;
    }
    if (service) {
        // A stale or uninspectable mailbox is never treated as this service's lock.
        const DWORD mailbox = mailbox_status(state);
        if (mailbox != ERROR_FILE_NOT_FOUND) {
            report(L"require no host lock at service start; verify the previous run stopped",
                   mailbox == ERROR_SUCCESS ? ERROR_ALREADY_EXISTS : mailbox);
            free(state);
            return WRAPPER_ERROR;
        }
    }
    DWORD result = WRAPPER_ERROR;
    HANDLE job = CreateJobObjectW(NULL, NULL);
    HANDLE supervisor = NULL;
    HANDLE stop_client = NULL;
    DWORD stop_checkpoint = 0;
    if (!job) {
        report(L"create private job", GetLastError());
        goto finish;
    }
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) {
        report(L"configure non-breakaway job", GetLastError());
        goto finish;
    }
    if (WaitForSingleObject(stop_event, 0) == WAIT_OBJECT_0) {
        result = 0;
        goto finish;
    }
    if (!launch(job, config, L"serve", config->config, &supervisor)) {
        report(L"start contained supervisor", GetLastError());
        if (!supervisor) goto finish;
        goto terminate;
    }
    // SCM running means the contained supervisor was resumed, not that HTTPS is ready.
    if (service && !service_status(SERVICE_RUNNING, 0, 0, 0)) goto terminate;
    HANDLE wait_for[] = {supervisor, stop_event};
    DWORD wait = WaitForMultipleObjects(ARRAYSIZE(wait_for), wait_for, FALSE, INFINITE);
    if (service) service_status(SERVICE_STOP_PENDING, ++stop_checkpoint, STOP_HINT_MS, 0);
    if (wait == WAIT_OBJECT_0 + 1) {
        if (service) {
            DWORD mailbox = mailbox_status(state);
            if (mailbox == ERROR_FILE_NOT_FOUND) {
                // Node may still be reading configuration, or may already be finishing a clean stop.
                wait = WaitForSingleObject(supervisor, NO_LOCK_SETTLE_MS);
                if (wait == WAIT_OBJECT_0) goto stopped;
                if (wait != WAIT_TIMEOUT) goto terminate;
                mailbox = mailbox_status(state);
            }
            if (mailbox != ERROR_SUCCESS) goto terminate;
        }
        if (!launch(job, config, L"stop", state, &stop_client)) {
            report(L"start contained stop client", GetLastError());
            goto terminate;
        }
        if (service) service_status(SERVICE_STOP_PENDING, ++stop_checkpoint, GRACE_MS + DRAIN_MS + 1000, 0);
        HANDLE stopped[] = {supervisor, stop_client};
        wait = WaitForMultipleObjects(ARRAYSIZE(stopped), stopped, TRUE, GRACE_MS);
        if (wait != WAIT_OBJECT_0) {
            report(L"wait for graceful stop", wait == WAIT_TIMEOUT ? WAIT_TIMEOUT : GetLastError());
            goto terminate;
        }
        DWORD stop_status;
        if (!GetExitCodeProcess(stop_client, &stop_status)) {
            report(L"read graceful stop status", GetLastError());
            goto terminate;
        }
        if (stop_status != 0) {
            fwprintf(stderr, L"Receiver job: the mailbox stop reported failure (exit %lu).\n", stop_status);
            goto terminate;
        }
    } else if (wait != WAIT_OBJECT_0) {
        report(L"wait for supervisor", GetLastError());
        goto terminate;
    }
stopped:
    // A process handle can signal before the kernel updates the job's active count.
    if (job_drained(job, EXIT_SETTLE_MS) && GetExitCodeProcess(supervisor, &result)) goto finish;

terminate:
    // This handle refers to this invocation's job, never a PID or a named system-wide job.
    if (service) service_status(SERVICE_STOP_PENDING, ++stop_checkpoint, DRAIN_MS + 1000, 0);
    if (!TerminateJobObject(job, FORCED_EXIT)) {
        report(L"terminate private job", GetLastError());
    } else if (!job_drained(job, DRAIN_MS)) {
        report(L"verify empty job", GetLastError());
    } else {
        fwprintf(stderr, L"Receiver job: terminated the contained tree; zero active processes.\n");
        result = FORCED_EXIT;
    }

finish:
    if (stop_client) CloseHandle(stop_client);
    if (supervisor) CloseHandle(supervisor);
    if (job) CloseHandle(job);
    free(state);
    return result;
}

static VOID WINAPI service_main(DWORD argc, LPWSTR *argv)
{
    service_status_handle = RegisterServiceCtrlHandlerExW(service_name, service_control, stop_event);
    if (!service_status_handle) {
        report(L"register service control handler", GetLastError());
        return;
    }
    if (service_status(SERVICE_START_PENDING, 1, START_HINT_MS, 0)) {
        // StartService arguments are not configuration. Use only the installed binary arguments.
        if (argc == 1 && _wcsicmp(argv[0], service_name) == 0) {
            service_result = run_receiver(&service_config);
        } else {
            report(L"validate service name and start arguments", ERROR_INVALID_PARAMETER);
        }
    }
    service_status(SERVICE_STOPPED, 0, 0, service_result);
}

int wmain(int argc, wchar_t **argv)
{
    struct receiver_config config = {0};
    int first = 1;
    if (argc > first && wcscmp(argv[first], L"--service") == 0) {
        config.mode = SCM;
        ++first;
    } else if (argc > first && wcscmp(argv[first], L"--no-window") == 0) {
        config.mode = HIDDEN;
        ++first;
    }
    if (argc - first != 4 || !absolute_path(argv[first]) || !absolute_path(argv[first + 1])
        || !absolute_path(argv[first + 2]) || !absolute_path(argv[first + 3])) {
        fwprintf(stderr, L"Usage: receiver-job [--no-window | --service] <node.exe> <receiver-host.mjs> <host.json> <state-directory>\n"
                         L"Use absolute local paths. State must match the trusted host configuration.\n");
        return WRAPPER_ERROR;
    }
    config.node = argv[first];
    config.launcher = argv[first + 1];
    config.config = argv[first + 2];
    config.state = argv[first + 3];

    stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!stop_event) {
        report(L"create stop event", GetLastError());
        return WRAPPER_ERROR;
    }
    // Keep the event valid until process exit; a concurrent control handler may still use it.
    if (config.mode == SCM) {
        service_config = config;
        SERVICE_TABLE_ENTRYW table[] = {{service_name, service_main}, {NULL, NULL}};
        if (!StartServiceCtrlDispatcherW(table)) {
            report(L"connect to the Service Control Manager (service mode requires SCM)", GetLastError());
            return WRAPPER_ERROR;
        }
        return (int)service_result;
    }

    if ((GetConsoleCP() && !SetConsoleCtrlHandler(NULL, FALSE)) || !SetConsoleCtrlHandler(console_control, TRUE)) {
        report(L"prepare console stop", GetLastError());
        return WRAPPER_ERROR;
    }
    return (int)run_receiver(&config);
}

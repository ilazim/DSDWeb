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
#define WRAPPER_ERROR 125
#define FORCED_EXIT 124

static HANDLE stop_event;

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

static BOOL absolute_path(const wchar_t *path)
{
    const wchar_t drive = path[0] | 0x20;
    return drive >= L'a' && drive <= L'z' && path[1] == L':' && path[2] == L'\\';
}

static BOOL launch(HANDLE job, const wchar_t *node, const wchar_t *launcher, const wchar_t *verb,
                   const wchar_t *target, DWORD flags, HANDLE *process)
{
    const wchar_t *arguments[] = {node, launcher, verb, target};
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
        if (!UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST,
                                       &job, sizeof(job), NULL, NULL)
            || !CreateProcessW(node, command, NULL, NULL, FALSE,
                               EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | flags,
                               NULL, NULL, &startup.StartupInfo, &child)) {
            error = GetLastError();
        } else if (ResumeThread(child.hThread) == (DWORD)-1) {
            error = GetLastError();
            TerminateProcess(child.hProcess, WRAPPER_ERROR);
        } else {
            *process = child.hProcess;
        }
        if (child.hThread) CloseHandle(child.hThread);
        if (child.hProcess && error) CloseHandle(child.hProcess);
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

int wmain(int argc, wchar_t **argv)
{
    BOOL hidden = argc > 1 && wcscmp(argv[1], L"--no-window") == 0;
    if (hidden) {
        --argc;
        ++argv;
    }
    if (argc != 5 || !absolute_path(argv[1]) || !absolute_path(argv[2])
        || !absolute_path(argv[3]) || !absolute_path(argv[4])) {
        fwprintf(stderr, L"Usage: receiver-job [--no-window] <node.exe> <receiver-host.mjs> <host.json> <state-directory>\n"
                         L"Use absolute local paths. State must match the trusted host configuration.\n");
        return WRAPPER_ERROR;
    }
    wchar_t *state = _wfullpath(NULL, argv[4], 0);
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
    if (GetConsoleCP() && !SetConsoleCtrlHandler(NULL, FALSE)) {
        report(L"enable Ctrl+C handling", GetLastError());
        free(state);
        return WRAPPER_ERROR;
    }

    DWORD result = WRAPPER_ERROR;
    HANDLE job = CreateJobObjectW(NULL, NULL);
    HANDLE supervisor = NULL;
    HANDLE stop_client = NULL;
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
    stop_event = CreateEventW(NULL, TRUE, FALSE, NULL);
    if (!stop_event || !SetConsoleCtrlHandler(console_control, TRUE)) {
        report(L"prepare console stop", GetLastError());
        goto finish;
    }
    if (WaitForSingleObject(stop_event, 0) == WAIT_OBJECT_0) {
        result = 0;
        goto finish;
    }
    const DWORD child_flags = hidden ? CREATE_NO_WINDOW : CREATE_NEW_PROCESS_GROUP;
    if (!launch(job, argv[1], argv[2], L"serve", argv[3], child_flags, &supervisor)) {
        report(L"start contained supervisor", GetLastError());
        goto finish;
    }
    HANDLE wait_for[] = {supervisor, stop_event};
    DWORD wait = WaitForMultipleObjects(ARRAYSIZE(wait_for), wait_for, FALSE, INFINITE);
    if (wait == WAIT_OBJECT_0 + 1) {
        if (!launch(job, argv[1], argv[2], L"stop", state, child_flags, &stop_client)) {
            report(L"start contained stop client", GetLastError());
            goto terminate;
        }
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
    // A process handle can signal before the kernel updates the job's active count.
    if (job_drained(job, EXIT_SETTLE_MS) && GetExitCodeProcess(supervisor, &result)) goto finish;

terminate:
    // This handle refers to this invocation's job, never a PID or a named system-wide job.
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
    // Keep the event valid until process exit; a concurrent control handler may still use it.
    free(state);
    return (int)result;
}

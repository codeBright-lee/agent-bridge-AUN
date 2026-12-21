// 将下载子进程的 UTF-8 状态转给当前 MSI 窗口，不创建控制台或另一个进度窗口。
#define UNICODE
#define _UNICODE
#include <windows.h>
#include <msi.h>
#include <msiquery.h>
#include <string>

struct Handle {
    HANDLE value = nullptr;
    ~Handle() { if (value) CloseHandle(value); }
};

static int progress(MSIHANDLE session, int operation, int ticks) {
    MSIHANDLE record = MsiCreateRecord(4);
    MsiRecordSetInteger(record, 1, operation); MsiRecordSetInteger(record, 2, ticks);
    MsiRecordSetInteger(record, 3, 0); MsiRecordSetInteger(record, 4, 0);
    int result = MsiProcessMessage(session, INSTALLMESSAGE_PROGRESS, record);
    MsiCloseHandle(record); return result;
}

static int status(MSIHANDLE session, const std::string& line, int& previous) {
    const std::string prefix = "BRIDGE_DOWNLOAD_PROGRESS:";
    if (line.compare(0, prefix.size(), prefix) == 0) {
        auto value = line.substr(prefix.size()); int ticks = 0;
        if (value.empty() || value.size() > 4) return 0;
        for (char c : value) { if (c < '0' || c > '9') return 0; ticks = ticks * 10 + c - '0'; }
        if (ticks > 1000) return 0;
        if (previous < 0 || ticks < previous || ticks == 0) {
            if (progress(session, 0, 1000) == IDCANCEL || progress(session, 1, 0) == IDCANCEL) return IDCANCEL;
            previous = 0;
        }
        int result = progress(session, 2, ticks - previous); previous = ticks; return result;
    }
    int size = MultiByteToWideChar(CP_UTF8, 0, line.data(), (int)line.size(), nullptr, 0);
    std::wstring text(size, L'\0');
    MultiByteToWideChar(CP_UTF8, 0, line.data(), (int)line.size(), text.data(), size);
    MSIHANDLE record = MsiCreateRecord(1);
    MsiRecordSetStringW(record, 1, text.c_str());
    int result = MsiProcessMessage(session, INSTALLMESSAGE_ACTIONDATA, record);
    MsiCloseHandle(record);
    return result;
}

extern "C" __declspec(dllexport) UINT __stdcall RunWithProgress(MSIHANDLE session) {
    DWORD length = 0;
    wchar_t empty = 0;
    if (MsiGetPropertyW(session, L"CustomActionData", &empty, &length) != ERROR_MORE_DATA || length > 32766) return ERROR_INSTALL_FAILURE;
    std::wstring command(length + 1, L'\0');
    DWORD capacity = length + 1;
    if (MsiGetPropertyW(session, L"CustomActionData", command.data(), &capacity) != ERROR_SUCCESS) return ERROR_INSTALL_FAILURE;

    SECURITY_ATTRIBUTES security{sizeof(security), nullptr, TRUE};
    Handle reader, writer, input, job, process, thread;
    if (!CreatePipe(&reader.value, &writer.value, &security, 0) || !SetHandleInformation(reader.value, HANDLE_FLAG_INHERIT, 0)) return ERROR_INSTALL_FAILURE;
    input.value = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &security, OPEN_EXISTING, 0, nullptr);
    if (input.value == INVALID_HANDLE_VALUE) { input.value = nullptr; return ERROR_INSTALL_FAILURE; }
    job.value = CreateJobObjectW(nullptr, nullptr);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!job.value || !SetInformationJobObject(job.value, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) return ERROR_INSTALL_FAILURE;
    STARTUPINFOW startup{}; startup.cb = sizeof(startup);
    startup.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW; startup.wShowWindow = SW_HIDE;
    startup.hStdInput = input.value; startup.hStdOutput = writer.value; startup.hStdError = writer.value;
    PROCESS_INFORMATION child{};
    if (!CreateProcessW(nullptr, command.data(), nullptr, nullptr, TRUE, CREATE_NO_WINDOW | CREATE_SUSPENDED, nullptr, nullptr, &startup, &child)) return ERROR_INSTALL_FAILURE;
    process.value = child.hProcess; thread.value = child.hThread;
    if (!AssignProcessToJobObject(job.value, process.value) || ResumeThread(thread.value) == (DWORD)-1) {
        TerminateProcess(process.value, ERROR_INSTALL_FAILURE);
        WaitForSingleObject(process.value, INFINITE);
        return ERROR_INSTALL_FAILURE;
    }
    CloseHandle(writer.value); writer.value = nullptr;
    std::string line;
    int previous = -1;
    bool cancelled = false, failed = false;
    for (;;) {
        DWORD available = 0;
        if (!PeekNamedPipe(reader.value, nullptr, 0, nullptr, &available, nullptr)) {
            failed = GetLastError() != ERROR_BROKEN_PIPE;
            break;
        }
        if (!available) {
            if (WaitForSingleObject(process.value, 100) == WAIT_OBJECT_0) break;
            continue;
        }
        char bytes[4096]; DWORD received = 0;
        if (!ReadFile(reader.value, bytes, sizeof(bytes), &received, nullptr)) { failed = true; break; }
        for (DWORD i = 0; i < received; i++) {
            if (bytes[i] == '\n') {
                if (!line.empty() && status(session, line, previous) == IDCANCEL) { cancelled = true; break; }
                line.clear();
            } else if (bytes[i] != '\r' && line.size() < 65536) line += bytes[i];
        }
        if (cancelled) break;
    }
    if (!cancelled && !line.empty()) cancelled = status(session, line, previous) == IDCANCEL;
    if (cancelled || failed) TerminateJobObject(job.value, ERROR_INSTALL_FAILURE);
    WaitForSingleObject(process.value, INFINITE);
    DWORD code = 1; GetExitCodeProcess(process.value, &code);
    return cancelled ? ERROR_INSTALL_USEREXIT : failed || code ? ERROR_INSTALL_FAILURE : ERROR_SUCCESS;
}

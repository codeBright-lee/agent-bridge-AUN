// 仅提供 Node.js 没有直接暴露的 Windows 进程核验、系统打开和 UAC 入口。
// 构建时静态链接；客户端不需要 .NET、PowerShell、VBScript 或额外运行库。
#ifndef UNICODE
#define UNICODE
#endif
#ifndef _UNICODE
#define _UNICODE
#endif
#include <windows.h>
#include <tlhelp32.h>
#include <shellapi.h>
#include <winternl.h>
#include <sddl.h>
#include <iostream>
#include <string>
#include <vector>

std::string utf8(const std::wstring& s) {
    int n = WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), nullptr, 0, nullptr, nullptr);
    std::string result(n, '\0');
    WideCharToMultiByte(CP_UTF8, 0, s.data(), (int)s.size(), result.data(), n, nullptr, nullptr);
    return result;
}
std::string json(const std::wstring& s) {
    std::string result = "\"";
    for (unsigned char c : utf8(s)) {
        if (c == '"' || c == '\\') { result += '\\'; result += c; }
        else if (c < 32) { char escaped[7]; sprintf(escaped, "\\u%04x", c); result += escaped; }
        else result += c;
    }
    return result + "\"";
}
struct Process { std::wstring exe, command; unsigned long long created = 0; };
std::vector<BYTE> user(HANDLE process) {
    HANDLE token = nullptr; DWORD size = 0;
    if (!OpenProcessToken(process, TOKEN_QUERY, &token)) return {};
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    std::vector<BYTE> result(size);
    if (!GetTokenInformation(token, TokenUser, result.data(), size, &size)) result.clear();
    CloseHandle(token); return result;
}
bool describe(HANDLE handle, Process& result) {
    auto current = user(GetCurrentProcess()), target = user(handle);
    if (current.empty() || target.empty() || !EqualSid(reinterpret_cast<TOKEN_USER*>(current.data())->User.Sid, reinterpret_cast<TOKEN_USER*>(target.data())->User.Sid)) return false;
    wchar_t path[32768]; DWORD size = 32768;
    if (!QueryFullProcessImageNameW(handle, 0, path, &size)) return false;
    result.exe.assign(path, size);
    FILETIME created, exited, kernel, user;
    if (!GetProcessTimes(handle, &created, &exited, &kernel, &user)) return false;
    result.created = (static_cast<unsigned long long>(created.dwHighDateTime) << 32) | created.dwLowDateTime;
    using Query = LONG (NTAPI*)(HANDLE, ULONG, PVOID, ULONG, PULONG);
    auto query = reinterpret_cast<Query>(GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess"));
    if (!query) return false;
    ULONG needed = 0;
    query(handle, 60, nullptr, 0, &needed);
    if (!needed || needed > 1048576) return false;
    std::vector<BYTE> data(needed);
    if (query(handle, 60, data.data(), needed, &needed) < 0) return false;
    auto command = reinterpret_cast<UNICODE_STRING*>(data.data());
    result.command.assign(command->Buffer, command->Length / sizeof(wchar_t));
    return true;
}
std::wstring quote(const std::wstring& value) {
    std::wstring result = L"\""; unsigned slashes = 0;
    for (wchar_t c : value) {
        if (c == L'\\') { slashes++; continue; }
        result.append(slashes * (c == L'"' ? 2 : 1), L'\\'); slashes = 0;
        if (c == L'"') result += L'\\';
        result += c;
    }
    result.append(slashes * 2, L'\\'); return result + L"\"";
}
int wmain(int argc, wchar_t** argv) {
    if (argc < 2) return 87;
    std::wstring action = argv[1];
    if (action == L"run-hidden" && argc >= 3) {
        std::wstring command;
        for (int i = 2; i < argc; i++) { if (i > 2) command += L" "; command += quote(argv[i]); }
        STARTUPINFOW startup{}; startup.cb = sizeof(startup); startup.dwFlags = STARTF_USESHOWWINDOW; startup.wShowWindow = SW_HIDE;
        PROCESS_INFORMATION process{};
        if (!CreateProcessW(argv[2], command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) return (int)GetLastError();
        WaitForSingleObject(process.hProcess, INFINITE); DWORD code = 1; GetExitCodeProcess(process.hProcess, &code);
        CloseHandle(process.hProcess); CloseHandle(process.hThread); return (int)code;
    }
    if (action == L"path-add" && argc == 3) {
        HKEY key = nullptr;
        if (RegCreateKeyExW(HKEY_CURRENT_USER, L"Environment", 0, nullptr, 0, KEY_READ | KEY_WRITE, nullptr, &key, nullptr) != ERROR_SUCCESS) return 5;
        wchar_t buffer[32768]; DWORD bytes = sizeof(buffer), type = REG_EXPAND_SZ;
        std::wstring value;
        if (RegQueryValueExW(key, L"Path", nullptr, &type, reinterpret_cast<BYTE*>(buffer), &bytes) == ERROR_SUCCESS) value.assign(buffer, bytes / 2 - (bytes >= 2 && buffer[bytes / 2 - 1] == 0 ? 1 : 0));
        std::wstring wanted = argv[2], combined = L";" + value + L";", target = L";" + wanted + L";";
        for (auto& c : combined) c = towlower(c); for (auto& c : target) c = towlower(c);
        if (combined.find(target) == std::wstring::npos) { if (!value.empty() && value.back() != L';') value += L';'; value += wanted; }
        LONG code = RegSetValueExW(key, L"Path", 0, type == REG_SZ ? REG_SZ : REG_EXPAND_SZ, reinterpret_cast<const BYTE*>(value.c_str()), (DWORD)((value.size() + 1) * 2));
        RegCloseKey(key); DWORD_PTR result = 0; SendMessageTimeoutW(HWND_BROADCAST, WM_SETTINGCHANGE, 0, reinterpret_cast<LPARAM>(L"Environment"), SMTO_ABORTIFHUNG, 1000, &result); return (int)code;
    }
    if (action == L"sid") {
        auto current = user(GetCurrentProcess()); LPWSTR sid = nullptr;
        if (current.empty() || !ConvertSidToStringSidW(reinterpret_cast<TOKEN_USER*>(current.data())->User.Sid, &sid)) return 5;
        std::cout << utf8(sid); LocalFree(sid); return 0;
    }
    if (action == L"applications") {
        bool first = true; std::cout << "[";
        for (auto hive : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) for (auto flag : {KEY_WOW64_64KEY, KEY_WOW64_32KEY}) {
            HKEY root = nullptr;
            if (RegOpenKeyExW(hive, L"Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", 0, KEY_READ | flag, &root) != ERROR_SUCCESS) continue;
            wchar_t name[256]; DWORD size;
            for (DWORD index = 0; ; index++) {
                size = 256; if (RegEnumKeyExW(root, index, name, &size, nullptr, nullptr, nullptr, nullptr) != ERROR_SUCCESS) break;
                HKEY key = nullptr; if (RegOpenKeyExW(root, name, 0, KEY_READ | flag, &key) != ERROR_SUCCESS) continue;
                if (!first) std::cout << ","; first = false; std::cout << "{";
                bool initial = true;
                for (auto field : {L"DisplayName", L"InstallLocation", L"DisplayIcon"}) {
                    wchar_t value[32768]; DWORD bytes = sizeof(value), type = 0;
                    if (RegQueryValueExW(key, field, nullptr, &type, reinterpret_cast<BYTE*>(value), &bytes) != ERROR_SUCCESS || (type != REG_SZ && type != REG_EXPAND_SZ)) continue;
                    if (!initial) std::cout << ","; initial = false; std::cout << json(field) << ":" << json(std::wstring(value, bytes / 2 - (bytes >= 2 && value[bytes / 2 - 1] == 0 ? 1 : 0)));
                }
                std::cout << "}"; RegCloseKey(key);
            }
            RegCloseKey(root);
        }
        std::cout << "]"; return 0;
    }
    if (action == L"processes") {
        HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
        if (snapshot == INVALID_HANDLE_VALUE) return (int)GetLastError();
        PROCESSENTRY32W item{}; item.dwSize = sizeof(item); bool first = true;
        std::cout << "[";
        if (Process32FirstW(snapshot, &item)) do {
            if (_wcsicmp(item.szExeFile, L"node.exe") != 0) continue;
            HANDLE handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, item.th32ProcessID);
            if (!handle) continue;
            Process process;
            if (describe(handle, process)) {
                if (!first) std::cout << ","; first = false;
                std::cout << "{\"pid\":" << item.th32ProcessID << ",\"created\":\"" << process.created << "\",\"exe\":" << json(process.exe) << ",\"command\":" << json(process.command) << "}";
            }
            CloseHandle(handle);
        } while (Process32NextW(snapshot, &item));
        CloseHandle(snapshot); std::cout << "]"; return 0;
    }
    if (action == L"stop" && argc == 6) {
        HANDLE handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE | SYNCHRONIZE, FALSE, wcstoul(argv[2], nullptr, 10));
        if (!handle) { DWORD code = GetLastError(); return code == ERROR_INVALID_PARAMETER ? 0 : (int)code; }
        Process process;
        if (WaitForSingleObject(handle, 0) == WAIT_OBJECT_0) { CloseHandle(handle); return 0; }
        bool matches = describe(handle, process) && std::to_wstring(process.created) == argv[3] && process.exe == argv[4] && process.command == argv[5];
        if (!matches) { CloseHandle(handle); return ERROR_INVALID_DATA; }
        bool stopped = TerminateProcess(handle, 0) && WaitForSingleObject(handle, 15000) == WAIT_OBJECT_0;
        DWORD code = stopped ? 0 : GetLastError(); CloseHandle(handle); return code ? (int)code : stopped ? 0 : WAIT_TIMEOUT;
    }
    if (action == L"open" && argc == 3) {
        auto result = reinterpret_cast<INT_PTR>(ShellExecuteW(nullptr, L"open", argv[2], nullptr, nullptr, SW_SHOWNORMAL));
        return result > 32 ? 0 : (int)result;
    }
    if (action == L"error" && argc == 3) { MessageBoxW(nullptr, argv[2], L"Bridge 操作未完成", MB_OK | MB_ICONERROR); return 0; }
    if (action == L"task-run-batch" && argc >= 3) {
        wchar_t system[32768]; if (!GetSystemDirectoryW(system, 32768)) return (int)GetLastError();
        std::wstring exe = std::wstring(system) + L"\\schtasks.exe";
        for (int begin = 2; begin < argc; ) {
            std::wstring command = quote(exe); int end = begin;
            while (end < argc && std::wstring(argv[end]) != L"--next") { command += L" " + quote(argv[end]); end++; }
            if (end == begin || end == argc - 1 && std::wstring(argv[end]) == L"--next") return 87;
            STARTUPINFOW startup{}; startup.cb = sizeof(startup); startup.dwFlags = STARTF_USESHOWWINDOW; startup.wShowWindow = SW_HIDE;
            PROCESS_INFORMATION process{};
            if (!CreateProcessW(exe.c_str(), command.data(), nullptr, nullptr, FALSE, CREATE_NO_WINDOW, nullptr, nullptr, &startup, &process)) return (int)GetLastError();
            WaitForSingleObject(process.hProcess, INFINITE); DWORD code = 1; GetExitCodeProcess(process.hProcess, &code); CloseHandle(process.hProcess); CloseHandle(process.hThread);
            if (code) return (int)code;
            begin = end + 1;
        }
        return 0;
    }
    if ((action == L"task-admin" || action == L"task-admin-batch") && argc >= 3) {
        wchar_t system[32768]; if (!GetSystemDirectoryW(system, 32768)) return (int)GetLastError();
        std::wstring exe = std::wstring(system) + L"\\schtasks.exe", args;
        if (action == L"task-admin-batch") {
            wchar_t self[32768]; if (!GetModuleFileNameW(nullptr, self, 32768)) return (int)GetLastError();
            exe = self; args = L"task-run-batch ";
        }
        for (int i = 2; i < argc; i++) { if (i > 2) args += L" "; args += quote(argv[i]); }
        SHELLEXECUTEINFOW info{}; info.cbSize = sizeof(info); info.fMask = SEE_MASK_NOCLOSEPROCESS;
        info.lpVerb = L"runas"; info.lpFile = exe.c_str(); info.lpParameters = args.c_str(); info.nShow = SW_HIDE;
        if (!ShellExecuteExW(&info)) return (int)GetLastError();
        WaitForSingleObject(info.hProcess, INFINITE); DWORD code = 1; GetExitCodeProcess(info.hProcess, &code); CloseHandle(info.hProcess); return (int)code;
    }
    return 87;
}

int WINAPI wWinMain(HINSTANCE, HINSTANCE, LPWSTR, int) {
    int argc = 0;
    auto argv = CommandLineToArgvW(GetCommandLineW(), &argc);
    if (!argv) return (int)GetLastError();
    int code = wmain(argc, argv); LocalFree(argv); return code;
}

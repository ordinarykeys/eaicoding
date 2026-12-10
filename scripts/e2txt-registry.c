// Bind e2txt's FlySky Install/Path lookup to this process's bundled lib.
// All other registry operations pass through without changing user settings.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

#define INSTALL_KEY ((HKEY)(uintptr_t)0xea1c0003)
static int is_install(HKEY key, LPCSTR subkey) {
    return GetEnvironmentVariableA("EAICODING_E_ROOT", NULL, 0) > 1 && subkey &&
        (key == HKEY_CURRENT_USER || key == HKEY_LOCAL_MACHINE) &&
        (!_stricmp(subkey, "Software\\FlySky\\E\\Install") ||
         !_stricmp(subkey, "SOFTWARE\\WOW6432Node\\FlySky\\E\\Install"));
}
LSTATUS WINAPI bound_open(HKEY key, LPCSTR subkey, DWORD options, REGSAM access, PHKEY result) {
    if (is_install(key, subkey)) {
        if (!result) return ERROR_INVALID_PARAMETER; *result = INSTALL_KEY; return ERROR_SUCCESS;
    }
    return RegOpenKeyExA(key, subkey, options, access, result);
}
LSTATUS WINAPI bound_create(HKEY key, LPCSTR subkey, DWORD reserved, LPSTR cls, DWORD options, REGSAM access, const LPSECURITY_ATTRIBUTES security, PHKEY result, LPDWORD disposition) {
    if (is_install(key, subkey)) {
        if (!result) return ERROR_INVALID_PARAMETER; *result = INSTALL_KEY;
        if (disposition) *disposition = REG_OPENED_EXISTING_KEY; return ERROR_SUCCESS;
    }
    return RegCreateKeyExA(key, subkey, reserved, cls, options, access, security, result, disposition);
}
LSTATUS WINAPI bound_query_ex(HKEY key, LPCSTR name, LPDWORD reserved, LPDWORD type, LPBYTE data, LPDWORD bytes) {
    if (key != INSTALL_KEY) return RegQueryValueExA(key, name, reserved, type, data, bytes);
    if (!name || _stricmp(name, "Path")) return ERROR_FILE_NOT_FOUND;
    if (!bytes) return ERROR_INVALID_PARAMETER;
    char root[32768], directory[32768];
    DWORD n = GetEnvironmentVariableA("EAICODING_E_ROOT", root, sizeof(root));
    if (!n || n >= sizeof(root)) return ERROR_BAD_PATHNAME;
    if (_snprintf_s(directory, sizeof(directory), _TRUNCATE, "%s\\lib\\", root) < 0) return ERROR_BAD_PATHNAME;
    DWORD needed = (DWORD)strlen(directory) + 1, capacity = *bytes; *bytes = needed;
    if (type) *type = REG_SZ;
    if (!data) return ERROR_SUCCESS;
    if (capacity < needed) return ERROR_MORE_DATA;
    memcpy(data, directory, needed); return ERROR_SUCCESS;
}
LSTATUS WINAPI bound_close(HKEY key) { return key == INSTALL_KEY ? ERROR_SUCCESS : RegCloseKey(key); }
LSTATUS WINAPI bound_set(HKEY key, LPCSTR name, DWORD reserved, DWORD type, const BYTE *data, DWORD bytes) {
    return key == INSTALL_KEY ? ERROR_ACCESS_DENIED : RegSetValueExA(key, name, reserved, type, data, bytes);
}
LSTATUS WINAPI bound_query(HKEY key, LPCSTR subkey, LPSTR data, PLONG bytes) {
    return key == INSTALL_KEY ? ERROR_FILE_NOT_FOUND : RegQueryValueA(key, subkey, data, bytes);
}
#pragma comment(linker, "/EXPORT:RegOpenKeyExA=_bound_open@20")
#pragma comment(linker, "/EXPORT:RegCreateKeyExA=_bound_create@36")
#pragma comment(linker, "/EXPORT:RegQueryValueA=_bound_query@16")
#pragma comment(linker, "/EXPORT:RegQueryValueExA=_bound_query_ex@24")
#pragma comment(linker, "/EXPORT:RegSetValueExA=_bound_set@24")
#pragma comment(linker, "/EXPORT:RegCloseKey=_bound_close@4")
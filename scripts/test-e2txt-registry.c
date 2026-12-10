#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdio.h>
#include <string.h>
typedef LSTATUS (WINAPI *OpenFn)(HKEY,LPCSTR,DWORD,REGSAM,PHKEY);
typedef LSTATUS (WINAPI *QueryFn)(HKEY,LPCSTR,LPDWORD,LPDWORD,LPBYTE,LPDWORD);
typedef LSTATUS (WINAPI *CloseFn)(HKEY);
#define CHECK(test) do { if (!(test)) { fprintf(stderr, "registry binding check failed at line %d\n", __LINE__); return 1; } } while (0)
int wmain(int argc, wchar_t **argv) {
    CHECK(argc == 2);
    HMODULE module = LoadLibraryW(argv[1]); CHECK(module);
    OpenFn open = (OpenFn)GetProcAddress(module, "RegOpenKeyExA");
    QueryFn query = (QueryFn)GetProcAddress(module, "RegQueryValueExA");
    CloseFn close = (CloseFn)GetProcAddress(module, "RegCloseKey");
    CHECK(open && query && close);
    const char *subkey = "Software\\FlySky\\E\\Install";
    HKEY before_key = NULL; char before[32768] = {0}; DWORD before_size = sizeof(before);
    LSTATUS before_status = RegOpenKeyExA(HKEY_CURRENT_USER, subkey, 0, KEY_READ, &before_key);
    LSTATUS before_query = before_status;
    if (before_status == ERROR_SUCCESS) { before_query = RegQueryValueExA(before_key, "Path", NULL, NULL, (LPBYTE)before, &before_size); RegCloseKey(before_key); }
    CHECK(SetEnvironmentVariableW(L"EAICODING_E_ROOT", L"Z:\\test space\\\u8def\u5f84\\runtime"));
    HKEY key; CHECK(open(HKEY_CURRENT_USER, subkey, 0, KEY_READ, &key) == ERROR_SUCCESS);
    DWORD needed = 0, type = 0; CHECK(query(key, "Path", NULL, &type, NULL, &needed) == ERROR_SUCCESS);
    CHECK(type == REG_SZ && needed > 6);
    char actual[32768], expected[32768], root[32768];
    DWORD short_size = 1; CHECK(query(key, "Path", NULL, NULL, (LPBYTE)actual, &short_size) == ERROR_MORE_DATA); CHECK(short_size == needed);
    DWORD size = sizeof(actual); CHECK(query(key, "Path", NULL, &type, (LPBYTE)actual, &size) == ERROR_SUCCESS);
    CHECK(GetEnvironmentVariableA("EAICODING_E_ROOT", root, sizeof(root)) > 1);
    _snprintf_s(expected, sizeof(expected), _TRUNCATE, "%s\\lib\\", root);
    CHECK(!strcmp(actual, expected) && size == strlen(expected) + 1 && actual[size - 1] == 0);
    CHECK(close(key) == ERROR_SUCCESS);
    CHECK(open(HKEY_CURRENT_USER, "Software", 0, KEY_READ, &key) == ERROR_SUCCESS); CHECK(close(key) == ERROR_SUCCESS);
    CHECK(SetEnvironmentVariableA("EAICODING_E_ROOT", NULL));
    HKEY after_key = NULL; char after[32768] = {0}; DWORD after_size = sizeof(after);
    LSTATUS after_status = open(HKEY_CURRENT_USER, subkey, 0, KEY_READ, &after_key); CHECK(after_status == before_status);
    if (after_status == ERROR_SUCCESS) { CHECK(query(after_key, "Path", NULL, NULL, (LPBYTE)after, &after_size) == before_query); CHECK(after_size == before_size && !memcmp(before, after, after_size)); close(after_key); }
    puts("PASS process-local lib binding, Unicode/space path, size queries, forwarding and unchanged registry");
    FreeLibrary(module); return 0;
}

// Bonjour (DNS-SD) advertising of Merge's RTP-MIDI session on Windows 10+, through the system's
// own DNS-SD API (no Apple Bonjour install needed). Its own translation unit: it needs the
// Windows 10 headers, which JUCE's lower _WIN32_WINNT would hide.
#ifdef _WIN32
 #undef _WIN32_WINNT
 #define _WIN32_WINNT 0x0A00
 #include <winsock2.h>
 #include <windows.h>
 #include <windns.h>
 #include <string>
 #pragma comment(lib, "dnsapi.lib")

namespace merge
{
namespace
{
struct Advert
{
    PDNS_SERVICE_INSTANCE instance = nullptr;
    DNS_SERVICE_REGISTER_REQUEST request {};
    DNS_SERVICE_CANCEL cancel {};
};

void WINAPI onRegistered (DWORD, PVOID, PDNS_SERVICE_INSTANCE inst)
{
    if (inst != nullptr) DnsServiceFreeInstance (inst);
}

std::wstring widen (const char* s)
{
    const int n = MultiByteToWideChar (CP_UTF8, 0, s, -1, nullptr, 0);
    std::wstring w ((size_t) (n > 0 ? n - 1 : 0), L'\0');
    if (n > 1) MultiByteToWideChar (CP_UTF8, 0, s, -1, w.data(), n);
    return w;
}
} // namespace

void* bonjourAdvertise (const char* instanceName, int port)
{
    wchar_t host[256] = {};
    DWORD hostLen = 256;
    if (! GetComputerNameExW (ComputerNameDnsHostname, host, &hostLen)) return nullptr;
    const std::wstring service = widen (instanceName) + L"._apple-midi._udp.local";
    const std::wstring hostName = std::wstring (host) + L".local";
    auto* a = new Advert();
    a->instance = DnsServiceConstructInstance (service.c_str(), hostName.c_str(), nullptr, nullptr, (WORD) port, 0, 0, 0, nullptr, nullptr);
    if (a->instance == nullptr) { delete a; return nullptr; }
    a->request.Version = DNS_QUERY_REQUEST_VERSION1;
    a->request.InterfaceIndex = 0;
    a->request.pServiceInstance = a->instance;
    a->request.pRegisterCompletionCallback = onRegistered;
    a->request.pQueryContext = nullptr;
    a->request.unicastEnabled = FALSE;
    if (DnsServiceRegister (&a->request, &a->cancel) != DNS_REQUEST_PENDING)
    {
        DnsServiceFreeInstance (a->instance);
        delete a;
        return nullptr;
    }
    return a;
}

void bonjourStop (void* handle)
{
    auto* a = static_cast<Advert*> (handle);
    if (a == nullptr) return;
    DnsServiceDeRegister (&a->request, nullptr);
    DnsServiceFreeInstance (a->instance);
    delete a;
}
} // namespace merge
#endif

#include "CrashGuard.h"
#include <atomic>
#include <csignal>
#include <cstring>
#if JUCE_WINDOWS
 #include <windows.h>
 #include <io.h>
 #include <fcntl.h>
#else
 #include <fcntl.h>
 #include <unistd.h>
#endif

namespace merge::crash
{

namespace
{
thread_local const Tag* tCurrent = nullptr;
thread_local int tRole = 0; // 1 = audio thread, 2 = message thread, 3 = mixer worker
thread_local int tWorker = 0;
std::atomic<const Tag*> gAudioTag { nullptr }, gMainTag { nullptr };
std::atomic<const Tag*> gWorkerTags[kMaxWorkers] {};
char gPath[2048] {};

void writeCulpritTag (const Tag* t) noexcept
{
    if (t == nullptr || gPath[0] == 0) return;
#if JUCE_WINDOWS
    int fd = _open (gPath, _O_WRONLY | _O_CREAT | _O_TRUNC | _O_BINARY, _S_IREAD | _S_IWRITE);
    if (fd < 0) return;
    _write (fd, t->text, (unsigned) std::strlen (t->text));
    _close (fd);
#else
    int fd = ::open (gPath, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return;
    ssize_t r = ::write (fd, t->text, std::strlen (t->text));
    (void) r;
    ::close (fd);
#endif
}

void writeCulprit() noexcept { writeCulpritTag (tCurrent); }

#if JUCE_WINDOWS
LONG WINAPI onException (EXCEPTION_POINTERS*)
{
    writeCulprit();
    return EXCEPTION_CONTINUE_SEARCH;
}
#else
void onSignal (int sig)
{
    writeCulprit();
    // SA_RESETHAND restored the default action: crash for real (the system crash report still names it)
    ::raise (sig);
}
#endif
} // namespace

void Tag::set (const char* kind, const juce::String& slotId, const juce::String& name)
{
    const auto s = juce::String (kind) + "\t" + slotId.removeCharacters ("\t\n") + "\t" + name.removeCharacters ("\t\n") + "\n";
    s.copyToUTF8 (text, sizeof (text));
    // copyToUTF8 may cut the newline off a very long name: the reader doesn't need it
}

void enter (const Tag* t) noexcept
{
    tCurrent = t;
    if (tRole == 1) gAudioTag.store (t, std::memory_order_relaxed);
    else if (tRole == 2) gMainTag.store (t, std::memory_order_relaxed);
    else if (tRole == 3) gWorkerTags[tWorker].store (t, std::memory_order_relaxed);
}
void markWorkerThread (int index) noexcept
{
    if (index < 0 || index >= kMaxWorkers) return;
    tRole = 3;
    tWorker = index;
    gWorkerTags[index].store (tCurrent, std::memory_order_relaxed);
}
const Tag* workerTag (int index) noexcept
{
    return index >= 0 && index < kMaxWorkers ? gWorkerTags[index].load (std::memory_order_relaxed) : nullptr;
}
void markAudioThread() noexcept { tRole = 1; gAudioTag.store (tCurrent, std::memory_order_relaxed); }
void markMainThread() noexcept { tRole = 2; gMainTag.store (tCurrent, std::memory_order_relaxed); }
const Tag* audioThreadTag() noexcept { return gAudioTag.load (std::memory_order_relaxed); }
const Tag* mainThreadTag() noexcept { return gMainTag.load (std::memory_order_relaxed); }

void blame (const Tag* t) noexcept { writeCulpritTag (t); }
void clearBlame()
{
    if (gPath[0] != 0) juce::File (juce::String::fromUTF8 (gPath)).deleteFile();
}

juce::String nameOf (const Tag* t)
{
    if (t == nullptr) return {};
    const auto parts = juce::StringArray::fromTokens (juce::String::fromUTF8 (t->text).trim(), "\t", "");
    return parts.size() >= 3 ? parts[2] : juce::String();
}

juce::String slotOf (const Tag* t)
{
    if (t == nullptr) return {};
    const auto parts = juce::StringArray::fromTokens (juce::String::fromUTF8 (t->text).trim(), "\t", "");
    return parts.size() >= 2 ? parts[1] : juce::String();
}

juce::String describe (const Tag* t)
{
    if (t == nullptr) return "no plugin";
    const auto parts = juce::StringArray::fromTokens (juce::String::fromUTF8 (t->text).trim(), "\t", "");
    if (parts.size() < 3) return "a plugin";
    return parts[0] + " " + parts[2] + " (" + parts[1] + ")";
}
const Tag* current() noexcept { return tCurrent; }

void install (const juce::File& file)
{
    file.getFullPathName().copyToUTF8 (gPath, sizeof (gPath));
#if JUCE_WINDOWS
    SetUnhandledExceptionFilter (onException);
#else
    struct sigaction sa {};
    sa.sa_handler = onSignal;
    sigemptyset (&sa.sa_mask);
    sa.sa_flags = SA_RESETHAND;
    for (int sig : { SIGSEGV, SIGBUS, SIGILL, SIGFPE, SIGABRT })
        sigaction (sig, &sa, nullptr);
#endif
}

std::optional<Report> takeReport (const juce::File& file)
{
    if (! file.existsAsFile()) return std::nullopt;
    const auto parts = juce::StringArray::fromTokens (file.loadFileAsString().trim(), "\t", "");
    file.deleteFile();
    if (parts.size() < 3 || parts[1].isEmpty()) return std::nullopt;
    return Report { parts[0], parts[1], parts[2] };
}

} // namespace merge::crash

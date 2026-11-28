#include "NetworkMidi.h"
#include "RtpMidi.h"

namespace merge
{

#if JUCE_WINDOWS
// BonjourWin.cpp (its own translation unit: it needs the Windows 10 DNS-SD headers)
void* bonjourAdvertise (const char* instanceName, int port);
void bonjourStop (void* handle);
#endif
#if JUCE_MAC
// NetworkMidiMac.mm: the system's CoreMIDI network session
bool macSessionSetEnabled (bool on, const juce::String& name);
juce::var macSessionDescribe();
void macSessionConnect (const juce::String& host, int port);
void macSessionDisconnect (const juce::String& address);
#endif

namespace
{
juce::var peerVar (const juce::String& name, const juce::String& address, int port, bool connected)
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("name", name);
    o->setProperty ("address", address);
    o->setProperty ("port", port);
    o->setProperty ("connected", connected);
    return juce::var (o);
}
} // namespace

struct NetworkMidi::Impl
{
    std::unique_ptr<RtpMidiSession> session;
    void* bonjour = nullptr;
};

NetworkMidi::NetworkMidi() : impl (std::make_unique<Impl>()) {} // nothing runs until switched on

NetworkMidi::~NetworkMidi()
{
    stopTimer();
    setEnabled (false, {});
}

bool NetworkMidi::ownSession() const
{
#if JUCE_MAC
    return false;
#else
    return impl->session != nullptr;
#endif
}

void NetworkMidi::setEnabled (bool on, const juce::String& nameIn)
{
    const auto name = nameIn.isNotEmpty() ? nameIn : juce::String ("Merge");
    if (! on && ! touched) return; // never switched on: nothing to switch off (and no CoreMIDI wake-up)
    touched = true;
    if (on && ! isTimerRunning()) startTimer (1500); // peers come and go
#if JUCE_MAC
    enabled = macSessionSetEnabled (on, name) && on;
#else
    if (impl->session && (! on || impl->session->getName() != name))
    {
       #if JUCE_WINDOWS
        if (impl->bonjour) bonjourStop (impl->bonjour);
       #endif
        impl->bonjour = nullptr;
        impl->session.reset();
    }
    if (on && ! impl->session)
    {
        auto s = std::make_unique<RtpMidiSession> (name);
        s->onMidi = [this] (const std::vector<uint8_t>& m) { if (onMidi) onMidi (m); };
        if (s->start (5004))
        {
           #if JUCE_WINDOWS
            impl->bonjour = bonjourAdvertise (name.toRawUTF8(), s->getPort());
           #endif
            impl->session = std::move (s);
        }
    }
    enabled = impl->session != nullptr;
#endif
    timerCallback();
}

void NetworkMidi::connect (const juce::String& host, int port)
{
#if JUCE_MAC
    macSessionConnect (host, port > 0 ? port : 5004);
#else
    if (impl->session) impl->session->invite (host, port > 0 ? port : 5004);
#endif
}

void NetworkMidi::disconnect (const juce::String& address)
{
#if JUCE_MAC
    macSessionDisconnect (address);
#else
    if (impl->session) impl->session->disconnect (address);
#endif
}

juce::var NetworkMidi::describe() const
{
#if JUCE_MAC
    if (! touched)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("type", "netmidi");
        o->setProperty ("available", true);
        o->setProperty ("system", true);
        o->setProperty ("bonjour", true);
        o->setProperty ("enabled", false);
        o->setProperty ("peers", juce::Array<juce::var>());
        return juce::var (o);
    }
    auto v = macSessionDescribe();
    if (auto* o = v.getDynamicObject()) o->setProperty ("type", "netmidi");
    return v;
#else
    auto* o = new juce::DynamicObject();
    o->setProperty ("type", "netmidi");
    o->setProperty ("available", true);
    o->setProperty ("system", false);
    o->setProperty ("enabled", impl->session != nullptr);
   #if JUCE_WINDOWS
    o->setProperty ("bonjour", impl->bonjour != nullptr);
   #else
    o->setProperty ("bonjour", false);
   #endif
    juce::Array<juce::var> peers;
    if (impl->session)
    {
        o->setProperty ("name", impl->session->getName());
        o->setProperty ("port", impl->session->getPort());
        o->setProperty ("portName", ownPortName);
        for (const auto& p : impl->session->peers()) peers.add (peerVar (p.name, p.address, p.port, p.connected));
    }
    o->setProperty ("peers", peers);
    return juce::var (o);
#endif
}

void NetworkMidi::sendMidi (const std::vector<std::vector<uint8_t>>& messages)
{
    if (impl->session) impl->session->send (messages);
}

void NetworkMidi::timerCallback()
{
    // peers come and go: tell the console when anything changed
    const auto d = describe();
    const auto s = juce::JSON::toString (d, true);
    if (s == lastStatus) return;
    lastStatus = s;
    if (send) send (d);
}

} // namespace merge

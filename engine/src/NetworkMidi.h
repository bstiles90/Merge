// Network MIDI (RTP-MIDI with Bonjour discovery) for control surfaces on the network.
//
//  macOS: switches on the system's own network session (the one in Audio MIDI Setup), open to
//         anyone on the network; its port then appears with the other MIDI ports.
//  Windows / Linux: Merge's own RTP-MIDI session (RtpMidi.h), advertised as _apple-midi._udp over
//         Bonjour (Windows 10+ DNS-SD), exposed to the console as the port "Merge Network MIDI".
#pragma once

#include <juce_core/juce_core.h>
#include <juce_events/juce_events.h>
#include <functional>
#include <memory>
#include <vector>

namespace merge
{

class NetworkMidi : private juce::Timer
{
public:
    NetworkMidi();
    ~NetworkMidi() override;

    /** The port name of Merge's own session (Windows / Linux). */
    static constexpr const char* ownPortName = "Merge Network MIDI";

    std::function<void (const juce::var&)> send;                     // status for the console
    std::function<void (const std::vector<uint8_t>&)> onMidi;          // own session: MIDI in (any thread)

    void setEnabled (bool on, const juce::String& name);
    bool isEnabled() const noexcept { return enabled; }
    /** Invite a device at address:port (its RTP-MIDI control port, usually 5004). */
    void connect (const juce::String& host, int port);
    void disconnect (const juce::String& address);
    /** {type:"netmidi", available, enabled, system, name, port, portName, peers:[{name,address,port,connected}]} */
    juce::var describe() const;

    /** True when MIDI goes through Merge's own session (so the console sees ownPortName). */
    bool ownSession() const;
    void sendMidi (const std::vector<std::vector<uint8_t>>& messages);

private:
    void timerCallback() override;
    struct Impl;
    std::unique_ptr<Impl> impl;
    bool enabled = false, touched = false; // touched: the system session was ever switched on by us
    juce::String lastStatus;
};

} // namespace merge

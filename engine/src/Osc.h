// OSC control: Bitfocus Companion, TouchOSC, a Stream Deck through Companion, QLab...
// Listens for OSC over UDP (off unless switched on) and hands each message to the console as
// { address, args } — the console owns the mix, so it decides what an address does.
#pragma once

#include <juce_osc/juce_osc.h>
#include <functional>

namespace merge
{

class OscControl : private juce::OSCReceiver::Listener<juce::OSCReceiver::MessageLoopCallback>
{
public:
    OscControl();
    ~OscControl() override;

    /** Start listening on `port` (UDP, every network interface), or stop (port 0). False if the port is taken. */
    bool listen (int port);
    int port() const { return listening; }

    /** Called on the message thread for each message (bundles are unpacked). */
    std::function<void (const juce::String& address, const juce::Array<juce::var>& args)> onMessage;

private:
    void oscMessageReceived (const juce::OSCMessage&) override;
    void oscBundleReceived (const juce::OSCBundle&) override;
    juce::OSCReceiver receiver;
    int listening = 0;
};

} // namespace merge

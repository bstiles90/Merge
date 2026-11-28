#include "MidiPorts.h"
#include <iostream>

namespace merge
{

namespace
{
juce::var names (const juce::Array<juce::MidiDeviceInfo>& list)
{
    juce::Array<juce::var> a;
    for (const auto& d : list) a.add (d.name);
    return a;
}
juce::var toVar (const juce::StringArray& s)
{
    juce::Array<juce::var> a;
    for (const auto& x : s) a.add (x);
    return a;
}
} // namespace

// Nothing touches the system's MIDI until the console asks (the first device list wakes CoreMIDI,
// which can take a second): no cost at all for a console without surfaces.
MidiPorts::MidiPorts() = default;

MidiPorts::~MidiPorts()
{
    stopTimer();
    cancelPendingUpdate();
    for (auto& [n, in] : inputs) in->stop();
    inputs.clear();
    outputs.clear();
}

juce::var MidiPorts::describe() const
{
    auto* o = new juce::DynamicObject();
    o->setProperty ("type", "midi.devices");
    auto ins = names (juce::MidiInput::getAvailableDevices());
    auto outs = names (juce::MidiOutput::getAvailableDevices());
    juce::StringArray openIn, openOut;
    for (const auto& [n, p] : inputs) openIn.add (n);
    for (const auto& [n, p] : outputs) openOut.add (n);
    if (net != nullptr && net->ownSession())
    {
        ins.append (NetworkMidi::ownPortName);
        outs.append (NetworkMidi::ownPortName);
        if (wantIn.contains (NetworkMidi::ownPortName)) openIn.add (NetworkMidi::ownPortName);
        if (wantOut.contains (NetworkMidi::ownPortName)) openOut.add (NetworkMidi::ownPortName);
    }
    o->setProperty ("inputs", ins);
    o->setProperty ("outputs", outs);
    auto* open = new juce::DynamicObject();
    open->setProperty ("inputs", toVar (openIn));
    open->setProperty ("outputs", toVar (openOut));
    o->setProperty ("open", juce::var (open));
    return juce::var (o);
}

void MidiPorts::use (const juce::StringArray& in, const juce::StringArray& out)
{
    if (in.isEmpty() && out.isEmpty() && inputs.empty() && outputs.empty() && ! isTimerRunning())
        return; // no surfaces, never were: leave MIDI asleep
    wantIn = in;
    wantOut = out;
    if (! isTimerRunning()) startTimer (2000); // watch for surfaces plugged in / out
    reopen();
}

void MidiPorts::reopen()
{
    bool changed = false;
    // close what's no longer wanted, or has gone away
    const auto availIn = juce::MidiInput::getAvailableDevices();
    const auto availOut = juce::MidiOutput::getAvailableDevices();
    auto present = [] (const juce::Array<juce::MidiDeviceInfo>& l, const juce::String& n) {
        for (const auto& d : l) if (d.name == n) return true;
        return false;
    };
    for (auto it = inputs.begin(); it != inputs.end();)
        if (! wantIn.contains (it->first) || ! present (availIn, it->first)) { it->second->stop(); it = inputs.erase (it); changed = true; }
        else ++it;
    for (auto it = outputs.begin(); it != outputs.end();)
        if (! wantOut.contains (it->first) || ! present (availOut, it->first)) { it = outputs.erase (it); changed = true; }
        else ++it;
    // open what's wanted and here
    for (const auto& d : availIn)
        if (wantIn.contains (d.name) && inputs.find (d.name) == inputs.end())
            if (auto in = juce::MidiInput::openDevice (d.identifier, this))
            {
                in->start();
                std::cout << "[midi] input open: " << d.name << std::endl;
                inputs[d.name] = std::move (in);
                changed = true;
            }
    for (const auto& d : availOut)
        if (wantOut.contains (d.name) && outputs.find (d.name) == outputs.end())
            if (auto o = juce::MidiOutput::openDevice (d.identifier))
            {
                std::cout << "[midi] output open: " << d.name << std::endl;
                outputs[d.name] = std::move (o);
                changed = true;
            }
    if (changed && send) send (describe());
}

void MidiPorts::timerCallback()
{
    // hot-plug: tell the console when the device list changes, and reopen surfaces that came back
    const auto d = describe();
    const auto list = juce::JSON::toString (d["inputs"], true) + juce::JSON::toString (d["outputs"], true);
    if (list == lastList) return;
    lastList = list;
    reopen();
    if (send) send (describe());
}

void MidiPorts::out (const juce::String& port, const juce::var& messages)
{
    if (! messages.isArray()) return;
    const bool toNet = net != nullptr && port == NetworkMidi::ownPortName && wantOut.contains (port);
    auto it = outputs.find (port);
    if (it == outputs.end() && ! toNet) return;
    std::vector<std::vector<uint8_t>> netMsgs;
    for (const auto& m : *messages.getArray())
    {
        if (! m.isArray() || m.size() == 0 || m.size() > 512) continue;
        std::vector<uint8_t> bytes;
        bytes.reserve ((size_t) m.size());
        for (const auto& b : *m.getArray()) bytes.push_back ((uint8_t) juce::jlimit (0, 255, (int) b));
        // a status byte first, sysex closed: never pass the driver a malformed message
        if (bytes[0] < 0x80 || (bytes[0] == 0xF0 && bytes.back() != 0xF7)) continue;
        if (toNet) netMsgs.push_back (std::move (bytes));
        else it->second->sendMessageNow (juce::MidiMessage (bytes.data(), (int) bytes.size()));
    }
    if (toNet) net->sendMidi (netMsgs); // one network packet for the batch
}

void MidiPorts::inject (const juce::String& port, const std::vector<uint8_t>& bytes)
{
    if (bytes.empty()) return;
    if (port == NetworkMidi::ownPortName && ! wantIn.contains (port)) return; // not in use
    {
        const juce::ScopedLock sl (lock);
        if (pending.size() > 4096) return;
        pending.emplace_back (port, bytes);
    }
    triggerAsyncUpdate();
}

void MidiPorts::handleIncomingMidiMessage (juce::MidiInput* source, const juce::MidiMessage& m)
{
    if (m.isActiveSense() || m.isMidiClock()) return;
    queue (source != nullptr ? source->getName() : juce::String(), m);
}

void MidiPorts::queue (const juce::String& port, const juce::MidiMessage& m)
{
    {
        const juce::ScopedLock sl (lock);
        if (pending.size() > 4096) return; // the console isn't reading: drop rather than grow
        pending.emplace_back (port, std::vector<uint8_t> (m.getRawData(), m.getRawData() + m.getRawDataSize()));
    }
    triggerAsyncUpdate();
}

void MidiPorts::handleAsyncUpdate()
{
    std::vector<std::pair<juce::String, std::vector<uint8_t>>> batch;
    {
        const juce::ScopedLock sl (lock);
        batch.swap (pending);
    }
    if (batch.empty() || ! send) return;
    // one message per port: {type:"midi.in", port, msgs:[[bytes]...]}
    std::map<juce::String, juce::Array<juce::var>> byPort;
    for (auto& [port, bytes] : batch)
    {
        juce::Array<juce::var> a;
        for (auto b : bytes) a.add ((int) b);
        byPort[port].add (a);
    }
    for (auto& [port, msgs] : byPort)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("type", "midi.in");
        o->setProperty ("port", port);
        o->setProperty ("msgs", msgs);
        send (juce::var (o));
    }
}

} // namespace merge

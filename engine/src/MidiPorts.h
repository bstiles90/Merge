// MIDI ports for control surfaces (Mackie Control, HUI, generic MIDI).
//
// The console's web view has no MIDI of its own (WebKit has no Web MIDI), so the engine opens the
// ports and relays raw messages both ways; the surface protocols live in the console
// (src/control/surface). Incoming messages are collected on the MIDI thread and sent in batches
// from the message thread (AsyncUpdater: no added delay, coalesced when busy). Ports are opened by
// name and reopened when a surface is unplugged and plugged back in.
#pragma once

#include <juce_audio_devices/juce_audio_devices.h>
#include <functional>
#include <map>
#include <vector>
#include "NetworkMidi.h"

namespace merge
{

class MidiPorts : private juce::MidiInputCallback,
                  private juce::AsyncUpdater,
                  private juce::Timer
{
public:
    MidiPorts();
    ~MidiPorts() override;

    /** Messages for the console (midi.devices, midi.in). */
    std::function<void (const juce::var&)> send;

    /** {type:"midi.devices", inputs:[name], outputs:[name], open:{inputs, outputs}} */
    juce::var describe() const;
    /** Open exactly these ports (by name); missing ones open when they appear. */
    void use (const juce::StringArray& inputs, const juce::StringArray& outputs);
    /** Send messages (arrays of bytes; sysex included) to an output port. */
    void out (const juce::String& port, const juce::var& messages);

    /** Deliver a message as if it came from `port` (network MIDI, tests). Any thread. */
    void inject (const juce::String& port, const std::vector<uint8_t>& bytes);

    /** Merge's own network session (Windows / Linux) shows up as one more port. */
    NetworkMidi* net = nullptr;

private:
    void handleIncomingMidiMessage (juce::MidiInput*, const juce::MidiMessage&) override;
    void handleAsyncUpdate() override;
    void timerCallback() override;
    void queue (const juce::String& port, const juce::MidiMessage& m);
    void reopen();

    juce::StringArray wantIn, wantOut;
    std::map<juce::String, std::unique_ptr<juce::MidiInput>> inputs;
    std::map<juce::String, std::unique_ptr<juce::MidiOutput>> outputs;
    juce::CriticalSection lock;
    std::vector<std::pair<juce::String, std::vector<uint8_t>>> pending;
    juce::String lastList;
};

} // namespace merge

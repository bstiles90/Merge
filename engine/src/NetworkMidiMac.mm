// macOS network MIDI: the system's CoreMIDI network session (Audio MIDI Setup > Network), which
// speaks RTP-MIDI and advertises itself over Bonjour. Merge switches it on and lets anyone join;
// surfaces then appear as the session's MIDI port ("Network Session 1" or similar).
#include <juce_core/juce_core.h>
#import <CoreMIDI/CoreMIDI.h>
#import <Foundation/Foundation.h>

namespace merge
{

namespace
{
juce::String nameOf (MIDIEndpointRef e)
{
    CFStringRef s = nullptr;
    if (e == 0 || MIDIObjectGetStringProperty (e, kMIDIPropertyName, &s) != noErr || s == nullptr) return {};
    juce::String out = juce::String::fromCFString (s);
    CFRelease (s);
    return out;
}
}

bool macSessionSetEnabled (bool on, const juce::String& name)
{
    @autoreleasepool
    {
        MIDINetworkSession* s = [MIDINetworkSession defaultSession];
        if (on)
        {
            (void) name; // the system names the session (Audio MIDI Setup); Merge doesn't rename it
            s.connectionPolicy = MIDINetworkConnectionPolicy_Anyone;
        }
        s.enabled = on ? YES : NO;
        return s.isEnabled;
    }
}

juce::var macSessionDescribe()
{
    @autoreleasepool
    {
        MIDINetworkSession* s = [MIDINetworkSession defaultSession];
        auto* o = new juce::DynamicObject();
        o->setProperty ("available", true);
        o->setProperty ("system", true);
        o->setProperty ("bonjour", true);
        o->setProperty ("enabled", (bool) s.isEnabled);
        o->setProperty ("name", juce::String ([s.localName UTF8String] ?: ""));
        o->setProperty ("port", (int) s.networkPort);
        o->setProperty ("portName", nameOf (s.sourceEndpoint));
        juce::Array<juce::var> peers;
        for (MIDINetworkConnection* c in s.connections)
        {
            auto* p = new juce::DynamicObject();
            p->setProperty ("name", juce::String ([c.host.name UTF8String] ?: ""));
            p->setProperty ("address", juce::String ([c.host.address UTF8String] ?: ""));
            p->setProperty ("port", (int) c.host.port);
            p->setProperty ("connected", true);
            peers.add (juce::var (p));
        }
        o->setProperty ("peers", peers);
        return juce::var (o);
    }
}

void macSessionConnect (const juce::String& host, int port)
{
    @autoreleasepool
    {
        NSString* addr = [NSString stringWithUTF8String: host.toRawUTF8()];
        MIDINetworkHost* h = [MIDINetworkHost hostWithName: addr address: addr port: (NSUInteger) port];
        [[MIDINetworkSession defaultSession] addConnection: [MIDINetworkConnection connectionWithHost: h]];
    }
}

void macSessionDisconnect (const juce::String& address)
{
    @autoreleasepool
    {
        MIDINetworkSession* s = [MIDINetworkSession defaultSession];
        for (MIDINetworkConnection* c in [s.connections allObjects])
            if (address == juce::String ([c.host.address UTF8String] ?: "")) [s removeConnection: c];
    }
}

} // namespace merge

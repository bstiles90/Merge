#include "Osc.h"

namespace merge
{

OscControl::OscControl() { receiver.addListener (this); }
OscControl::~OscControl()
{
    receiver.removeListener (this);
    receiver.disconnect();
}

bool OscControl::listen (int port)
{
    receiver.disconnect();
    listening = 0;
    if (port <= 0) return true;
    if (! receiver.connect (port)) return false;
    listening = port;
    return true;
}

void OscControl::oscMessageReceived (const juce::OSCMessage& m)
{
    if (! onMessage) return;
    juce::Array<juce::var> args;
    for (const auto& a : m)
    {
        if (a.isFloat32()) args.add ((double) a.getFloat32());
        else if (a.isInt32()) args.add (a.getInt32());
        else if (a.isString()) args.add (a.getString());
    }
    onMessage (m.getAddressPattern().toString(), args);
}

void OscControl::oscBundleReceived (const juce::OSCBundle& b)
{
    for (const auto& e : b)
    {
        if (e.isMessage()) oscMessageReceived (e.getMessage());
        else if (e.isBundle()) oscBundleReceived (e.getBundle());
    }
}

} // namespace merge

#include "BoothRemote.h"
#include <cmath>
#include <iostream>

namespace merge
{

static juce::var obj (std::initializer_list<std::pair<const char*, juce::var>> props)
{
    auto* o = new juce::DynamicObject();
    for (auto& [k, v] : props) o->setProperty (k, v);
    return juce::var (o);
}

static juce::String json (const juce::var& v) { return juce::JSON::toString (v, true); }

BoothRemote::BoothRemote()
{
    srv.setNetwork (true);
    srv.onConnect = [this] (int id) { clientConnected (id); };
    srv.onDisconnect = [this] (int id) { clientGone (id); };
    srv.onMessage = [this] (int id, const juce::String& t) { fromClient (id, t); };
}

BoothRemote::~BoothRemote()
{
    srv.onConnect = srv.onDisconnect = nullptr;
    srv.onMessage = nullptr;
    srv.stop();
}

juce::StringArray BoothRemote::networkUrls (int p)
{
    juce::StringArray urls;
    for (const auto& a : juce::IPAddress::getAllAddresses (false))
    {
        const auto s = a.toString();
        if (s.startsWith ("127.") || s.startsWith ("169.254.") || s == "0.0.0.0") continue;
        urls.addIfNotAlreadyThere ("http://" + s + ":" + juce::String (p));
    }
    return urls;
}

int BoothRemote::controllers() const
{
    int n = 0;
    for (const auto& [id, control] : clients) n += control ? 1 : 0;
    return n;
}

juce::var BoothRemote::status() const
{
    juce::Array<juce::var> urls;
    if (enabled && srv.getPort() > 0)
        for (const auto& u : networkUrls (srv.getPort())) urls.add (u);
    return obj ({ { "type", "remote.status" },
                  { "enabled", enabled },
                  { "port", port },
                  { "listening", srv.getPort() > 0 },
                  { "error", error },
                  { "urls", urls },
                  { "viewers", (int) clients.size() },
                  { "controllers", controllers() },
                  { "pin", pin } });
}

void BoothRemote::tellConsole()
{
    if (toConsole) toConsole (json (status()));
}

juce::var BoothRemote::configure (bool on, int p, const juce::String& newPin)
{
    if (p <= 1023 || p >= 65536) p = port > 0 ? port : 18680;
    const bool pinChanged = newPin != pin;
    pin = newPin.retainCharacters ("0123456789").substring (0, 8);
    error = {};
    if (pinChanged)
    {
        // a new PIN: everyone in control has to enter it again
        for (auto& [id, control] : clients)
            if (control)
            {
                control = false;
                sendTo (id, json (obj ({ { "type", "remote.auth" }, { "ok", false }, { "revoked", true } })));
            }
        wrongPins = 0;
        lockedUntilMs = 0;
    }
    if (srv.getPort() > 0 && (! on || p != srv.getPort()))
    {
        std::cout << "[remote] stopped" << std::endl;
        srv.stop();
        clients.clear(); // their connections went with the server
    }
    enabled = on;
    port = p;
    if (on && srv.getPort() == 0)
    {
        if (srv.start (p)) std::cout << "[remote] booth remote on port " << p << std::endl;
        else error = "Port " + juce::String (p) + " is in use by another app";
    }
    if (! on) lastState = {};
    // pages already open hear whether control is possible now
    toAllClients (json (obj ({ { "type", "remote.hello" }, { "control", pin.isNotEmpty() } })));
    auto s = status();
    tellConsole();
    return s;
}

void BoothRemote::fromConsole (const juce::String& type, const juce::String& text)
{
    if (type == "remote.state") lastState = text;
    toAllClients (text);
}

void BoothRemote::clientConnected (int id)
{
    clients[id] = false;
    std::cout << "[remote] a booth page connected (" << (int) clients.size() << " open)" << std::endl;
    sendTo (id, json (obj ({ { "type", "remote.hello" }, { "control", pin.isNotEmpty() } })));
    if (lastState.isNotEmpty()) sendTo (id, lastState);
    tellConsole();
}

void BoothRemote::clientGone (int id)
{
    if (clients.erase (id) > 0) tellConsole();
}

void BoothRemote::fromClient (int id, const juce::String& text)
{
    if (clients.find (id) == clients.end()) return;
    if (text.length() > 4096) return;
    const auto msg = juce::JSON::parse (text);
    const auto type = msg["type"].toString();
    auto reply = [&] (bool ok, const juce::String& err) {
        sendTo (id, json (obj ({ { "type", "remote.auth" }, { "ok", ok }, { "error", err } })));
    };
    if (type == "remote.auth")
    {
        if (pin.isEmpty()) { reply (false, "Control is off. Set a PIN in Merge: Setup, Booth remote."); return; }
        const auto now = nowMs();
        if (now < lockedUntilMs)
        {
            reply (false, "Too many wrong PINs. Try again in " + juce::String ((int) std::ceil ((lockedUntilMs - now) / 1000.0)) + " s.");
            return;
        }
        if (msg["pin"].toString() == pin)
        {
            wrongPins = 0;
            clients[id] = true;
            reply (true, {});
            std::cout << "[remote] a booth page took control" << std::endl;
            tellConsole();
        }
        else
        {
            if (++wrongPins >= kMaxWrongPins) { lockedUntilMs = now + kLockoutMs; wrongPins = 0; }
            reply (false, "Wrong PIN.");
        }
        return;
    }
    if (type == "remote.release")
    {
        clients[id] = false;
        reply (false, {});
        tellConsole();
        return;
    }
    if (type == "remote.osc")
    {
        if (! clients[id]) return; // view only
        const auto address = msg["address"].toString();
        if (! address.startsWith ("/merge/") || address.length() > 128) return;
        juce::Array<juce::var> args;
        if (auto* a = msg["args"].getArray())
            for (const auto& v : *a)
                if ((v.isDouble() || v.isInt() || v.isInt64() || v.isBool() || v.isString()) && args.size() < 4)
                    args.add (v.isString() ? juce::var (v.toString().substring (0, 64)) : v);
        if (toConsole) toConsole (json (obj ({ { "type", "osc" }, { "address", address }, { "args", args }, { "via", "remote" } })));
    }
    // anything else from a remote page is ignored
}

void BoothRemote::sendTo (int id, const juce::String& text)
{
    if (toClientForTest) toClientForTest (id, text);
    else srv.sendTo (id, text);
}

void BoothRemote::toAllClients (const juce::String& text)
{
    if (toClientForTest) { for (const auto& [id, c] : clients) toClientForTest (id, text); }
    else srv.broadcast (text);
}

} // namespace merge

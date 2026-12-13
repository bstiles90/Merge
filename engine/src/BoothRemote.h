#pragma once
#include "WebSocketServer.h"
#include <functional>
#include <map>

namespace merge
{

/**
 * The booth remote: a page another computer on the network opens in a browser to watch the
 * console (faders, mutes, meters, loudness, engine health) and, after entering a PIN, to move
 * faders and mutes.
 *
 * It runs on its own port, separate from the console's localhost link, and accepts only its own
 * few message types, so a remote page can never send a mix plan, open devices or load plugins.
 * The console window stays the one source of truth: it sends what the page shows
 * (remote.state / remote.meters), and a controller's moves go back to it as OSC-style messages,
 * which it handles exactly like OSC from Companion or TouchOSC (the console lock applies too).
 */
class BoothRemote
{
public:
    BoothRemote();
    ~BoothRemote();

    /** Text to every console window client (the localhost link). */
    std::function<void (const juce::String&)> toConsole;
    /** Tests can catch what goes to remote clients; otherwise it goes to the network server. */
    std::function<void (int clientId, const juce::String&)> toClientForTest;
    std::function<double()> nowMs = [] { return juce::Time::getMillisecondCounterHiRes(); };

    /** Turn the remote on or off, on a port, with a PIN for control ("" = view only). Returns remote.status. */
    juce::var configure (bool enabled, int port, const juce::String& pin);
    juce::var status() const;

    /** A remote.state / remote.meters message from the console, passed on to the remote pages. */
    void fromConsole (const juce::String& type, const juce::String& text);

    // remote clients (public for the self-test, which drives them without sockets)
    void clientConnected (int id);
    void clientGone (int id);
    void fromClient (int id, const juce::String& text);

    WebSocketServer& server() { return srv; }
    /** http://<address>:<port> for each network address of this computer */
    static juce::StringArray networkUrls (int port);

    static constexpr int kMaxWrongPins = 5;
    static constexpr double kLockoutMs = 60000.0;

private:
    void sendTo (int id, const juce::String& text);
    void toAllClients (const juce::String& text);
    void tellConsole();
    int controllers() const;

    WebSocketServer srv;
    bool enabled = false;
    int port = 0;
    juce::String pin, error;
    std::map<int, bool> clients; // id -> may control
    juce::String lastState;      // the newest remote.state, for pages that connect later
    int wrongPins = 0;
    double lockedUntilMs = 0;
};

} // namespace merge

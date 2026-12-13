#pragma once
#include <juce_core/juce_core.h>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <vector>

namespace merge
{

/**
 * Minimal RFC 6455 WebSocket server for the UI <-> engine control link.
 * Text frames only, bound to localhost, and connections from web pages are only
 * accepted from local origins, so a random website can't drive the console.
 * Messages are delivered on the JUCE message thread.
 */
class WebSocketServer
{
public:
    using MessageHandler = std::function<void (int clientId, const juce::String& text)>;
    using ConnectHandler = std::function<void (int clientId)>;

    WebSocketServer();
    ~WebSocketServer();

    bool start (int port);
    void stop();
    /** Network mode (the booth remote): listen on every interface, not just this computer, and
        accept web pages only from the address the page itself was served from. Set before start(). */
    void setNetwork (bool on) { network = on; }
    bool isNetwork() const { return network; }
    int getPort() const { return port; }

    void sendTo (int clientId, const juce::String& text);
    void broadcast (const juce::String& text);
    int numClients() const;

    /** Optional plain-HTTP GET handler on the same port (serves the console UI files).
        Returns {mimeType, body}; nullopt -> 404. Called on the connection's thread. */
    struct HttpResponse { juce::String mimeType; juce::MemoryBlock body; };
    std::function<std::optional<HttpResponse> (const juce::String& path)> onHttpGet;

    MessageHandler onMessage;
    ConnectHandler onConnect;
    ConnectHandler onDisconnect;

    // exposed for the self-tests
    static juce::String acceptKeyFor (const juce::String& secWebSocketKey);
    static bool isAllowedOrigin (const juce::String& origin);
    /** Network mode: a page may connect only if it came from this server (its Origin names the
        same host and port the request was sent to). No Origin = a native client. */
    static bool isSameOrigin (const juce::String& origin, const juce::String& hostHeader);

private:
    class Client;
    class Listener;
    void removeClient (Client*);

    int port = 0;
    bool network = false;
    std::unique_ptr<Listener> listener;
    mutable std::mutex clientsLock;
    std::vector<std::unique_ptr<Client>> clients;
    std::vector<std::unique_ptr<Client>> finished;
    /** callbacks queued for the message thread check this first: the server may be gone by then */
    std::shared_ptr<bool> alive = std::make_shared<bool> (true);
    int nextId = 1;
};

} // namespace merge

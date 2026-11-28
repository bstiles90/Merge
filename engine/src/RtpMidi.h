// RTP-MIDI (Apple network MIDI, RFC 6295 + the AppleMIDI session protocol): the protocol macOS
// "Network Session" and iOS speak, and the one network-capable control surfaces use (Behringer
// X-Touch, iCON, ...). macOS has it built in (CoreMIDI); this is Merge's own session for Windows
// and Linux, advertised over Bonjour where the system offers it.
//
//  Two UDP ports: control (invitations) on `port`, data (MIDI + clock sync) on `port + 1`.
//  Merge accepts invitations from anyone and can invite a device itself (address:port).
//  MIDI is sent without a recovery journal (fine on a local network, which is what surfaces use).
#pragma once

#include <juce_core/juce_core.h>
#include <functional>
#include <vector>

namespace merge
{

class RtpMidiSession : private juce::Thread
{
public:
    explicit RtpMidiSession (const juce::String& name);
    ~RtpMidiSession() override;

    /** Bind `port` and `port + 1` (trying the next pairs if taken) and start. */
    bool start (int port = 5004);
    void stop();
    int getPort() const noexcept { return port; }
    const juce::String& getName() const noexcept { return name; }

    /** Invite a device (its control port). Retries for ~12 s. */
    void invite (const juce::String& host, int controlPort);
    /** End the session with a peer (by address). */
    void disconnect (const juce::String& address);

    /** Send complete MIDI messages (sysex included) to every connected peer. */
    void send (const std::vector<std::vector<uint8_t>>& messages);

    /** Network thread: each complete MIDI message received. */
    std::function<void (const std::vector<uint8_t>&)> onMidi;
    /** Network thread: a peer joined or left. */
    std::function<void()> onPeersChanged;

    struct PeerInfo
    {
        juce::String name, address;
        int port = 0;
        bool connected = false, initiatedByUs = false;
    };
    std::vector<PeerInfo> peers() const;
    int numConnected() const;

    /** Parse an RTP-MIDI data packet's MIDI list (exposed for tests). */
    static void parseMidiList (const uint8_t* p, int size, std::vector<uint8_t>& sysex, const std::function<void (const std::vector<uint8_t>&)>& out);

private:
    struct Peer
    {
        juce::String name, address;
        int controlPort = 0, dataPort = 0;
        juce::uint32 ssrc = 0, token = 0;
        int state = 0; // 0 inviting control, 1 inviting data, 2 connected
        bool initiator = false; // we invited it
        double lastHeard = 0, lastSent = 0, lastSync = 0;
        int tries = 0, syncs = 0;
        std::vector<uint8_t> sysex; // a sysex arriving in segments
        juce::uint16 lastSeq = 0;
        double lastFeedback = 0;
    };

    void run() override;
    void onPacket (bool isData, const uint8_t* d, int n, const juce::String& ip, int fromPort);
    void sendExchange (bool data, const Peer& p, const char* cmd);
    void sendSync (const Peer& p, int count, juce::uint64 t1, juce::uint64 t2, juce::uint64 t3);
    void housekeeping();
    Peer* findBySsrc (juce::uint32 ssrc);
    Peer* findByToken (juce::uint32 token);

    juce::String name;
    int port = 0;
    juce::uint32 ssrc;
    juce::uint16 seq = 0;
    std::unique_ptr<juce::DatagramSocket> control, data;
    mutable juce::CriticalSection lock;
    std::vector<Peer> peerList;
};

} // namespace merge

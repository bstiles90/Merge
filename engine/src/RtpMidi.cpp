#include "RtpMidi.h"
#include <iostream>

namespace merge
{

namespace
{
double nowSec() { return juce::Time::getMillisecondCounterHiRes() * 0.001; }
juce::uint64 now100us() { return (juce::uint64) (juce::Time::getMillisecondCounterHiRes() * 10.0); }

void put16 (std::vector<uint8_t>& b, unsigned v) { b.push_back ((uint8_t) (v >> 8)); b.push_back ((uint8_t) v); }
void put32 (std::vector<uint8_t>& b, juce::uint32 v) { for (int s = 24; s >= 0; s -= 8) b.push_back ((uint8_t) (v >> s)); }
void put64 (std::vector<uint8_t>& b, juce::uint64 v) { for (int s = 56; s >= 0; s -= 8) b.push_back ((uint8_t) (v >> s)); }
juce::uint32 get32 (const uint8_t* p) { return ((juce::uint32) p[0] << 24) | ((juce::uint32) p[1] << 16) | ((juce::uint32) p[2] << 8) | p[3]; }
juce::uint64 get64 (const uint8_t* p) { return ((juce::uint64) get32 (p) << 32) | get32 (p + 4); }

int dataBytes (uint8_t status)
{
    if (status < 0xF0) return (status & 0xF0) == 0xC0 || (status & 0xF0) == 0xD0 ? 1 : 2;
    if (status == 0xF1 || status == 0xF3) return 1;
    if (status == 0xF2) return 2;
    return 0;
}
} // namespace

RtpMidiSession::RtpMidiSession (const juce::String& n) : Thread ("Merge RTP-MIDI"), name (n)
{
    ssrc = (juce::uint32) juce::Random::getSystemRandom().nextInt() | 1u;
}

RtpMidiSession::~RtpMidiSession() { stop(); }

bool RtpMidiSession::start (int wanted)
{
    stop();
    for (int p = wanted; p < wanted + 40; p += 2)
    {
        auto c = std::make_unique<juce::DatagramSocket> (false);
        auto d = std::make_unique<juce::DatagramSocket> (false);
        if (c->bindToPort (p) && d->bindToPort (p + 1))
        {
            control = std::move (c);
            data = std::move (d);
            port = p;
            startThread (juce::Thread::Priority::high);
            std::cout << "[rtpmidi] session \"" << name << "\" on UDP " << port << "/" << port + 1 << std::endl;
            return true;
        }
    }
    return false;
}

void RtpMidiSession::stop()
{
    if (control == nullptr) return;
    {
        const juce::ScopedLock sl (lock);
        for (auto& p : peerList)
            if (p.state == 2) sendExchange (false, p, "BY");
        peerList.clear();
    }
    signalThreadShouldExit();
    control->shutdown();
    data->shutdown();
    stopThread (2000);
    control.reset();
    data.reset();
    port = 0;
}

void RtpMidiSession::invite (const juce::String& host, int controlPort)
{
    const juce::ScopedLock sl (lock);
    Peer p;
    p.address = host;
    p.controlPort = controlPort;
    p.dataPort = controlPort + 1;
    p.token = (juce::uint32) juce::Random::getSystemRandom().nextInt();
    p.initiator = true;
    p.name = host;
    peerList.push_back (p);
}

void RtpMidiSession::disconnect (const juce::String& address)
{
    const juce::ScopedLock sl (lock);
    for (auto it = peerList.begin(); it != peerList.end();)
        if (it->address == address) { if (it->state == 2) sendExchange (false, *it, "BY"); it = peerList.erase (it); }
        else ++it;
    if (onPeersChanged) onPeersChanged();
}

std::vector<RtpMidiSession::PeerInfo> RtpMidiSession::peers() const
{
    const juce::ScopedLock sl (lock);
    std::vector<PeerInfo> out;
    for (const auto& p : peerList) out.push_back ({ p.name, p.address, p.controlPort, p.state == 2, p.initiator });
    return out;
}

int RtpMidiSession::numConnected() const
{
    const juce::ScopedLock sl (lock);
    int n = 0;
    for (const auto& p : peerList) n += p.state == 2 ? 1 : 0;
    return n;
}

RtpMidiSession::Peer* RtpMidiSession::findBySsrc (juce::uint32 s)
{
    for (auto& p : peerList) if (p.ssrc == s) return &p;
    return nullptr;
}
RtpMidiSession::Peer* RtpMidiSession::findByToken (juce::uint32 t)
{
    for (auto& p : peerList) if (p.token == t) return &p;
    return nullptr;
}

void RtpMidiSession::sendExchange (bool toData, const Peer& p, const char* cmd)
{
    std::vector<uint8_t> b { 0xFF, 0xFF, (uint8_t) cmd[0], (uint8_t) cmd[1] };
    put32 (b, 2); // protocol version
    put32 (b, p.token);
    put32 (b, ssrc);
    if (cmd[0] != 'B')
    {
        auto utf8 = name.toRawUTF8();
        b.insert (b.end(), utf8, utf8 + std::strlen (utf8));
        b.push_back (0);
    }
    auto* sock = toData ? data.get() : control.get();
    if (sock != nullptr) sock->write (p.address, toData ? p.dataPort : p.controlPort, b.data(), (int) b.size());
}

void RtpMidiSession::sendSync (const Peer& p, int count, juce::uint64 t1, juce::uint64 t2, juce::uint64 t3)
{
    std::vector<uint8_t> b { 0xFF, 0xFF, 'C', 'K' };
    put32 (b, ssrc);
    b.push_back ((uint8_t) count);
    b.push_back (0); b.push_back (0); b.push_back (0);
    put64 (b, t1);
    put64 (b, t2);
    put64 (b, t3);
    if (data != nullptr) data->write (p.address, p.dataPort, b.data(), (int) b.size());
}

void RtpMidiSession::send (const std::vector<std::vector<uint8_t>>& messages)
{
    // MIDI list: the first command without a delta time (Z = 0), the rest with delta 0
    std::vector<uint8_t> list;
    for (const auto& m : messages)
    {
        if (m.empty() || m[0] < 0x80) continue;
        if (! list.empty()) list.push_back (0);
        list.insert (list.end(), m.begin(), m.end());
    }
    if (list.empty() || list.size() > 4095) return;
    const juce::ScopedLock sl (lock);
    std::vector<uint8_t> b;
    b.push_back (0x80);         // RTP v2
    b.push_back (0x61);         // payload type 97
    put16 (b, ++seq);
    put32 (b, (juce::uint32) now100us());
    put32 (b, ssrc);
    if (list.size() > 15) { b.push_back ((uint8_t) (0x80 | (list.size() >> 8))); b.push_back ((uint8_t) list.size()); }
    else b.push_back ((uint8_t) list.size());
    b.insert (b.end(), list.begin(), list.end());
    for (auto& p : peerList)
        if (p.state == 2 && data != nullptr)
        {
            data->write (p.address, p.dataPort, b.data(), (int) b.size());
            p.lastSent = nowSec();
        }
}

void RtpMidiSession::parseMidiList (const uint8_t* d, int n, std::vector<uint8_t>& sysex, const std::function<void (const std::vector<uint8_t>&)>& out)
{
    if (n < 1) return;
    int i = 0;
    const uint8_t h = d[i++];
    int len = h & 0x0F;
    if (h & 0x80) { if (i >= n) return; len = (len << 8) | d[i++]; }
    const bool z = (h & 0x20) != 0;
    const int end = juce::jmin (n, i + len);
    uint8_t running = 0;
    bool first = true;
    while (i < end)
    {
        if (! first || z)
            for (int k = 0; k < 4 && i < end; ++k)
                if ((d[i++] & 0x80) == 0) break; // delta time (ignored: play as it arrives)
        first = false;
        if (i >= end) break;
        uint8_t st = d[i];
        if (st == 0xF0 || (st == 0xF7 && ! sysex.empty()))
        {
            // sysex: whole (F0..F7) or a segment (F0..F0 first, F7..F0 middle, F7..F7 last, ..F4 cancel)
            if (st == 0xF0) sysex.assign (1, 0xF0);
            ++i;
            while (i < end && d[i] < 0x80) sysex.push_back (d[i++]);
            if (i >= end) break;
            const uint8_t term = d[i++];
            if (term == 0xF7) { sysex.push_back (0xF7); out (sysex); sysex.clear(); }
            else if (term == 0xF4) sysex.clear();
            // 0xF0: more to come in a later packet
            continue;
        }
        if (st & 0x80)
        {
            ++i;
            if (st < 0xF0) running = st;
            else if (st >= 0xF8) { out ({ st }); continue; } // real-time
        }
        else st = running;
        if (st == 0) break; // data without a status: give up on this packet
        const int nd = dataBytes (st);
        if (i + nd > end) break;
        std::vector<uint8_t> m { st };
        for (int k = 0; k < nd; ++k) m.push_back (d[i++]);
        out (m);
    }
}

void RtpMidiSession::onPacket (bool isData, const uint8_t* d, int n, const juce::String& ip, int fromPort)
{
    if (n >= 4 && d[0] == 0xFF && d[1] == 0xFF)
    {
        const char c0 = (char) d[2], c1 = (char) d[3];
        bool changed = false;
        {
            const juce::ScopedLock sl (lock);
            if (c0 == 'C' && c1 == 'K' && n >= 36 && isData)
            {
                auto* p = findBySsrc (get32 (d + 4));
                if (p == nullptr) return;
                p->lastHeard = nowSec();
                const int count = d[8];
                if (count == 0) sendSync (*p, 1, get64 (d + 12), now100us(), 0);
                else if (count == 1) { sendSync (*p, 2, get64 (d + 12), get64 (d + 20), now100us()); ++p->syncs; }
                return;
            }
            if (n < 16) return;
            const juce::uint32 token = get32 (d + 8), theirSsrc = get32 (d + 12);
            juce::String theirName;
            if (n > 16) theirName = juce::String::fromUTF8 ((const char*) d + 16, (int) strnlen ((const char*) d + 16, (size_t) (n - 16)));
            if (c0 == 'I' && c1 == 'N')
            {
                // someone invites us: accept (control first, then data)
                Peer* p = isData ? findBySsrc (theirSsrc) : nullptr;
                if (! isData)
                {
                    p = findBySsrc (theirSsrc);
                    if (p == nullptr) { peerList.push_back ({}); p = &peerList.back(); }
                    p->address = ip;
                    p->controlPort = fromPort;
                    p->ssrc = theirSsrc;
                    p->token = token;
                    p->name = theirName.isNotEmpty() ? theirName : ip;
                    p->initiator = false;
                    p->state = 1;
                }
                if (p == nullptr) return;
                p->lastHeard = nowSec();
                if (isData)
                {
                    p->dataPort = fromPort;
                    changed = p->state != 2;
                    p->state = 2;
                    std::cout << "[rtpmidi] " << p->name << " (" << ip << ") joined" << std::endl;
                }
                sendExchange (isData, *p, "OK");
            }
            else if (c0 == 'O' && c1 == 'K')
            {
                auto* p = findByToken (token);
                if (p == nullptr || ! p->initiator) return;
                p->ssrc = theirSsrc;
                p->lastHeard = nowSec();
                if (theirName.isNotEmpty()) p->name = theirName;
                if (! isData && p->state == 0) { p->state = 1; p->tries = 0; sendExchange (true, *p, "IN"); }
                else if (isData && p->state == 1)
                {
                    p->state = 2;
                    changed = true;
                    sendSync (*p, 0, now100us(), 0, 0);
                    p->lastSync = nowSec();
                    std::cout << "[rtpmidi] connected to " << p->name << " (" << p->address << ")" << std::endl;
                }
            }
            else if (c0 == 'N' && c1 == 'O')
            {
                for (auto it = peerList.begin(); it != peerList.end(); ++it)
                    if (it->token == token && it->initiator) { std::cout << "[rtpmidi] " << it->address << " declined" << std::endl; peerList.erase (it); changed = true; break; }
            }
            else if (c0 == 'B' && c1 == 'Y')
            {
                for (auto it = peerList.begin(); it != peerList.end(); ++it)
                    if (it->ssrc == theirSsrc) { std::cout << "[rtpmidi] " << it->name << " left" << std::endl; peerList.erase (it); changed = true; break; }
            }
            else if (c0 == 'R' && c1 == 'S') { if (auto* p = findBySsrc (get32 (d + 4))) p->lastHeard = nowSec(); }
        }
        if (changed && onPeersChanged) onPeersChanged();
        return;
    }
    // RTP MIDI data
    if (! isData || n < 13 || (d[0] & 0xC0) != 0x80) return;
    const int csrc = d[0] & 0x0F;
    const int hdr = 12 + csrc * 4;
    if (n <= hdr) return;
    std::vector<std::vector<uint8_t>> got;
    {
        const juce::ScopedLock sl (lock);
        auto* p = findBySsrc (get32 (d + 8));
        if (p == nullptr || p->state != 2) return; // not in session with us
        p->lastHeard = nowSec();
        p->lastSeq = (juce::uint16) ((d[2] << 8) | d[3]);
        parseMidiList (d + hdr, n - hdr, p->sysex, [&] (const std::vector<uint8_t>& m) { got.push_back (m); });
        // receiver feedback now and then (lets the sender trim its journal)
        if (nowSec() - p->lastFeedback > 1.0)
        {
            std::vector<uint8_t> b { 0xFF, 0xFF, 'R', 'S' };
            put32 (b, ssrc);
            put32 (b, (juce::uint32) p->lastSeq << 16);
            if (control != nullptr) control->write (p->address, p->controlPort, b.data(), (int) b.size());
            p->lastFeedback = nowSec();
        }
    }
    if (onMidi) for (auto& m : got) onMidi (m);
}

void RtpMidiSession::housekeeping()
{
    bool changed = false;
    {
        const juce::ScopedLock sl (lock);
        const double t = nowSec();
        for (auto it = peerList.begin(); it != peerList.end();)
        {
            auto& p = *it;
            if (p.initiator && p.state < 2)
            {
                // invitation: once a second, up to 12 times
                if (t - p.lastSent >= 1.0)
                {
                    if (++p.tries > 12) { std::cout << "[rtpmidi] no answer from " << p.address << std::endl; it = peerList.erase (it); changed = true; continue; }
                    sendExchange (p.state == 1, p, "IN");
                    p.lastSent = t;
                }
            }
            else if (p.state == 2)
            {
                // we invited: we keep the clocks in sync (quickly at first, then every 10 s)
                if (p.initiator && t - p.lastSync >= (p.syncs < 6 ? 1.5 : 10.0)) { sendSync (p, 0, now100us(), 0, 0); p.lastSync = t; }
                if (t - p.lastHeard > 60.0)
                {
                    std::cout << "[rtpmidi] lost " << p.name << std::endl;
                    it = peerList.erase (it);
                    changed = true;
                    continue;
                }
            }
            ++it;
        }
    }
    if (changed && onPeersChanged) onPeersChanged();
}

void RtpMidiSession::run()
{
    uint8_t buf[2048];
    double lastHouse = 0;
    while (! threadShouldExit())
    {
        for (int k = 0; k < 2; ++k)
        {
            auto* sock = k == 0 ? control.get() : data.get();
            if (sock == nullptr) return;
            if (sock->waitUntilReady (true, 5) == 1)
            {
                juce::String ip;
                int from = 0;
                const int n = sock->read (buf, (int) sizeof (buf), false, ip, from);
                if (n > 0) onPacket (k == 1, buf, n, ip, from);
            }
        }
        if (nowSec() - lastHouse > 0.25) { housekeeping(); lastHouse = nowSec(); }
    }
}

} // namespace merge

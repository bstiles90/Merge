#include <sstream>
// `MergeEngine --selftest [--plugin path/to/MergeTestGain.vst3]`
// Offline checks of the mixer, loudness, plugin hosting (incl. PDC, bypass, state)
// and the WebSocket control link. Exit code = number of failures.

#include "Engine.h"
#include "ConsoleWindow.h"
#include "RtpMidi.h"
#include <iostream>
#include <cstdlib>
#include <mutex>
#if ! JUCE_WINDOWS
 #include <sys/wait.h>
 #include <unistd.h>
#endif

namespace merge
{
namespace
{
int failures = 0;

void check (bool ok, const juce::String& what, const juce::String& detail = {})
{
    std::cout << (ok ? "  PASS  " : "  FAIL  ") << what << (detail.isNotEmpty() ? "  (" + detail + ")" : juce::String()) << std::endl;
    if (! ok) ++failures;
}

void setEnv (const char* k, const char* v)
{
   #if JUCE_WINDOWS
    _putenv_s (k, v != nullptr ? v : "");
   #else
    if (v != nullptr) setenv (k, v, 1); else unsetenv (k);
   #endif
}

bool near (double a, double b, double tol) { return std::abs (a - b) <= tol; }

void pump (int ms)
{
    const auto end = juce::Time::getMillisecondCounter() + (juce::uint32) ms;
    while (juce::Time::getMillisecondCounter() < end)
        juce::MessageManager::getInstance()->runDispatchLoopUntil (5);
}

constexpr double kSr = 48000;
constexpr int kBlock = 256;

/** Render `blocks` blocks and return the peak of each output over the last `measure` blocks. */
std::vector<float> render (Mixer& m, int blocks, int measure = 20, int numOut = 4)
{
    juce::AudioBuffer<float> out (numOut, kBlock);
    std::vector<float> peak ((size_t) numOut, 0.0f);
    for (int b = 0; b < blocks; ++b)
    {
        m.process (nullptr, 0, out.getArrayOfWritePointers(), numOut, kBlock);
        if (b >= blocks - measure)
            for (int o = 0; o < numOut; ++o) peak[(size_t) o] = juce::jmax (peak[(size_t) o], out.getMagnitude (o, 0, kBlock));
    }
    return peak;
}

/** A plan with N tone channels; `extra` lets a test tweak the JSON. */
juce::var tonePlan (int numTones, const juce::String& insertsJson = "[]", const juce::String& sendsJson = "[]", float post = 1.0f)
{
    juce::String chans;
    for (int i = 0; i < 32; ++i)
    {
        const bool on = i < numTones;
        chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (on ? "tone" : "none") << "\",\"freq\":1000},"
              << "\"gain\":1,\"eq\":{\"on\":false},\"inserts\":" << (i == 0 ? insertsJson : "[]") << ","
              << "\"pan\":0,\"post\":" << post << ",\"main\":1,\"sends\":" << (i == 0 ? sendsJson : "[]") << ",\"cue\":0}";
    }
    juce::String buses;
    for (int b = 1; b <= 8; ++b) buses << (b > 1 ? "," : "") << "{\"id\":\"bus" << b << "\",\"out\":1,\"inserts\":[]}";
    const juce::String json = "{\"channels\":[" + chans + "],\"buses\":[" + buses + "],\"main\":{\"out\":1,\"inserts\":[]},"
                              "\"monitor\":{\"source\":\"main\",\"gain\":1},"
                              "\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1},{\"src\":\"bus1\",\"side\":0},{\"src\":\"monitor\",\"side\":0}]}";
    return juce::JSON::parse (json);
}

const float kToneCentre = 0.125f * std::sqrt (0.5f); // -18 dBFS tone, equal-power centre pan

void testProtocolBasics()
{
    std::cout << "WebSocket handshake" << std::endl;
    check (WebSocketServer::acceptKeyFor ("dGhlIHNhbXBsZSBub25jZQ==") == "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=", "RFC 6455 accept key");
    check (WebSocketServer::isAllowedOrigin ("http://localhost:5173"), "localhost origin allowed");
    check (WebSocketServer::isAllowedOrigin (""), "native client (no origin) allowed");
    check (! WebSocketServer::isAllowedOrigin ("https://evil.example.com"), "foreign website origin refused");
    check (WebSocketServer::isAllowedOrigin ("juce://juce.backend") && WebSocketServer::isAllowedOrigin ("https://juce.backend"),
           "embedded console origin allowed (macOS/Linux + Windows)");

    std::cout << "Booth remote" << std::endl;
    {
        check (WebSocketServer::isSameOrigin ("http://192.168.1.20:18680", "192.168.1.20:18680"), "network page from this server may connect");
        check (! WebSocketServer::isSameOrigin ("http://evil.example.com", "192.168.1.20:18680")
                   && ! WebSocketServer::isSameOrigin ("http://192.168.1.20:9999", "192.168.1.20:18680"),
               "a page from anywhere else is refused");
        BoothRemote br;
        double now = 1000;
        br.nowMs = [&] { return now; };
        std::map<int, juce::StringArray> got;
        juce::StringArray console;
        br.toClientForTest = [&] (int id, const juce::String& t) { got[id].add (t); };
        br.toConsole = [&] (const juce::String& t) { console.add (t); };
        auto last = [&] (int id) { return got[id].isEmpty() ? juce::var() : juce::JSON::parse (got[id][got[id].size() - 1]); };
        auto osc = juce::String (R"({"type":"remote.osc","address":"/merge/ch/3/fader","args":[-5]})");
        auto oscsToConsole = [&] { int n = 0; for (auto& t : console) n += juce::JSON::parse (t)["type"].toString() == "osc" ? 1 : 0; return n; };

        br.fromConsole ("remote.state", R"({"type":"remote.state","state":{"showName":"Test"}})");
        br.clientConnected (1);
        check (got[1].size() == 2 && juce::JSON::parse (got[1][1])["state"]["showName"].toString() == "Test",
               "a page that connects gets the newest console state");
        br.fromClient (1, osc);
        check (oscsToConsole() == 0, "a viewer can't move anything");
        br.fromClient (1, R"({"type":"plan","plan":{}})");
        br.fromClient (1, R"({"type":"device.set","inputDevice":"x"})");
        check (console.size() == 1, "other message types from a remote page are ignored (only status went to the console)");
        br.fromClient (1, R"({"type":"remote.auth","pin":"1234"})");
        check (! (bool) last (1)["ok"], "with no PIN set, control stays off");

        br.configure (false, 18690, "4321");
        br.fromClient (1, R"({"type":"remote.auth","pin":"0000"})");
        check (! (bool) last (1)["ok"] && last (1)["error"].toString().contains ("Wrong"), "a wrong PIN is refused");
        br.fromClient (1, R"({"type":"remote.auth","pin":"4321"})");
        check ((bool) last (1)["ok"], "the right PIN gives control");
        br.fromClient (1, osc);
        const auto fwd = juce::JSON::parse (console[console.size() - 1]);
        check (oscsToConsole() == 1 && fwd["address"].toString() == "/merge/ch/3/fader" && (double) fwd["args"][0] == -5.0,
               "a controller's fader move goes to the console as OSC");
        br.fromClient (1, R"({"type":"remote.osc","address":"/other/thing","args":[1]})");
        check (oscsToConsole() == 1, "only /merge/ addresses are passed on");
        br.configure (false, 18690, "9999");
        br.fromClient (1, osc);
        check (oscsToConsole() == 1, "changing the PIN takes control away");

        br.clientConnected (2);
        for (int i = 0; i < BoothRemote::kMaxWrongPins; ++i) br.fromClient (2, R"({"type":"remote.auth","pin":"1"})");
        br.fromClient (2, R"({"type":"remote.auth","pin":"9999"})");
        check (! (bool) last (2)["ok"] && last (2)["error"].toString().contains ("Too many"), "too many wrong PINs locks control for a while");
        now += BoothRemote::kLockoutMs + 1;
        br.fromClient (2, R"({"type":"remote.auth","pin":"9999"})");
        check ((bool) last (2)["ok"], "after the wait the right PIN works again");
        br.clientGone (2);
        check ((int) br.status()["viewers"] == 1 && (int) br.status()["controllers"] == 0, "status counts open pages and controllers");

        // the network listener itself
        br.toClientForTest = nullptr;
        const auto st = br.configure (true, 18697, "9999");
        check ((bool) st["listening"], "the booth remote listens on the network", st["error"].toString());
        br.configure (false, 18697, "9999");
        check (! (bool) br.status()["listening"], "turned off, it stops listening");
    }

    std::cout << "Embedded console files" << std::endl;
    juce::TemporaryFile tmpDir;
    const auto ui = tmpDir.getFile();
    ui.getChildFile ("assets").createDirectory();
    ui.getChildFile ("index.html").replaceWithText ("<html>console</html>");
    ui.getChildFile ("assets/app.js").replaceWithText ("console.log(1)");
    ui.getParentDirectory().getChildFile ("secret.txt").replaceWithText ("nope");
    auto root = loadUiResource (ui, "/");
    check (root && root->mimeType == "text/html" && root->data.size() == 20, "\"/\" serves index.html");
    auto js = loadUiResource (ui, "/assets/app.js?v=3");
    check (js && js->mimeType == "text/javascript", "assets served with the right type (query stripped)");
    check (! loadUiResource (ui, "/../secret.txt") && ! loadUiResource (ui, "/%2e%2e/secret.txt"), "paths outside the UI folder are refused");
    check (! loadUiResource (ui, "/missing.js"), "missing file -> not found");
    ui.deleteRecursively();
    ui.getParentDirectory().getChildFile ("secret.txt").deleteFile();
}


void testBigMessages()
{
    std::cout << "Big messages (sent in pieces)" << std::endl;
    // a ~2.5 MB message with non-ASCII text, like a big plugin list
    juce::String big;
    for (int i = 0; i < 20000; ++i) big << "{\"name\":\"Plug " << i << " — “Test” é\",\"vendor\":\"Waves\"},";
    auto pieces = Engine::splitIntoChunks (big, 7);
    bool small = true;
    juce::String joined;
    for (auto& p : pieces)
    {
        small = small && p.getNumBytesAsUTF8() < 900000;
        joined << juce::JSON::parse (p)["data"].toString();
    }
    check (pieces.size() > 1 && small, "a big message is split into pieces under the web view's ~1 MB limit",
           juce::String (pieces.size()) + " pieces from " + juce::String ((int) (big.getNumBytesAsUTF8() / 1024)) + " KB");
    check (joined == big, "the pieces put back together exactly");

    // the console's big messages arrive in pieces too: the engine reassembles and handles them
    Engine e;
    juce::var reply;
    e.extraSink = [&] (const juce::var& m) { if (m["type"] == "pong") reply = m; };
    juce::String padded = "{\"type\":\"ping\",\"t\":99,\"pad\":\"" + juce::String::repeatedString ("x", 250000) + "\"}";
    const int n = 3, k = (padded.length() + n - 1) / n;
    for (int i = 0; i < n; ++i)
    {
        auto* o = new juce::DynamicObject();
        o->setProperty ("type", "chunk"); o->setProperty ("id", 1); o->setProperty ("i", i); o->setProperty ("n", n);
        o->setProperty ("data", padded.substring (i * k, (i + 1) * k));
        e.handleMessage (5, juce::JSON::toString (juce::var (o)));
    }
    check ((int) reply["t"] == 99, "a big message from the console is reassembled and handled");
}

/** Channel strips on several threads must give exactly the output of one thread. */
void testParallelStrips()
{
    std::cout << "Multi-core channel processing" << std::endl;
    juce::String chans;
    for (int i = 0; i < 32; ++i)
    {
        const bool on = i < 24;
        const juce::String sends = i % 3 == 0 ? R"([{"bus":"bus1","gain":0.5,"tap":"input"},{"bus":"bus2","gain":0.3,"pre":true}])"
                                 : i % 3 == 1 ? R"([{"bus":"bus2","gain":0.7,"tap":"post"}])" : "[]";
        chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (on ? "tone" : "none") << "\",\"freq\":" << (220 + 37 * i) << "},"
              << "\"gain\":" << (0.3 + 0.02 * i) << ",\"delayMs\":" << (i % 4) << ",\"inserts\":[],"
              << "\"pan\":" << (-1.0 + i / 12.0) << ",\"post\":0.8,\"main\":1,\"sends\":" << sends << ",\"cue\":0}";
    }
    juce::String buses;
    for (int b = 1; b <= 8; ++b) buses << (b > 1 ? "," : "") << "{\"id\":\"bus" << b << "\",\"out\":1,\"inserts\":[]}";
    const auto json = juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[" + buses + "],\"main\":{\"out\":1,\"inserts\":[]},"
                                         "\"monitor\":{\"source\":\"main\",\"gain\":1},"
                                         "\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1},{\"src\":\"bus1\",\"side\":0},{\"src\":\"bus2\",\"side\":0}]}");
    Mixer one, many;
    many.setThreads (4);
    one.prepare (kSr, kBlock, 0, 4);
    many.prepare (kSr, kBlock, 0, 4);
    one.setPlan (parsePlan (json, kSr, nullptr, nullptr));
    many.setPlan (parsePlan (json, kSr, nullptr, nullptr));
    juce::AudioBuffer<float> a (4, kBlock), b (4, kBlock);
    bool same = true;
    float level = 0;
    for (int blk = 0; blk < 400; ++blk)
    {
        one.process (nullptr, 0, a.getArrayOfWritePointers(), 4, kBlock);
        many.process (nullptr, 0, b.getArrayOfWritePointers(), 4, kBlock);
        for (int o = 0; o < 4; ++o)
        {
            level = juce::jmax (level, a.getMagnitude (o, 0, kBlock));
            if (std::memcmp (a.getReadPointer (o), b.getReadPointer (o), sizeof (float) * (size_t) kBlock) != 0) same = false;
        }
    }
    check (many.getThreads() == 4, "four threads process the channel strips", juce::String (many.getThreads()));
    check (same && level > 0.01f, "the same mix on 4 threads is bit-identical to 1 thread (main, buses, send taps)", juce::String (level, 3));

    // a big machine: the most threads the engine will start (an 18-core Mac and up)
    Mixer most;
    most.setThreads (Mixer::kMaxThreads);
    most.prepare (kSr, kBlock, 0, 4);
    most.setPlan (parsePlan (json, kSr, nullptr, nullptr));
    juce::AudioBuffer<float> c (4, kBlock);
    Mixer ref;
    ref.prepare (kSr, kBlock, 0, 4);
    ref.setPlan (parsePlan (json, kSr, nullptr, nullptr));
    bool same24 = true;
    for (int blk = 0; blk < 200; ++blk)
    {
        ref.process (nullptr, 0, a.getArrayOfWritePointers(), 4, kBlock);
        most.process (nullptr, 0, c.getArrayOfWritePointers(), 4, kBlock);
        for (int o = 0; o < 4; ++o)
            if (std::memcmp (a.getReadPointer (o), c.getReadPointer (o), sizeof (float) * (size_t) kBlock) != 0) same24 = false;
    }
    const auto per = most.takeStripsPerThread();
    check (most.getThreads() == Mixer::kMaxThreads && (int) per.size() == Mixer::kMaxThreads && same24,
           "the most threads the engine starts (" + juce::String (Mixer::kMaxThreads) + ") give the same mix, bit for bit", juce::String (most.getThreads()));
}

void testMixer()
{
    std::cout << "Mixer" << std::endl;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    m.setPlan (parsePlan (tonePlan (1), kSr, nullptr, nullptr));
    auto p = render (m, 100);
    check (near (p[0], kToneCentre, 0.003) && near (p[1], kToneCentre, 0.003), "tone at centre pan reaches main L/R", juce::String (p[0], 4));

    m.setPlan (parsePlan (tonePlan (1, "[]", "[]", 0.0f), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (p[0] < 1e-4f, "fader/mute gain 0 silences main (smoothed, no click)", juce::String (p[0], 6));

    // a delay that changes while audio plays (here a channel's delay; plugin delay compensation
    // uses the same lines) crossfades over 10 ms instead of jumping: no click
    {
        auto withDelay = [] (double ms) {
            auto plan = tonePlan (1);
            plan["channels"][0].getDynamicObject()->setProperty ("delayMs", ms);
            return plan;
        };
        m.setPlan (parsePlan (withDelay (0), kSr, nullptr, nullptr));
        juce::AudioBuffer<float> out (4, kBlock);
        float prev = 0, normal = 0, worst = 0;
        auto run = [&] (int blocks, float& w) {
            for (int b = 0; b < blocks; ++b)
            {
                m.process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                for (int i = 0; i < kBlock; ++i) { const float x = out.getReadPointer (0)[i]; w = juce::jmax (w, std::abs (x - prev)); prev = x; }
            }
        };
        run (40, normal);
        m.setPlan (parsePlan (withDelay (7.3), kSr, nullptr, nullptr)); run (20, worst);
        m.setPlan (parsePlan (withDelay (2.1), kSr, nullptr, nullptr)); run (20, worst);
        m.setPlan (parsePlan (withDelay (0), kSr, nullptr, nullptr));   run (20, worst);
        check (worst < normal * 1.5f, "a delay change while playing crossfades (no click)", juce::String (worst, 4) + " vs tone's own " + juce::String (normal, 4));
    }

    m.setPlan (parsePlan (tonePlan (1, "[]", "[{\"bus\":\"bus1\",\"gain\":0.5,\"pre\":true}]", 0.0f), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[2], 0.0625, 0.002), "pre-fader send reaches bus 1 with fader down", juce::String (p[2], 4));

    // PFL: the monitor (output 4 in tonePlan) carries only the soloed channel, pre-fader
    {
        auto plan = tonePlan (2, "[]", "[]", 1.0f);
        auto* ch1 = plan["channels"][0].getDynamicObject();
        auto* ch2 = plan["channels"][1].getDynamicObject();
        ch2->setProperty ("src", juce::JSON::parse (R"({"kind":"noise"})"));
        ch1->setProperty ("post", 0.0);  // fader down: PFL is pre-fader, so it must still be heard
        ch1->setProperty ("cue", 1.0);
        ch1->setProperty ("cuePre", true);
        plan["monitor"].getDynamicObject()->setProperty ("source", "cue");
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        auto pk = render (m, 100);
        check (near (pk[3], 0.125, 0.003), "PFL: soloed channel reaches the monitor pre-fader (tone only)", juce::String (pk[3], 4));
        check (pk[0] > 0.05f, "PFL leaves the main mix running", juce::String (pk[0], 4));
    }

    m.setPlan (parsePlan (tonePlan (1), kSr, nullptr, nullptr));
    render (m, (int) (4 * kSr / kBlock));
    // BS.1770: K-weighting is +0.69 dB at 1 kHz, cancelling the -0.691 offset (a 0 dBFS 1 kHz sine in one channel = -3.01 LUFS)
    const double expected = 10 * std::log10 (2 * std::pow (kToneCentre, 2) / 2);
    check (near (m.loudness.integrated.load(), expected, 0.4), "EBU R128 integrated loudness of a 1 kHz tone",
           juce::String (m.loudness.integrated.load(), 2) + " vs " + juce::String (expected, 2));
}

/** tonePlan + ch1 routed to `bus` (output assignment, not Main LR) and extra bus definitions. */
juce::var routedPlan (int numTones, const juce::String& busesJson)
{
    auto plan = tonePlan (numTones);
    auto* c1 = plan["channels"][0].getDynamicObject();
    c1->setProperty ("main", 0);
    c1->setProperty ("sends", juce::JSON::parse (R"([{"bus":"bus9","gain":1,"pre":false,"route":true}])"));
    if (auto* arr = plan["buses"].getArray())
        if (auto extra = juce::JSON::parse (busesJson); auto* ex = extra.getArray())
            for (auto& b : *ex) arr->add (b);
    return plan;
}

/** ch1 alone (main off), one send to bus9 (bus9 -> Main LR). */
juce::var tapPlan (const juce::String& sendJson, float post, float pan, const juce::String& insertsJson = "[]", int numTones = 1)
{
    auto plan = tonePlan (numTones, insertsJson);
    auto* c1 = plan["channels"][0].getDynamicObject();
    c1->setProperty ("main", 0);
    c1->setProperty ("post", post);
    c1->setProperty ("pan", pan);
    c1->setProperty ("sends", juce::JSON::parse ("[" + sendJson + "]"));
    plan["buses"].getArray()->add (juce::JSON::parse (R"({"id":"bus9","out":1,"to":"main","inserts":[]})"));
    return plan;
}

void testSendTaps()
{
    std::cout << "Send tap points" << std::endl;
    const float tone = 0.125f;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    m.setPlan (parsePlan (tapPlan (R"({"bus":"bus9","gain":1,"tap":"input"})", 0.0f, -1.0f), kSr, nullptr, nullptr));
    auto p = render (m, 100);
    check (near (p[0], tone, 0.003) && near (p[1], tone, 0.003), "INPUT tap: fader down and pan ignored (mono, unity)", juce::String (p[0], 4) + " / " + juce::String (p[1], 4));
    m.setPlan (parsePlan (tapPlan (R"({"bus":"bus9","gain":0.5,"tap":"post"})", 0.5f, -1.0f), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], 0.5f * tone, 0.003) && near (p[1], 0.5f * tone, 0.003), "POST tap: follows the fader, ignores pan", juce::String (p[0], 4) + " / " + juce::String (p[1], 4));
    m.setPlan (parsePlan (tapPlan (R"({"bus":"bus9","gain":0.5,"tap":"psp"})", 0.5f, -1.0f), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], 0.5f * tone * std::sqrt (2.0f), 0.003) && p[1] < 1e-4f, "PSP tap: follows the fader and the pan (hard left stays left)", juce::String (p[0], 4) + " / " + juce::String (p[1], 5));
    m.setPlan (parsePlan (tapPlan (R"({"bus":"bus9","gain":1,"pre":true})", 0.0f, 0.0f), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], tone, 0.003), "older shows: pre flag still means pre-fader", juce::String (p[0], 4));
}

void testStereoChannels()
{
    std::cout << "Stereo channels" << std::endl;
    const float tone = 0.125f;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    auto plan = tonePlan (1);
    auto* c1 = plan["channels"][0].getDynamicObject();
    c1->setProperty ("stereo", true);
    m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
    auto p = render (m, 100);
    check (near (p[0], tone, 0.003) && near (p[1], tone, 0.003), "stereo channel at centre: unity on both sides (balance, no pan law)", juce::String (p[0], 4) + " / " + juce::String (p[1], 4));
    c1->setProperty ("pan", -1.0);
    m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], tone, 0.003) && p[1] < 1e-4f, "balance hard left: left side unchanged, right side off", juce::String (p[0], 4) + " / " + juce::String (p[1], 5));
    c1->setProperty ("pan", 0.0);
    c1->setProperty ("main", 0);
    c1->setProperty ("sends", juce::JSON::parse (R"([{"bus":"bus9","gain":1,"tap":"pre"}])"));
    plan["buses"].getArray()->add (juce::JSON::parse (R"({"id":"bus9","out":1,"to":"main","inserts":[]})"));
    m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], tone, 0.003) && near (p[1], tone, 0.003), "stereo send: left to left, right to right", juce::String (p[0], 4) + " / " + juce::String (p[1], 4));
}

void testRouting()
{
    std::cout << "Routing (64 buses)" << std::endl;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    m.setPlan (parsePlan (routedPlan (1, R"([{"id":"bus9","out":1,"to":"main","inserts":[]}])"), kSr, nullptr, nullptr));
    auto p = render (m, 100);
    check (near (p[0], kToneCentre, 0.003) && near (p[1], kToneCentre, 0.003),
           "channel -> group bus -> Main LR arrives at the same level as going direct", juce::String (p[0], 4));

    m.setPlan (parsePlan (routedPlan (1, R"([{"id":"bus9","out":1,"to":"bus10","inserts":[]},{"id":"bus10","out":0.5,"to":"main","inserts":[]}])"), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], 0.5 * kToneCentre, 0.003), "bus -> bus -> Main LR (Drums -> Band -> Main), each fader applies", juce::String (p[0], 4));

    m.setPlan (parsePlan (routedPlan (1, R"([{"id":"bus9","out":1,"to":"","inserts":[]}])"), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (p[0] < 1e-4f, "a channel assigned only to an unrouted bus is not in Main LR", juce::String (p[0], 6));

    // a loop (bus9 -> bus10 -> bus9) is broken instead of hanging or feeding back
    auto loop = routedPlan (1, R"([{"id":"bus9","out":1,"to":"bus10","inserts":[]},{"id":"bus10","out":1,"to":"bus9","inserts":[]}])");
    loop.getDynamicObject()->setProperty ("busOrder", juce::JSON::parse (R"(["bus9","bus10"])"));
    m.setPlan (parsePlan (loop, kSr, nullptr, nullptr));
    p = render (m, 200);
    check (std::isfinite (p[0]) && p[0] < 1e-4f, "routing loops are cut (no feedback)", juce::String (p[0], 6));

    // bus sends (Lead Vocal bus -> Vocal Verb): post follows the bus fader, pre ignores it
    const auto sendPlan = [] (const char* busesJson) {
        auto plan = routedPlan (1, busesJson);
        plan.getDynamicObject()->setProperty ("busOrder", juce::JSON::parse (R"(["bus9","bus10"])"));
        return plan;
    };
    m.setPlan (parsePlan (sendPlan (R"([{"id":"bus9","out":0.5,"to":"main","inserts":[],"sends":[{"bus":"bus10","gain":0.5,"pre":false}]},{"id":"bus10","out":1,"to":"main","inserts":[]}])"), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], 0.75 * kToneCentre, 0.003), "bus post send: bus fader x send level, added to the bus's own path", juce::String (p[0], 4));
    m.setPlan (parsePlan (sendPlan (R"([{"id":"bus9","out":0,"to":"main","inserts":[],"sends":[{"bus":"bus10","gain":1,"pre":true}]},{"id":"bus10","out":1,"to":"main","inserts":[]}])"), kSr, nullptr, nullptr));
    p = render (m, 100);
    check (near (p[0], kToneCentre, 0.003), "bus pre send: reaches the target with the bus fader down", juce::String (p[0], 4));
    m.setPlan (parsePlan (sendPlan (R"([{"id":"bus9","out":1,"to":"bus10","inserts":[]},{"id":"bus10","out":1,"to":"main","inserts":[],"sends":[{"bus":"bus9","gain":1,"pre":false}]}])"), kSr, nullptr, nullptr));
    p = render (m, 200);
    check (std::isfinite (p[0]) && near (p[0], kToneCentre, 0.003), "a send back up the chain is dropped (no feedback)", juce::String (p[0], 4));
}

/** Write a test WAV: `seconds` of a constant `value` (easy to check after mixing). */
juce::File writeTestWav (const juce::File& f, double sr, double seconds, float value, int channels = 1)
{
    f.deleteFile();
    juce::WavAudioFormat wav;
    std::unique_ptr<juce::OutputStream> os = std::make_unique<juce::FileOutputStream> (f);
    std::unique_ptr<juce::AudioFormatWriter> w (wav.createWriterFor (os.get(), sr, (unsigned) channels, 24, {}, 0));
    if (w) os.release();
    juce::AudioBuffer<float> b (channels, (int) (sr * seconds));
    for (int c = 0; c < channels; ++c) juce::FloatVectorOperations::fill (b.getWritePointer (c), value, b.getNumSamples());
    if (w) w->writeFromAudioSampleBuffer (b, 0, b.getNumSamples());
    return f;
}

/** Main L output, sample by sample, for `blocks` blocks. */
std::vector<float> renderMainL (Mixer& m, int blocks)
{
    juce::AudioBuffer<float> out (4, kBlock);
    std::vector<float> l;
    for (int b = 0; b < blocks; ++b)
    {
        m.process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
        l.insert (l.end(), out.getReadPointer (0), out.getReadPointer (0) + kBlock);
    }
    return l;
}

void testVirtualSoundcheck()
{
    std::cout << "Virtual soundcheck (native playback + recording)" << std::endl;
    const auto dir = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("merge-selftest-vsc");
    dir.deleteRecursively();
    dir.createDirectory();
    Multitrack mt;
    mt.setReadTimeout (2000); // offline rendering runs faster than the disk thread: let reads wait
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);

    // a clip of DC 0.5 placed at 0.5 s on channel 1 (playback mode)
    auto play = [&] (const juce::File& f, int channels, double start) {
        auto plan = tonePlan (0);
        auto* c1 = plan["channels"][0].getDynamicObject();
        c1->setProperty ("playback", true);
        c1->setProperty ("clips", juce::JSON::parse ("[{\"file\":" + juce::JSON::toString (f.getFullPathName()) + ",\"start\":" + juce::String (start)
                                                     + ",\"offset\":0,\"duration\":1}]"));
        c1->setProperty ("src", juce::JSON::parse (R"({"kind":"none"})"));
        auto p = parsePlan (plan, kSr, nullptr, nullptr);
        for (auto& clip : p->channels[0].clips) clip.src = mt.open (clip.file);
        const bool opened = p->channels[0].clips.size() == 1 && p->channels[0].clips[0].src != nullptr;
        m.setPlan (std::move (p));
        m.setTransport (true, 0);
        return opened;
    };
    auto firstSound = [] (const std::vector<float>& l) {
        for (size_t i = 0; i < l.size(); ++i) if (std::abs (l[i]) > 1e-6f) return (int) i;
        return -1;
    };
    const float centre = 0.5f * std::sqrt (0.5f); // DC 0.5 through an equal-power centre pan

    check (play (writeTestWav (dir.getChildFile ("dc48.wav"), kSr, 1.0, 0.5f), 1, 0.5), "a playback clip's file opens");
    auto l = renderMainL (m, (int) (2.0 * kSr / kBlock));
    check (firstSound (l) == (int) (0.5 * kSr), "playback starts on the exact sample the clip is placed at", juce::String (firstSound (l)));
    check (near (l[(size_t) (1.0 * kSr)], centre, 0.002), "playback level: the file through the channel at unity", juce::String (l[(size_t) (1.0 * kSr)], 4));
    check (std::abs (l[(size_t) (1.6 * kSr)]) < 1e-3f, "the clip ends after its duration", juce::String (l[(size_t) (1.6 * kSr)], 5));
    check (near ((double) m.transportPosition(), (double) l.size(), 0.5), "transport position counts the samples played");

    m.setTransport (false);
    renderMainL (m, 4);
    m.setTransport (true, (juce::int64) (0.75 * kSr));
    l = renderMainL (m, 40);
    check (near (l[(size_t) (0.1 * kSr)], centre, 0.002), "seeking into a clip plays from there", juce::String (l[(size_t) (0.1 * kSr)], 4));

    // loop: 100..1100 samples; 3000 samples from 0 end 900 samples into the third pass
    m.setTransport (false, 0);
    renderMainL (m, 1);
    m.setLoop (true, 100, 1100);
    m.setTransport (true, 0);
    {
        juce::AudioBuffer<float> out (4, 1000);
        for (int b = 0; b < 3; ++b) m.process (nullptr, 0, out.getArrayOfWritePointers(), 4, 1000);
    }
    check (m.transportPosition() == 1000, "loop playback jumps back on the exact loop-end sample", juce::String (m.transportPosition()));
    // a jump past the loop end plays on from there (a tiny loop at the start must not trap the playhead)
    m.setTransport (true, 5000);
    {
        juce::AudioBuffer<float> out (4, 1000);
        m.process (nullptr, 0, out.getArrayOfWritePointers(), 4, 1000);
    }
    check (m.transportPosition() == 6000, "with loop on, a jump past the loop end plays on from there", juce::String (m.transportPosition()));
    m.setLoop (false, 0, 0);

    play (writeTestWav (dir.getChildFile ("dc24.wav"), 24000, 1.0, 0.5f), 1, 0.25);
    l = renderMainL (m, (int) (1.5 * kSr / kBlock));
    check (firstSound (l) == (int) (0.25 * kSr) && near (l[(size_t) (1.0 * kSr)], centre, 0.002) && std::abs (l[(size_t) (1.3 * kSr)]) < 1e-3f,
           "a 24 kHz file plays at the right time and length on a 48 kHz engine", juce::String (firstSound (l)));

    // a 44.1 kHz file of a 5 kHz sine on a 48 kHz engine: how close to the ideal sine does it play?
    {
        const double fileSr = 44100, f0 = 5000;
        const auto wavFile = dir.getChildFile ("sine441.wav");
        wavFile.deleteFile();
        {
            juce::WavAudioFormat wav;
            std::unique_ptr<juce::OutputStream> os = std::make_unique<juce::FileOutputStream> (wavFile);
            std::unique_ptr<juce::AudioFormatWriter> w (wav.createWriterFor (os.get(), fileSr, 1, 32, {}, 0));
            if (w) os.release();
            juce::AudioBuffer<float> b (1, (int) fileSr);
            for (int i = 0; i < b.getNumSamples(); ++i) b.setSample (0, i, 0.5f * (float) std::sin (2 * juce::MathConstants<double>::pi * f0 * i / fileSr));
            if (w) w->writeFromAudioSampleBuffer (b, 0, b.getNumSamples());
        }
        play (wavFile, 1, 0.0);
        l = renderMainL (m, (int) (0.8 * kSr / kBlock));
        double err = 0, sig = 0;
        for (int i = (int) (0.2 * kSr); i < (int) (0.7 * kSr); ++i)
        {
            const double ideal = centre * std::sin (2 * juce::MathConstants<double>::pi * f0 * i / kSr);
            err += (l[(size_t) i] - ideal) * (l[(size_t) i] - ideal);
            sig += ideal * ideal;
        }
        const double db = 10 * std::log10 (err / juce::jmax (1e-20, sig));
        check (db < -70, "a 44.1 kHz file plays cleanly on a 48 kHz engine (resampling error)", juce::String (db, 1) + " dB");
    }

    // recording: channel 1 plays a tone (source, before gain), recorded to its own file
    {
        auto plan = tonePlan (1);
        plan["channels"][0].getDynamicObject()->setProperty ("gain", 0.5); // gain is after the recording point
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        m.setTransport (false, 4800);
        renderMainL (m, 2);
        auto session = mt.createSession (dir.getChildFile ("take"), { { 0, "Tone", 1 } }, true, kSr, kNumChannels);
        check (session != nullptr && session->channel[0] != nullptr && session->program != nullptr, "a recording session creates its files");
        const auto file = session ? session->channelFile[0] : juce::String();
        m.startRecording (std::move (session));
        renderMainL (m, 10);                  // stopped: nothing is recorded yet
        m.setTransport (true);
        renderMainL (m, 100);
        auto done = m.stopRecording();
        const auto written = done ? done->samplesWritten.load() : 0;
        const auto startAt = done ? done->startSample.load() : -1;
        done.reset(); // closes the files
        check (written == 100 * kBlock && startAt == 4800, "recording covers exactly the rolling blocks, from the transport position",
               juce::String (written) + " samples from " + juce::String (startAt));
        std::unique_ptr<juce::AudioFormatReader> r (mt.formats.createReaderFor (juce::File (file)));
        bool same = r != nullptr && r->lengthInSamples == 100 * kBlock;
        if (same)
        {
            juce::AudioBuffer<float> b (1, (int) r->lengthInSamples);
            r->read (&b, 0, b.getNumSamples(), 0, true, false);
            // the tone source before gain: 0.125 amplitude, 1 kHz (24-bit, so within 1e-5)
            same = near (b.getMagnitude (0, 0, b.getNumSamples()), 0.125, 0.001);
        }
        check (same, "the recorded file holds the channel's source before gain", file);
        std::unique_ptr<juce::AudioFormatReader> pg (mt.formats.createReaderFor (dir.getChildFile ("take").getChildFile ("PGM (Main LR).wav")));
        check (pg != nullptr && pg->numChannels == 2 && pg->lengthInSamples == 100 * kBlock, "the programme is recorded in stereo alongside");
    }
    dir.deleteRecursively();
}

/** Integrated loudness keeps counting past an hour (a 75-minute programme, louder after 30 min). */
void testLoudnessLong()
{
    std::cout << "Loudness over a long programme" << std::endl;
    const double fs = 8000; // low rate: 75 minutes of audio runs in well under a second
    LoudnessMeter lm;
    lm.prepare (fs);
    std::vector<float> l (800), r (800);
    double phase = 0;
    auto run = [&] (double minutes, float amp) {
        const int blocks = (int) (minutes * 60 * fs / 800);
        for (int b = 0; b < blocks; ++b)
        {
            for (int i = 0; i < 800; ++i)
            {
                phase += 1000.0 / fs;
                l[(size_t) i] = r[(size_t) i] = amp * (float) std::sin (phase * juce::MathConstants<double>::twoPi);
            }
            lm.process (l.data(), r.data(), 800);
        }
    };
    run (30, 0.1f);
    const double a = lm.momentary.load();
    run (45, 0.2f);
    const double b = lm.momentary.load();
    // both parts are within 10 LU of each other, so everything passes the gates
    const double expected = 10 * std::log10 ((30 * std::pow (10.0, a / 10) + 45 * std::pow (10.0, b / 10)) / 75);
    check (near (lm.integrated.load(), expected, 0.05), "integrated loudness still updates after 60 minutes",
           juce::String (lm.integrated.load(), 2) + " vs " + juce::String (expected, 2) + " LUFS");
    lm.reset();
    run (1, 0.1f);
    check (near (lm.integrated.load(), a, 0.05), "reset starts a new integration", juce::String (lm.integrated.load(), 2));
}

float dbOf (float g) { return juce::Decibels::gainToDecibels (g, -120.0f); }

void testCrashAttribution()
{
    std::cout << "crash attribution" << std::endl;
   #if ! JUCE_WINDOWS
    const auto f = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("merge-crash-test.txt");
    f.deleteFile();
    // a child process "crashes inside a plugin"; the parent reads what it left behind
    const pid_t pid = fork();
    if (pid == 0)
    {
        crash::install (f);
        static crash::Tag t;
        t.set ("render", "ins_test1", "Bad Plugin");
        const crash::Scope blame (&t);
        ::raise (SIGSEGV);
        _exit (0);
    }
    int status = 0;
    waitpid (pid, &status, 0);
    check (WIFSIGNALED (status) && WTERMSIG (status) == SIGSEGV, "the crash still ends the process (system crash report intact)");
    const auto r = crash::takeReport (f);
    check (r && r->slotId == "ins_test1" && r->name == "Bad Plugin" && r->kind == "render", "names the plugin it crashed in",
           r ? r->kind + " " + r->slotId + " " + r->name : juce::String ("no report"));
    check (! f.existsAsFile(), "the report is used once");
    // a crash outside any plugin blames nothing
    const pid_t pid2 = fork();
    if (pid2 == 0) { crash::install (f); ::raise (SIGSEGV); _exit (0); }
    waitpid (pid2, &status, 0);
    check (! crash::takeReport (f), "a crash outside plugins blames none");
   #endif
}

void testNetworkMidi()
{
    std::cout << "network MIDI (RTP-MIDI)" << std::endl;
    using Bytes = std::vector<uint8_t>;
    // the MIDI list parser: running status, delta times, sysex whole and in segments
    {
        std::vector<Bytes> got;
        Bytes sx;
        auto out = [&] (const Bytes& m) { got.push_back (m); };
        const Bytes list { 0x0A, 0x90, 0x3C, 0x64, 0x00, 0x3E, 0x50, 0x00, 0xE0, 0x00, 0x40 }; // note, running-status note, pitchbend
        RtpMidiSession::parseMidiList (list.data(), (int) list.size(), sx, out);
        check (got.size() == 3 && got[1] == Bytes ({ 0x90, 0x3E, 0x50 }) && got[2] == Bytes ({ 0xE0, 0x00, 0x40 }), "parses a MIDI list (running status, delta times)",
               juce::String ((int) got.size()) + " messages");
        got.clear();
        const Bytes seg1 { 0x04, 0xF0, 0x00, 0x66, 0xF0 }, seg2 { 0x04, 0xF7, 0x14, 0x12, 0xF7 };
        RtpMidiSession::parseMidiList (seg1.data(), (int) seg1.size(), sx, out);
        RtpMidiSession::parseMidiList (seg2.data(), (int) seg2.size(), sx, out);
        check (got.size() == 1 && got[0] == Bytes ({ 0xF0, 0x00, 0x66, 0x14, 0x12, 0xF7 }), "joins a sysex sent in segments");
    }
    // two sessions on this computer: one invites the other, then MIDI both ways
    RtpMidiSession a ("Merge test A"), b ("Surface test B");
    if (! a.start (21004) || ! b.start (21104)) { check (false, "RTP-MIDI sessions bind their UDP ports"); return; }
    std::mutex mx;
    std::vector<Bytes> atA, atB;
    a.onMidi = [&] (const Bytes& m) { std::lock_guard<std::mutex> g (mx); atA.push_back (m); };
    b.onMidi = [&] (const Bytes& m) { std::lock_guard<std::mutex> g (mx); atB.push_back (m); };
    b.invite ("127.0.0.1", a.getPort());
    for (int i = 0; i < 300 && (a.numConnected() == 0 || b.numConnected() == 0); ++i) juce::Thread::sleep (10);
    check (a.numConnected() == 1 && b.numConnected() == 1, "a device invites Merge: both ends in session");
    check (! a.peers().empty() && a.peers()[0].name == "Surface test B", "Merge knows the device by name", a.peers().empty() ? juce::String() : a.peers()[0].name);
    // a fader move and a button from the "surface"
    b.send ({ { 0xE0, 0x10, 0x60 }, { 0x90, 0x10, 0x7F } });
    Bytes lcd { 0xF0, 0x00, 0x00, 0x66, 0x14, 0x12, 0x00 };
    for (int i = 0; i < 56; ++i) lcd.push_back ((uint8_t) ('A' + i % 26));
    lcd.push_back (0xF7);
    a.send ({ lcd, { 0xD0, 0x0C } }); // scribble strip text + a meter, to the surface
    for (int i = 0; i < 200; ++i) { { std::lock_guard<std::mutex> g (mx); if (atA.size() >= 2 && atB.size() >= 2) break; } juce::Thread::sleep (10); }
    {
        std::lock_guard<std::mutex> g (mx);
        check (atA.size() == 2 && atA[0] == Bytes ({ 0xE0, 0x10, 0x60 }) && atA[1] == Bytes ({ 0x90, 0x10, 0x7F }), "MIDI from the device arrives, in order", juce::String ((int) atA.size()));
        check (atB.size() == 2 && atB[0] == lcd && atB[1] == Bytes ({ 0xD0, 0x0C }), "MIDI to the device (64-byte sysex) arrives intact", juce::String ((int) atB.size()));
    }
    // clock sync keeps the session alive; leaving ends it on both sides
    juce::Thread::sleep (1700);
    check (a.numConnected() == 1 && b.numConnected() == 1, "session stays up through clock sync");
    b.stop();
    for (int i = 0; i < 100 && a.numConnected() > 0; ++i) juce::Thread::sleep (10);
    check (a.numConnected() == 0, "the device leaving ends the session");
    // an invitation nobody answers gives up without hanging
    a.invite ("127.0.0.1", 21204);
    check (a.peers().size() == 1 && ! a.peers()[0].connected, "an unanswered invitation is pending, not connected");
}

void testTruePeak()
{
    std::cout << "True-peak metering" << std::endl;
    // fs/4 sine at 45 deg phase: every sample is +-0.707 (-3 dBFS) but the waveform peaks at 1.0 (0 dBTP)
    auto isp = [] (int i, float amp) { return amp * (float) std::sin (juce::MathConstants<double>::halfPi * i + juce::MathConstants<double>::pi / 4); };
    TruePeakDetector det;
    float samplePeak = 0, tp = 0;
    for (int i = 0; i < 4000; ++i)
    {
        const float x = isp (i, 1.0f);
        const float t = det.process (x);
        if (i > 100) { samplePeak = juce::jmax (samplePeak, std::abs (x)); tp = juce::jmax (tp, t); }
    }
    check (near (dbOf (samplePeak), -3.01, 0.05) && near (dbOf (tp), 0.0, 0.3), "detector finds inter-sample peak a sample meter misses",
           "sample " + juce::String (dbOf (samplePeak), 2) + " dBFS, true " + juce::String (dbOf (tp), 2) + " dBTP");

    // in the mixer: the program true-peak meter reads the final output, and nothing limits it
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    auto plan = tonePlan (1);
    plan["channels"][0].getDynamicObject()->setProperty ("gain", 16.0); // tone -18 dBFS +24 dB -> ~+3 dBFS
    m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
    auto p = render (m, 300);
    const float meterTp = m.mainTruePeak[0].exchange (0);
    check (dbOf (p[0]) > 2.5f, "program is not limited by the engine (left to master-bus plugins)", juce::String (dbOf (p[0]), 2) + " dBFS");
    check (dbOf (meterTp) >= dbOf (p[0]) - 0.05f && dbOf (meterTp) < dbOf (p[0]) + 0.5f, "program true-peak meter reads the final output",
           juce::String (dbOf (meterTp), 2) + " dBTP vs sample peak " + juce::String (dbOf (p[0]), 2));
}

void testPluginHosting (const juce::String& pluginPath)
{
    std::cout << "VST3 hosting" << std::endl;
    if (pluginPath.isEmpty() || ! juce::File (pluginPath).exists())
    {
        check (false, "test plugin path given (--plugin)", pluginPath);
        return;
    }
    Engine e;
    std::vector<juce::var> sent;
    e.extraSink = [&] (const juce::var& v) { sent.push_back (v); };
    e.mixer().prepare (kSr, kBlock, 0, 4);
    e.host().setAudioConfig (kSr, kBlock);

    // a folder scan must finish and report the list (it used to hang after the last plugin)
    {
        // a plugin that never finishes loading must not freeze the app or stop the scan.
        // A copy without moduleinfo.json, so the scan has to load the plugin (like older plugins).
        setEnv ("MERGE_TEST_PLUGIN_HANG", "1");
        setEnv ("MERGE_SCAN_TIMEOUT_MS", "3000");
        const auto dir = juce::File::getSpecialLocation (juce::File::tempDirectory).getChildFile ("merge-hang-test");
        dir.deleteRecursively();
        dir.createDirectory();
        const auto copy = dir.getChildFile (juce::File (pluginPath).getFileName());
        juce::File (pluginPath).copyDirectoryTo (copy);
        for (auto& f : copy.findChildFiles (juce::File::findFiles, true, "moduleinfo.json")) f.deleteFile();
        // one scan of the hanging plugin: how long it took, how long starting took, the longest pause
        struct ScanRun { double secs; juce::uint32 startMs, longestGap, gapAt; bool finished; };
        auto runScan = [&] {
            pump (50); // anything already queued for the message thread runs first (not part of the scan)
            const auto t0 = juce::Time::getMillisecondCounter();
            e.host().startScanIn (juce::FileSearchPath (dir.getFullPathName()), true);
            // starting lists the plugin files and launches the helper; the loading happens over there
            const auto startMs = juce::Time::getMillisecondCounter() - t0;
            juce::uint32 longestGap = 0, last = juce::Time::getMillisecondCounter(), gapAt = 0;
            for (int i = 0; i < 1500 && e.host().isScanning(); ++i)
            {
                pump (20);
                const auto now = juce::Time::getMillisecondCounter();
                if (now - last > longestGap) { longestGap = now - last; gapAt = last - t0; }
                last = now;
            }
            return ScanRun { (juce::Time::getMillisecondCounter() - t0) / 1000.0, startMs, longestGap, gapAt, ! e.host().isScanning() };
        };
        auto r = runScan();
        // a shared CI machine can stall a whole second once (seen at the start of a scan, outside any
        // of Merge's steps: none logged slow). Loading plugins on this thread would freeze it for the
        // full 3 s hang every time, so a second run tells the two apart
        if (r.longestGap >= 1000)
        {
            std::cout << "  (a " << (int) r.longestGap << " ms pause " << (int) r.gapAt << " ms into the scan: scanning again to see if it repeats)" << std::endl;
            r = runScan();
        }
        setEnv ("MERGE_TEST_PLUGIN_HANG", nullptr);
        setEnv ("MERGE_SCAN_TIMEOUT_MS", nullptr);
        check (r.finished && r.secs < 15, "scan finishes even when a plugin hangs while loading", juce::String (r.secs, 1) + " s");
        check (r.startMs < 3000, "starting a scan is quick (lists files, launches the helper)", juce::String ((int) r.startMs) + " ms");
        check (r.longestGap < 1000, "the app stays responsive during the scan (plugins load in a helper process)",
               "longest pause " + juce::String ((int) r.longestGap) + " ms, " + juce::String ((int) r.gapAt) + " ms into the scan");
        check (e.host().getKnownList().getBlacklistedFiles().contains (copy.getFullPathName()), "the hanging plugin is skipped and listed");
        dir.deleteRecursively();
    }
    e.host().startScanIn (juce::FileSearchPath (juce::File (pluginPath).getParentDirectory().getFullPathName()), true);
    for (int i = 0; i < 1500 && e.host().isScanning(); ++i) pump (20); // each file is scanned in a helper process
    bool listed = false;
    for (auto& v : sent) listed = listed || (v["type"] == "plugins" && ! (bool) v["scanning"]);
    check (! e.host().isScanning() && listed, "plugin folder scan finishes and reports the list");
    check (e.host().scanFile (pluginPath), "scan finds the VST3");
    juce::String pluginId;
    const auto plugins = e.host().describePlugins();
    if (auto* list = plugins.getArray())
        for (auto& d : *list)
            if (d["name"].toString() == "Merge Test Gain") pluginId = d["id"].toString();
    check (pluginId.startsWith ("vst3:"), "plugin listed with a vst3: id", pluginId);

    auto planMsg = [] (const juce::var& plan) {
        auto* o = new juce::DynamicObject();
        o->setProperty ("type", "plan");
        o->setProperty ("plan", plan);
        return juce::JSON::toString (juce::var (o));
    };
    const juce::String ins = "[{\"id\":\"slot1\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]";
    e.handleMessage (0, planMsg (tonePlan (2, ins)));
    bool sawLoading = false;
    for (auto& v : sent) sawLoading = sawLoading || v["type"] == "insert.loading";
    check (sawLoading, "plugin loads asynchronously (licence checks can't stall the engine)");
    for (int i = 0; i < 200 && e.host().numLoading() > 0; ++i) pump (10);

    juce::var ready;
    for (auto& v : sent) if (v["type"] == "insert.ready") ready = v;
    check (ready["slotId"] == "slot1", "insert.ready reported for the slot");
    check ((int) ready["latency"] == 64, "plugin latency reported", ready["latency"].toString());
    check (ready["format"].toString() == "VST3" && ready["vendor"].toString().isNotEmpty(), "plugin vendor and format reported (which plugin map applies)",
           ready["vendor"].toString() + " / " + ready["format"].toString() + " " + ready["version"].toString());
    juce::String gainId; // VST3 parameter ids are numeric; find it by name like the UI does
    if (auto* params = ready["params"].getArray())
        for (auto& prm : *params)
            if (prm["name"].toString() == "Gain") gainId = prm["id"].toString();
    check (gainId.isNotEmpty(), "plugin parameters described", "gain id " + gainId);

    // two identical tones, one through a 64-sample-latency plugin: PDC must keep them in phase
    auto p = render (e.mixer(), 150);
    check (near (p[0], 2 * kToneCentre, 0.006), "plugin delay compensation keeps channels in phase", juce::String (p[0], 4) + " (uncompensated would be ~" + juce::String (kToneCentre, 3) + ")");
    check (e.mixer().pdcSamples.load() == 64, "PDC amount = plugin latency");

    // +6 dB on the plugin's gain parameter (range -24..+24 dB)
    e.handleMessage (0, "{\"type\":\"insert.param\",\"slotId\":\"slot1\",\"id\":\"" + gainId + "\",\"value\":0.625}");
    p = render (e.mixer(), 150);
    const float expected = kToneCentre * (1.0f + juce::Decibels::decibelsToGain (6.0f));
    check (near (p[0], expected, 0.01), "parameter change from the UI is audible", juce::String (p[0], 4) + " vs " + juce::String (expected, 4));

    const auto saved = e.host().getState ("slot1");
    e.handleMessage (0, "{\"type\":\"insert.param\",\"slotId\":\"slot1\",\"id\":\"" + gainId + "\",\"value\":0.5}");
    e.handleMessage (0, "{\"type\":\"insert.setState\",\"slotId\":\"slot1\",\"state\":\"" + saved + "\"}");
    auto ins1 = e.host().find ("slot1");
    const int gi = ins1 ? ins1->findParam (gainId) : -1;
    check (gi >= 0 && near (ins1->plugin().getParameters()[gi]->getValue(), 0.625, 0.001), "plugin state save / restore round-trips");

    // sequential loading (like Logic): one plugin at a time, Main LR first, and saved settings
    // that arrive while a plugin is queued are applied before it processes any audio
    {
        auto plan = tonePlan (2, "[{\"id\":\"seqC\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]");
        plan["main"].getDynamicObject()->setProperty ("inserts", juce::JSON::parse ("[{\"id\":\"seqM\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]"));
        plan["channels"][1].getDynamicObject()->setProperty ("inserts", juce::JSON::parse ("[{\"id\":\"seqD\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]"));
        sent.clear();
        e.handleMessage (0, planMsg (plan));
        e.handleMessage (0, "{\"type\":\"insert.setState\",\"slotId\":\"seqD\",\"state\":\"" + saved + "\"}");
        int maxAtOnce = 0;
        for (int i = 0; i < 400 && (e.host().numLoading() > 0); ++i)
        {
            int live = 0; // started but not ready: at most one
            juce::StringArray started, done;
            for (auto& v : sent)
            {
                if (v["type"] == "plugins.progress" && ! (bool) v["finished"]) started.add (v["name"].toString() + juce::String ((int) v["done"]));
                if (v["type"] == "insert.ready") done.add (v["slotId"].toString());
            }
            live = started.size() - done.size();
            maxAtOnce = juce::jmax (maxAtOnce, live);
            pump (5);
        }
        juce::StringArray order;
        juce::var readyD;
        bool finished = false;
        for (auto& v : sent)
        {
            if (v["type"] == "insert.ready") order.add (v["slotId"].toString());
            if (v["type"] == "insert.ready" && v["slotId"] == "seqD") readyD = v;
            if (v["type"] == "plugins.progress" && (bool) v["finished"]) finished = true;
        }
        check (order.size() == 3 && order[0] == "seqM" && maxAtOnce <= 1 && finished, "plugins load one at a time, Main LR first", order.joinIntoString (","));
        auto insD = e.host().find ("seqD");
        const int gd = insD ? insD->findParam (gainId) : -1;
        check ((bool) readyD["stateApplied"] && gd >= 0 && near (insD->plugin().getParameters()[gd]->getValue(), 0.625, 0.001),
               "saved settings sent while queued are in place before the plugin plays");
        e.handleMessage (0, planMsg (tonePlan (2, ins)));
        for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("slot1")); ++i) pump (10);
    }


    // docking the plugin GUI into the app window's dock layer
    {
        juce::Component holder;
        holder.setSize (800, 400);
        check (! e.host().dock ("slot1"), "docking refused without an app window (headless)");
        e.host().getDockHolder = [&holder] { return &holder; };
        sent.clear();
        const bool docked = e.host().dock ("slot1");
        juce::var dmsg;
        for (auto& v : sent) if (v["type"] == "insert.docked") dmsg = v;
        check (docked && holder.getNumChildComponents() == 1 && (int) dmsg["width"] > 0 && dmsg["slotId"] == "slot1",
               "plugin GUI docks into the window and reports its size", dmsg["width"].toString() + "x" + dmsg["height"].toString());
        e.host().undock();
        check (holder.getNumChildComponents() == 0, "undock removes the plugin GUI");
        e.host().dock ("slot1");
        e.host().getDockHolder = nullptr;
        e.host().undock();
    }

    // bypass keeps latency so alignment holds
    const juce::String insBypassed = "[{\"id\":\"slot1\",\"pluginId\":\"" + pluginId + "\",\"bypass\":true}]";
    e.handleMessage (0, planMsg (tonePlan (2, insBypassed)));
    p = render (e.mixer(), 150);
    check (near (p[0], 2 * kToneCentre, 0.006), "bypassed plugin stays time-aligned", juce::String (p[0], 4));

    // removing a docked insert closes its docked GUI before the plugin goes away
    {
        juce::Component holder;
        e.host().getDockHolder = [&holder] { return &holder; };
        e.host().dock ("slot1");
        const auto noInserts = tonePlan (2);
        e.handleMessage (0, planMsg (noInserts));
        check (holder.getNumChildComponents() == 0, "removing a docked plugin closes its docked GUI first");
        e.host().getDockHolder = nullptr;
        e.handleMessage (0, planMsg (tonePlan (2, insBypassed)));
        for (int i = 0; i < 200 && e.host().numLoading() > 0; ++i) pump (10);
    }

    // removing the insert frees the instance once the audio thread has moved on
    std::weak_ptr<HostedInsert> weak = e.host().find ("slot1");
    ins1.reset();
    e.handleMessage (0, planMsg (tonePlan (2)));
    render (e.mixer(), 4);
    e.mixer().collectGarbage();
    check (weak.expired(), "removed plugin instance is destroyed");

    // a plugin on a bus: a channel through that bus stays in time with a channel going direct
    {
        auto plan = routedPlan (2, "[{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"inserts\":[{\"id\":\"slotB\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]}]");
        e.handleMessage (0, planMsg (plan));
        for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("slotB")); ++i) pump (10);
        auto pb = render (e.mixer(), 150);
        check (near (pb[0], 2 * kToneCentre, 0.006), "delay compensation covers plugins on buses (channel via bus vs direct stay in phase)",
               juce::String (pb[0], 4) + " vs " + juce::String (2 * kToneCentre, 4));
        e.handleMessage (0, planMsg (tonePlan (2)));
        render (e.mixer(), 4);
        e.mixer().collectGarbage();
    }

    // send taps inside the rack: two 64-sample plugins on ch1; a PRE tap after the first one and an
    // INPUT tap must stay in time with ch2 going straight to Main LR
    {
        const juce::String two = "[{\"id\":\"slotT1\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false},{\"id\":\"slotT2\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]";
        const float expected = 0.125f + kToneCentre; // mono unity send + ch2 at centre, in phase
        for (auto* send : { R"({"bus":"bus9","gain":1,"tap":"pre","after":1})", R"({"bus":"bus9","gain":1,"tap":"input"})" })
        {
            e.handleMessage (0, planMsg (tapPlan (send, 1.0f, 0.0f, two, 2)));
            for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("slotT2")); ++i) pump (10);
            auto pt = render (e.mixer(), 150);
            check (near (pt[0], expected, 0.008), juce::String (juce::String (send).contains ("input") ? "INPUT" : "PRE-after-plugin-1") + " tap stays in time with the rest of the mix",
                   juce::String (pt[0], 4) + " vs " + juce::String (expected, 4));
        }
        e.handleMessage (0, planMsg (tonePlan (2)));
        render (e.mixer(), 4);
        e.mixer().collectGarbage();
    }

    // missing plugin reports an error instead of failing the plan
    sent.clear();
    e.handleMessage (0, planMsg (tonePlan (1, R"([{"id":"slotX","pluginId":"vst3:not-installed","bypass":false}])")));
    pump (50);
    bool err = false;
    for (auto& v : sent) err = err || (v["type"] == "insert.error" && v["slotId"] == "slotX");
    check (err, "missing plugin reported as insert.error");
    p = render (e.mixer(), 50);
    check (p[0] > 0.05f, "channel still passes audio with a missing plugin");
    // several cores: 16 channels with a heavy plugin each render faster on several threads
    {
        // 2 ms per strip (32 ms of work per block, like a big show at a 2048-sample buffer): a shared CI
        // Mac can take several ms to wake a worker, which a lighter block can't show past
        setEnv ("MERGE_TEST_PLUGIN_BURN_US", "2000");
        juce::String chans;
        for (int i = 0; i < 32; ++i)
            chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (i < 16 ? "tone" : "none") << "\",\"freq\":440},\"gain\":1,\"inserts\":"
                  << (i < 16 ? "[{\"id\":\"burn" + juce::String (i) + "\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]" : juce::String ("[]"))
                  << ",\"pan\":0,\"post\":1,\"main\":1,\"sends\":[],\"cue\":0}";
        const auto plan = juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[],\"main\":{\"out\":1,\"inserts\":[]},"
                                             "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0}]}");
        e.handleMessage (0, planMsg (plan));
        for (int i = 0; i < 1000 && e.host().numLoading() > 0; ++i) pump (5);
        e.handleMessage (0, planMsg (plan)); // every instance in the plan
        pump (50);
        double calmestWake = 1e9; // the best worker wake-up seen across the multi-thread runs (ms)
        auto timeBlocks = [&] (int threads) {
            e.mixer().setThreads (threads);
            e.mixer().prepare (kSr, kBlock, 0, 4);
            e.handleMessage (0, planMsg (plan));
            pump (20);
            juce::AudioBuffer<float> out (4, kBlock);
            for (int b = 0; b < 5; ++b) e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock); // warm up
            e.mixer().takeStripsPerThread();
            e.mixer().takeWorstWakeMs();
            const auto t0 = juce::Time::getHighResolutionTicks();
            for (int b = 0; b < 15; ++b) e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
            const double ms = juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - t0) * 1000.0 / 15.0;
            if (threads > 1)
            {
                juce::StringArray per;
                for (int x : e.mixer().takeStripsPerThread()) per.add (juce::String (x));
                const double wake = e.mixer().takeWorstWakeMs();
                calmestWake = juce::jmin (calmestWake, wake);
                std::cout << "  (" << threads << " threads: strips per thread " << per.joinIntoString ("/") << ", slowest worker wake-up "
                          << juce::String (wake, 2) << " ms)" << std::endl;
            }
            return ms;
        };
        const int cores = juce::jlimit (1, 4, juce::SystemStats::getNumCpus());
        // best of three each: a shared CI machine can be busy for a moment, the best run shows what the code does
        const double serial = juce::jmin (timeBlocks (1), timeBlocks (1), timeBlocks (1));
        const double parallel = juce::jmin (timeBlocks (cores), timeBlocks (cores), timeBlocks (cores));
        e.mixer().setThreads (1);
        e.mixer().prepare (kSr, kBlock, 0, 4);
        setEnv ("MERGE_TEST_PLUGIN_BURN_US", nullptr);
        const juce::String detail = juce::String (serial, 2) + " ms per block on 1 thread, " + juce::String (parallel, 2) + " ms on " + juce::String (cores);

        // a plugin that stalls on a worker must not freeze the console (the stall guard).
        // The test plugin recognises Merge's workers by OS thread name (macOS / Linux).
       #if JUCE_MAC || JUCE_LINUX
        if (cores >= 2)
        {
            setEnv ("MERGE_TEST_PLUGIN_BURN_US", nullptr);
            setEnv ("MERGE_TEST_PLUGIN_STALL_MS", "1500");
            e.mixer().setThreads (cores);
            e.mixer().prepare (kSr, kBlock, 0, 4);
            e.handleMessage (0, planMsg (plan));
            pump (20);
            juce::AudioBuffer<float> out (4, kBlock);
            double worstMs = 0;
            float level = 0;
            int stalled = -1;
            juce::String stalledName;
            for (int b = 0; b < 60; ++b)
            {
                const auto t0 = juce::Time::getHighResolutionTicks();
                e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                worstMs = juce::jmax (worstMs, juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - t0) * 1000.0);
                if (b > 40) level = juce::jmax (level, out.getMagnitude (0, 0, kBlock));
                if (const int st = e.mixer().takeStalledStrip(); st >= 0)
                {
                    stalled = st;
                    stalledName = crash::nameOf (e.mixer().stalledTag.text[0] ? &e.mixer().stalledTag : nullptr);
                }
            }
            check (worstMs < 700 && stalled >= 0 && e.mixer().parallelSwitchedOff() && level > 0.01f,
                   "a plugin stalling on a worker can't freeze the mix (channel left out, back to one thread)",
                   "longest block " + juce::String (worstMs, 0) + " ms, stalled channel " + juce::String (stalled + 1) + ", level " + juce::String (level, 3));
            check (stalledName.containsIgnoreCase ("Test Gain"), "the stall alert names the plugin that stalled", "\"" + stalledName + "\"");
            pump (1700); // the stalled plugin returns
            for (int b = 0; b < 10; ++b) e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
            check (e.mixer().stuckStrips.load() == 0, "the stalled channel plays again once its plugin returns");
            setEnv ("MERGE_TEST_PLUGIN_STALL_MS", nullptr);
            e.mixer().setThreads (1);
            e.mixer().prepare (kSr, kBlock, 0, 4);
        }
       #endif
        // a shared CI machine can be so busy that its threads take longer to wake than the whole block
        // (seen: 12-40 ms on a 3-core Mac runner): then it measures the machine, not the mixer
        if (cores >= 2 && parallel >= serial / 1.3 && calmestWake > 8.0)
            std::cout << "  INCONCLUSIVE  plugin racks on several cores: workers took " << juce::String (calmestWake, 1)
                      << " ms or more to wake on this machine (" << detail << ")" << std::endl;
        else if (cores >= 2)
            check (parallel < serial / 1.3, "plugin racks run on several cores (16 heavy channels render faster)", detail);
        else
            std::cout << "  (one CPU: " << detail << ")" << std::endl;

        // buses too: 16 channels each into its own bus, each bus with a heavy plugin, and the
        // buses that don't feed each other run at once; the output must match one thread exactly
        {
            setEnv ("MERGE_TEST_PLUGIN_BURN_US", "2000");
            juce::String bchans, bbuses;
            for (int i = 0; i < 16; ++i)
            {
                bchans << (i ? "," : "") << "{\"src\":{\"kind\":\"tone\",\"freq\":" << (200 + 30 * i) << "},\"gain\":0.5,\"inserts\":[],"
                       << "\"pan\":0,\"post\":1,\"main\":0,\"sends\":[{\"bus\":\"bus" << (i + 1) << "\",\"gain\":1,\"tap\":\"post\"}],\"cue\":0}";
                // bus 16 collects buses 9..15, so the buses run in two levels
                const juce::String to = (i >= 8 && i < 15) ? "bus16" : "main";
                bbuses << (i ? "," : "") << "{\"id\":\"bus" << (i + 1) << "\",\"out\":0.8,\"to\":\"" << to << "\",\"inserts\":[{\"id\":\"bburn" << i
                       << "\",\"pluginId\":\"" << pluginId << "\",\"bypass\":false}]}";
            }
            const auto bplan = juce::JSON::parse ("{\"channels\":[" + bchans + "],\"buses\":[" + bbuses + "],\"main\":{\"out\":1,\"inserts\":[]},"
                                                  "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
            e.handleMessage (0, planMsg (bplan));
            for (int i = 0; i < 1000 && e.host().numLoading() > 0; ++i) pump (5);
            e.handleMessage (0, planMsg (bplan));
            pump (50);
            auto renderBuses = [&] (int threads, std::vector<float>& outL) {
                e.mixer().setThreads (threads);
                e.mixer().prepare (kSr, kBlock, 0, 4);
                e.handleMessage (0, planMsg (bplan));
                pump (20);
                juce::AudioBuffer<float> out (4, kBlock);
                for (int b = 0; b < 5; ++b) e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                outL.clear();
                const auto t0 = juce::Time::getHighResolutionTicks();
                for (int b = 0; b < 15; ++b)
                {
                    e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                    outL.insert (outL.end(), out.getReadPointer (0), out.getReadPointer (0) + kBlock);
                }
                return juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - t0) * 1000.0 / 15.0;
            };
            std::vector<float> one, many;
            double bs = 1e9, bp = 1e9;
            for (int r = 0; r < 3; ++r) bs = juce::jmin (bs, renderBuses (1, one));
            for (int r = 0; r < 3; ++r) bp = juce::jmin (bp, renderBuses (cores, many));
            float level = 0;
            for (float v : one) level = juce::jmax (level, std::abs (v));
            e.mixer().setThreads (1);
            e.mixer().prepare (kSr, kBlock, 0, 4);
            setEnv ("MERGE_TEST_PLUGIN_BURN_US", nullptr);
            check (one == many && level > 0.01f, "buses on several threads give exactly the one-thread mix", juce::String (level, 3));
            const juce::String bdetail = juce::String (bs, 2) + " ms per block on 1 thread, " + juce::String (bp, 2) + " ms on " + juce::String (cores);
            if (cores >= 2)
                check (bp < bs / 1.3, "bus plugin racks run on several cores (16 heavy buses, two levels)", bdetail);
            else
                std::cout << "  (one CPU: " << bdetail << ")" << std::endl;
        }

        // many keyed plugins (Trackspacer on every music channel, keyed from the hosts): one round
        // with each keyed strip waiting only for its own key source; the mix must still match one
        // thread exactly
        {
            setEnv ("MERGE_TEST_PLUGIN_BURN_US", "1000");
            juce::String kchans;
            for (int i = 0; i < 16; ++i)
            {
                const juce::String sc = i >= 8 ? ",\"sc\":{\"src\":\"ch" + juce::String (i - 7) + "\",\"post\":false}" : juce::String();
                kchans << (i ? "," : "") << "{\"src\":{\"kind\":\"tone\",\"freq\":" << (150 + 41 * i) << "},\"gain\":0.4,\"inserts\":[{\"id\":\"kburn" << i
                       << "\",\"pluginId\":\"" << pluginId << "\",\"bypass\":false" << sc << "}],\"pan\":0,\"post\":1,\"main\":1,\"sends\":[],\"cue\":0}";
            }
            const auto kplan = juce::JSON::parse ("{\"channels\":[" + kchans + "],\"buses\":[],\"main\":{\"out\":1,\"inserts\":[]},"
                                                  "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
            e.handleMessage (0, planMsg (kplan));
            for (int i = 0; i < 1000 && e.host().numLoading() > 0; ++i) pump (5);
            e.handleMessage (0, planMsg (kplan));
            pump (50);
            auto renderKeyed = [&] (int threads, std::vector<float>& outL) {
                e.mixer().setThreads (threads);
                e.mixer().prepare (kSr, kBlock, 0, 4);
                e.handleMessage (0, planMsg (kplan));
                pump (20);
                juce::AudioBuffer<float> out (4, kBlock);
                for (int b = 0; b < 5; ++b) e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                outL.clear();
                for (int b = 0; b < 15; ++b)
                {
                    e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                    outL.insert (outL.end(), out.getReadPointer (0), out.getReadPointer (0) + kBlock);
                }
            };
            std::vector<float> one, many, again;
            renderKeyed (1, one); // warm-up: gains glide from the last test's plan to this one's
            renderKeyed (1, one);
            renderKeyed (1, again);
            renderKeyed (juce::jmax (2, cores), many);
            float level = 0;
            for (float v : one) level = juce::jmax (level, std::abs (v));
            e.mixer().setThreads (1);
            e.mixer().prepare (kSr, kBlock, 0, 4);
            setEnv ("MERGE_TEST_PLUGIN_BURN_US", nullptr);
            // the heaviest rack goes to a core first (channel 12 here: six plugins against one)
            {
                juce::String hchans;
                for (int i = 0; i < 13; ++i)
                {
                    juce::String ins;
                    for (int k = 0; k < (i == 11 ? 6 : 1); ++k)
                        ins << (k ? "," : "") << "{\"id\":\"lpt" << i << "_" << k << "\",\"pluginId\":\"" << pluginId << "\",\"bypass\":false}";
                    hchans << (i ? "," : "") << "{\"src\":{\"kind\":\"tone\",\"freq\":300},\"gain\":0.4,\"inserts\":[" << ins << "],\"pan\":0,\"post\":1,\"main\":1,\"sends\":[],\"cue\":0}";
                }
                const auto hplan = juce::JSON::parse ("{\"channels\":[" + hchans + "],\"buses\":[],\"main\":{\"out\":1,\"inserts\":[]},"
                                                      "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
                setEnv ("MERGE_TEST_PLUGIN_BURN_US", "300");
                e.handleMessage (0, planMsg (hplan));
                for (int i = 0; i < 1000 && e.host().numLoading() > 0; ++i) pump (5);
                e.handleMessage (0, planMsg (hplan));
                pump (50);
                e.mixer().setThreads (juce::jmax (2, cores));
                e.mixer().prepare (kSr, kBlock, 0, 4);
                e.handleMessage (0, planMsg (hplan));
                pump (20);
                juce::AudioBuffer<float> out (4, kBlock);
                for (int b = 0; b < 40; ++b) e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                const int first = e.mixer().firstHandedOut();
                e.mixer().setThreads (1);
                e.mixer().prepare (kSr, kBlock, 0, 4);
                setEnv ("MERGE_TEST_PLUGIN_BURN_US", nullptr);
                check (first == 11, "the most expensive rack is handed to a core first (no core left waiting on it at the end)", "channel " + juce::String (first + 1));
            }
            check (one == many && one == again && level > 0.01f, "8 plugins keyed from 8 other channels: several threads give exactly the one-thread mix", juce::String (level, 3));
        }

        // sidechain: channel 2 (no source of its own) carries the test plugin keyed from channel 1,
        // which isn't in the mix: what comes out is channel 1's key (pre fader, then post fader),
        // nothing without the key; a bus plugin keyed from a channel works the same way
        {
            auto scPlan = [&] (const juce::String& sc, float ch1Post, bool onBus) {
                juce::String chans;
                for (int i = 0; i < 32; ++i)
                {
                    const juce::String ins = (! onBus && i == 1) ? "[{\"id\":\"scA\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false" + sc + "}]" : juce::String ("[]");
                    chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (i == 0 ? "tone" : "none") << "\",\"freq\":1000},\"gain\":1,\"inserts\":" << ins
                          << ",\"pan\":0,\"post\":" << (i == 0 ? ch1Post : 1.0f) << ",\"main\":" << (i == 0 ? 0 : 1) << ",\"sends\":[],\"cue\":0}";
                }
                const juce::String bus = onBus ? "{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"inserts\":[{\"id\":\"scA\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false" + sc + "}]}"
                                               : juce::String ("{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"inserts\":[]}");
                return juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[" + bus + "],\"main\":{\"out\":1,\"inserts\":[]},"
                                          "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
            };
            auto level = [&] (const juce::var& plan) {
                e.handleMessage (0, planMsg (plan));
                for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("scA")); ++i) pump (10);
                e.handleMessage (0, planMsg (plan)); // with the instance (and its sidechain switched on)
                pump (20);
                return render (e.mixer(), 60, 20, 2)[0];
            };
            const float none = level (scPlan ("", 1.0f, false));
            const float pre = level (scPlan (",\"sc\":{\"src\":\"ch1\",\"post\":false}", 0.5f, false));
            const float post = level (scPlan (",\"sc\":{\"src\":\"ch1\",\"post\":true}", 0.5f, false));
            const float onBus = level (scPlan (",\"sc\":{\"src\":\"ch1\",\"post\":false}", 1.0f, true));
            const auto ins = e.host().find ("scA");
            check (ins != nullptr && ins->hasSidechainInput(), "a plugin's sidechain input is detected");
            check (none < 1e-4f && pre > 0.05f && std::abs (post - 0.5f * pre) < 0.01f,
                   "sidechain: the key comes from the chosen channel, pre or post its fader",
                   "none " + juce::String (none, 4) + ", pre " + juce::String (pre, 4) + ", post " + juce::String (post, 4));
            check (onBus > 0.05f, "sidechain: a bus plugin keyed from a channel", juce::String (onBus, 4));

            // a bus keyed from another bus (Trackspacer on the instrument bus keyed from the vocal
            // bus): channel 1 feeds bus 8 only (not the mix); bus 9 has no input, only the test
            // plugin keyed from bus 8, so what comes out is bus 8's key: after its plugins, or
            // before them ("input": the keyed bus then doesn't wait for bus 8's rack)
            auto busKeyPlan = [&] (const juce::String& sc) {
                juce::String chans;
                for (int i = 0; i < 32; ++i)
                    chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (i == 0 ? "tone" : "none") << "\",\"freq\":1000},\"gain\":1,\"inserts\":[],"
                          << "\"pan\":0,\"post\":1,\"main\":0,\"sends\":" << (i == 0 ? "[{\"bus\":\"bus8\",\"gain\":1,\"tap\":\"post\"}]" : "[]") << ",\"cue\":0}";
                const juce::String buses = "{\"id\":\"bus8\",\"out\":1,\"to\":\"\",\"inserts\":[{\"id\":\"bkSrc\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]},"
                                           "{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"inserts\":[{\"id\":\"bkDst\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false" + sc + "}]}";
                return juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[" + buses + "],\"main\":{\"out\":1,\"inserts\":[]},"
                                          "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
            };
            auto busLevelOf = [&] (const juce::var& plan) {
                e.handleMessage (0, planMsg (plan));
                for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("bkDst")); ++i) pump (10);
                e.handleMessage (0, planMsg (plan));
                pump (20);
                return render (e.mixer(), 60, 20, 2)[0];
            };
            const float bNone = busLevelOf (busKeyPlan (""));
            const float bAfter = busLevelOf (busKeyPlan (",\"sc\":{\"src\":\"bus8\",\"post\":false}"));
            const float bBefore = busLevelOf (busKeyPlan (",\"sc\":{\"src\":\"bus8\",\"input\":true}"));
            check (bNone < 1e-4f && bAfter > 0.05f && std::abs (bBefore - bAfter) < 0.01f,
                   "sidechain: a bus keyed from another bus, after or before the source bus's plugins",
                   "none " + juce::String (bNone, 4) + ", after " + juce::String (bAfter, 4) + ", before " + juce::String (bBefore, 4));
            // the two buses sit on the same level and run side by side: several threads, same mix
            for (const juce::String sc : { juce::String (",\"sc\":{\"src\":\"bus8\",\"post\":false}"), juce::String (",\"sc\":{\"src\":\"bus8\",\"input\":true}") })
            {
                const auto plan = busKeyPlan (sc);
                auto run = [&] (int threads) {
                    e.mixer().setThreads (threads);
                    e.mixer().prepare (kSr, kBlock, 0, 4);
                    e.handleMessage (0, planMsg (plan));
                    pump (20);
                    std::vector<float> v;
                    juce::AudioBuffer<float> out (2, kBlock);
                    for (int b = 0; b < 30; ++b)
                    {
                        e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 2, kBlock);
                        if (b >= 10) v.insert (v.end(), out.getReadPointer (0), out.getReadPointer (0) + kBlock);
                    }
                    return v;
                };
                run (1); // warm-up (gains glide from the last plan)
                const auto one = run (1), many = run (juce::jmax (2, cores));
                e.mixer().setThreads (1);
                e.mixer().prepare (kSr, kBlock, 0, 4);
                check (one == many, "a bus keyed from a bus on the same level: several threads give exactly the one-thread mix" + juce::String (sc.contains ("input") ? " (key before its plugins)" : ""));
            }

            // sidechain key lined up with the audio at the plugin: channel 2 runs a 64-sample plugin, then
            // the test plugin keyed from channel 1 (no plugins). The key must be delayed 64 samples to
            // meet channel 2's audio. At 375 Hz, 64 samples is half a period: in time, the test plugin's
            // output (its input 64 samples later) and the key cancel; unaligned they would add up.
            {
                juce::String chans;
                for (int i = 0; i < 32; ++i)
                {
                    const juce::String ins = i == 1 ? "[{\"id\":\"keyA\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false},{\"id\":\"keyB\",\"pluginId\":\"" + pluginId
                                                          + "\",\"bypass\":false,\"sc\":{\"src\":\"ch1\",\"post\":false}}]" : juce::String ("[]");
                    chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (i < 2 ? "tone" : "none") << "\",\"freq\":375},\"gain\":1,\"inserts\":" << ins
                          << ",\"pan\":0,\"post\":1,\"main\":" << (i == 1 ? 1 : 0) << ",\"sends\":[],\"cue\":0}";
                }
                const auto plan = juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[],\"main\":{\"out\":1,\"inserts\":[]},"
                                                     "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
                e.handleMessage (0, planMsg (plan));
                for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("keyA") || ! e.host().find ("keyB")); ++i) pump (10);
                e.handleMessage (0, planMsg (plan));
                pump (20);
                const float level = render (e.mixer(), 80, 20, 2)[0];
                check (level < 0.01f, "sidechain key delayed to meet the audio at the plugin (key and audio cancel at half a period)", juce::String (level, 4));
                e.handleMessage (0, planMsg (tonePlan (2)));
                pump (20);
            }

            // bypass on and off while a tone plays through a plugin with latency: no click either way
            // (the dry path is kept in time and always running; the switch crossfades over 10 ms)
            {
                auto bypassPlan = [&] (bool byp) {
                    return tonePlan (1, "[{\"id\":\"bypA\",\"pluginId\":\"" + pluginId + "\",\"bypass\":" + (byp ? juce::String ("true") : juce::String ("false")) + "}]");
                };
                e.handleMessage (0, planMsg (bypassPlan (false)));
                for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("bypA")); ++i) pump (10);
                e.handleMessage (0, planMsg (bypassPlan (false)));
                pump (20);
                juce::AudioBuffer<float> out (4, kBlock);
                float prev = 0, worstStep = 0, normalStep = 0;
                auto run = [&] (int blocks, float& worst) {
                    for (int b = 0; b < blocks; ++b)
                    {
                        e.mixer().process (nullptr, 0, out.getArrayOfWritePointers(), 4, kBlock);
                        const float* x = out.getReadPointer (0);
                        for (int i = 0; i < kBlock; ++i) { worst = juce::jmax (worst, std::abs (x[i] - prev)); prev = x[i]; }
                    }
                };
                run (40, normalStep);                                  // the plain tone: its largest sample-to-sample step
                e.handleMessage (0, planMsg (bypassPlan (true)));  pump (5); run (20, worstStep);
                e.handleMessage (0, planMsg (bypassPlan (false))); pump (5); run (20, worstStep);
                check (worstStep < normalStep * 1.5f, "bypass on and off: no click (dry kept in time, 10 ms crossfade)",
                       juce::String (worstStep, 4) + " vs tone's own " + juce::String (normalStep, 4));
                e.handleMessage (0, planMsg (tonePlan (2)));
                pump (20);
            }

            // solo (PFL) a channel and the bus it feeds, the bus with a 64-sample plugin: in the cue
            // they must arrive together (a 1 kHz tone summed in phase = twice the level; 64 samples
            // apart it would be about the same level as one)
            {
                juce::String chans;
                for (int i = 0; i < 32; ++i)
                    chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (i == 0 ? "tone" : "none") << "\",\"freq\":1000},\"gain\":1,\"inserts\":[],\"pan\":0,\"post\":1,\"main\":0,"
                          << "\"sends\":" << (i == 0 ? "[{\"bus\":\"bus9\",\"gain\":1,\"tap\":\"post\"}]" : "[]") << ",\"cue\":" << (i == 0 ? 1 : 0) << ",\"cuePre\":true}";
                const auto plan = juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"cuePre\":1,\"inserts\":[{\"id\":\"cueLat\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]}],"
                                                     "\"main\":{\"out\":1,\"inserts\":[]},\"monitor\":{\"source\":\"cue\",\"gain\":1},\"outputs\":[{\"src\":\"monitor\",\"side\":0},{\"src\":\"monitor\",\"side\":1}]}");
                e.handleMessage (0, planMsg (plan));
                for (int i = 0; i < 300 && (e.host().numLoading() > 0 || ! e.host().find ("cueLat")); ++i) pump (10);
                e.handleMessage (0, planMsg (plan));
                pump (20);
                const float cue = render (e.mixer(), 80, 20, 2)[0];
                // pre-fader cue is unpanned: each path is the -18 dBFS tone (0.125); in phase they add to 0.25,
                // 64 samples apart (120 degrees at 1 kHz) they would add to about 0.125
                check (std::abs (cue - 0.25f) < 0.01f, "solo: a channel and the bus it feeds (with plugin latency) are aligned in the cue",
                       juce::String (cue, 4) + " vs 0.25");
            }
            e.handleMessage (0, planMsg (tonePlan (2)));
            pump (20);
        }
    }
}

/** The critical path: the heaviest chain that has to run in order. */
void testCriticalPath()
{
    std::cout << "Critical path" << std::endl;
    // ch1 -> bus1 -> bus3 -> main; ch2 -> bus2 -> main; ch3 -> main
    const auto plan = juce::JSON::parse (R"({"channels":[{"main":0,"sends":[{"bus":"bus1","gain":1}]},{"main":0,"sends":[{"bus":"bus2","gain":1}]},{"main":1,"sends":[]}],
        "buses":[{"id":"bus1","to":"bus3"},{"id":"bus2","to":"main"},{"id":"bus3","to":"main"}]})");
    const std::vector<PluginHost::Cost> costs { { "A", "ch1", 0.10 }, { "B", "bus1", 0.20 }, { "C", "bus3", 0.15 }, { "D", "ch2", 0.30 },
                                                { "E", "bus2", 0.30 }, { "F", "ch3", 0.50 }, { "G", "main", 0.05 } };
    const auto p = Engine::criticalPath (plan, costs);
    juce::StringArray ids;
    if (auto* st = p["strips"].getArray()) for (auto& r : *st) ids.add (r[0].toString());
    // ch2 -> bus2 -> main = 0.65 beats ch3 -> main = 0.55 and ch1 -> bus1 -> bus3 -> main = 0.50
    check (ids.joinIntoString (">") == "ch2>bus2>main" && std::abs ((double) p["share"] - 0.65) < 1e-6,
           "the critical path is the heaviest chain into Main LR", ids.joinIntoString (">") + " " + p["share"].toString());
}

/** Show files: saves go through a temporary file, backups are dated and old ones pruned. */
void testShowFiles()
{
    std::cout << "Show files" << std::endl;
    const auto dir = juce::File::createTempFile ("merge-showfiles");
    dir.createDirectory();
    const auto show = dir.getChildFile ("My Show.merge.json");
    const bool first = Engine::writeAtomically (show, "{\"v\":1}");
    const bool second = Engine::writeAtomically (show, "{\"v\":2}");
    check (first && second && show.loadFileAsString() == "{\"v\":2}" && dir.getNumberOfChildFiles (juce::File::findFiles) == 1,
           "saving replaces the show whole (no temporary files left behind)");
    const auto backups = dir.getChildFile ("Backups");
    const auto old = Engine::writeBackup (backups, "Old", "{}");
    old.setLastModificationTime (juce::Time::getCurrentTime() - juce::RelativeTime::days (8));
    const auto fresh = Engine::writeBackup (backups, "Sunday / Service", "{\"v\":3}");
    check (fresh.existsAsFile() && ! old.existsAsFile() && fresh.getFileName().startsWith ("Sunday") && fresh.loadFileAsString() == "{\"v\":3}",
           "a backup is named after the show and the time, and week-old ones are removed", fresh.getFileName());

    // a show moved to another drive: its audio found by name next to it
    const auto moved = dir.getChildFile ("Moved Show");
    moved.getChildFile ("Audio").createDirectory();
    moved.getChildFile ("Audio/Kick.wav").replaceWithText ("x");
    const auto r = Engine::findMedia ({ "/Volumes/Old Drive/Show/Audio/Kick.wav", "/Volumes/Old Drive/Show/Audio/Snare.wav" }, { moved }, 3);
    check (r["moved"]["/Volumes/Old Drive/Show/Audio/Kick.wav"].toString() == moved.getChildFile ("Audio/Kick.wav").getFullPathName()
               && r["missing"].size() == 1 && r["missing"][0].toString().endsWith ("Snare.wav"),
           "missing audio is found by name next to the show, and what isn't is listed", juce::JSON::toString (r, true));

    // diagnostics bundle: the logs and the extra notes in one zip
    const auto app = dir.getChildFile ("AppData");
    app.createDirectory();
    app.getChildFile ("merge.log").replaceWithText ("[engine] hello");
    juce::StringPairArray extra;
    extra.set ("system.txt", "Merge test");
    const auto zipFile = dir.getChildFile ("diag.zip");
    const bool wrote = Engine::writeDiagnostics (zipFile, app, extra);
    juce::ZipFile zip (zipFile);
    juce::StringArray names;
    for (int i = 0; i < zip.getNumEntries(); ++i) names.add (zip.getEntry (i)->filename);
    check (wrote && names.contains ("merge.log") && names.contains ("system.txt"), "a diagnostics bundle holds the log and the system notes", names.joinIntoString (", "));
    dir.deleteRecursively();
}

/** Pressing play reads each clip's first audio from disk before the transport rolls (pre-roll). */
void testPreroll()
{
    std::cout << "Playback pre-roll" << std::endl;
    const auto dir = juce::File::createTempFile ("merge-preroll");
    dir.createDirectory();
    const auto wav = writeTestWav (dir.getChildFile ("stem.wav"), kSr, 2.0, 0.5f);
    std::stringstream captured;
    {
        auto e = std::make_unique<Engine>();
        e->mixer().prepare (kSr, kBlock, 0, 4);
        auto plan = tonePlan (0);
        auto* c1 = plan["channels"][0].getDynamicObject();
        c1->setProperty ("playback", true);
        c1->setProperty ("src", juce::JSON::parse (R"({"kind":"none"})"));
        c1->setProperty ("clips", juce::JSON::parse ("[{\"file\":" + juce::JSON::toString (wav.getFullPathName()) + ",\"start\":0,\"offset\":0,\"duration\":2}]"));
        auto* pm = new juce::DynamicObject();
        pm->setProperty ("type", "plan");
        pm->setProperty ("plan", plan);
        e->handleMessage (0, juce::JSON::toString (juce::var (pm)));
        auto* old = std::cout.rdbuf (captured.rdbuf());
        e->handleMessage (0, R"({"type":"transport","playing":true,"seek":0.5})");
        std::cout.rdbuf (old);
        check (e->mixer().isTransportRunning(), "playback starts after the pre-roll");
    }
    const auto text = juce::String (captured.str());
    check (text.contains ("pre-roll: 1 clip(s) ready"), "pressing play reads each clip's first audio before rolling", text.fromFirstOccurrenceOf ("[playback]", true, false).upToFirstOccurrenceOf ("\n", false, false));
    dir.deleteRecursively();
}

/** OSC: a message from Companion / TouchOSC reaches the console with its arguments. */
void testOsc()
{
    std::cout << "OSC control" << std::endl;
    OscControl osc;
    juce::String got;
    osc.onMessage = [&] (const juce::String& address, const juce::Array<juce::var>& args) {
        got = address;
        for (auto& a : args) got << " " << a.toString();
    };
    int port = 0;
    for (int p = 48123; p < 48140 && port == 0; ++p)
        if (osc.listen (p)) port = p;
    juce::OSCSender sender;
    const bool sent = port > 0 && sender.connect ("127.0.0.1", port) && sender.send ("/merge/ch/3/fader", -6.5f, juce::String ("x"));
    for (int i = 0; i < 40 && got.isEmpty(); ++i) pump (25);
    check (sent && got == "/merge/ch/3/fader -6.5 x", "an OSC message reaches the console with its arguments", got);
    osc.listen (0);
}

/** Channel meters read where Setup says: before gain, after gain, after plugins, after the fader. */
void testMeterPoints()
{
    std::cout << "Meter points" << std::endl;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    float read[4] {};
    for (int point = 0; point < 4; ++point)
    {
        auto plan = tonePlan (1, "[]", "[]", 0.25f); // fader at 0.25
        plan.getDynamicObject()->setProperty ("meterPoint", point);
        plan["channels"][0].getDynamicObject()->setProperty ("gain", 0.5); // gain halves it
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        render (m, 10, 10);
        m.meters[0].l.exchange (0);
        render (m, 10, 10);
        read[point] = m.meters[0].l.exchange (0);
    }
    check (std::abs (read[1] - 0.5f * read[0]) < 1e-3f && std::abs (read[2] - read[1]) < 1e-3f && std::abs (read[3] - 0.25f * read[2]) < 1e-3f,
           "channel meters read before gain, after gain, after plugins, after the fader",
           juce::String (read[0], 3) + " / " + juce::String (read[1], 3) + " / " + juce::String (read[2], 3) + " / " + juce::String (read[3], 3));
    // line check reads each source before its gain (the tone is -18 dBFS: peak 0.125, rms 0.0884)
    m.takeInputStat (0);
    render (m, 10, 10);
    const auto [ipk, irms] = m.takeInputStat (0);
    check (std::abs (ipk - 0.125f) < 0.002f && std::abs (irms - 0.0884f) < 0.002f, "line check reads each source before its gain (peak and rms, whatever the gain)",
           juce::String (ipk, 4) + " / " + juce::String (irms, 4));
    // Intelligence measures each channel's loudness after its plugins, K-weighted (only when asked):
    // a 1 kHz tone peaking at -18 dBFS (rms -21.07 dBFS) reads -21.07 LUFS (BS.1770's -0.691 offset
    // cancels the K-weighting's gain at 1 kHz)
    {
        auto plan = tonePlan (1, "[]", "[]", 0.25f);
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        render (m, 10, 10);
        const float off = m.takeKPower (0);
        plan.getDynamicObject()->setProperty ("kMeter", true);
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        render (m, 20, 10);
        m.takeKPower (0);
        render (m, 50, 10);
        const float kp = m.takeKPower (0);
        const double lufs = -0.691 + 10.0 * std::log10 (juce::jmax (1.0e-12f, kp));
        check (off < 0 && std::abs (lufs - (-21.07)) < 0.2, "Intelligence reads each channel's K-weighted loudness after its plugins (only when asked)",
               juce::String (lufs, 2) + " LUFS (off: " + juce::String (off, 1) + ")");
    }
    // ...and its tone the way the Lab measures a stem (octave bands from 4096-point frames): the
    // 1 kHz tone sits in the 1 kHz band (707 Hz to 1.4 kHz), the bands around it far below
    {
        auto plan = tonePlan (1, "[]", "[]", 0.25f);
        plan.getDynamicObject()->setProperty ("kMeter", true);
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        float tb[ToneMeter::kBands] {};
        m.tone.reset();
        for (int i = 0; i < 40; ++i) { render (m, 1, 10); m.tone.analyse(); }
        const bool got = m.tone.take (0, tb);
        auto db = [] (float v) { return 10.0 * std::log10 (juce::jmax (1.0e-20f, v)); };
        double worst = -300;
        for (int b = 0; b < ToneMeter::kBands; ++b) if (b != 4) worst = juce::jmax (worst, db (tb[b]) - db (tb[4]));
        // a -18 dBFS-peak sine has mean square 0.0078; the Hann window's power (3/8) scales it
        const double expect = 10.0 * std::log10 (0.125 * 0.125 / 2 * 0.375 / 2), at = db (tb[4]);
        check (got && worst < -40 && std::abs (at - expect) < 1.5, "Intelligence reads each channel's tone in the Lab's octave bands",
               juce::String (at, 1) + " dB in the 1 kHz band (expected " + juce::String (expect, 1) + "), the next loudest band " + juce::String (worst, 1) + " dB below");
    }
    // ...and each bus's mid and side after its fader (how wide and how wet a group is): a centred
    // tone sent to a bus is all mid, no side; nothing is measured when not asked
    {
        auto plan = tonePlan (1, "[]", R"([{"bus":"bus1","gain":1,"pre":false}])", 0.25f);
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        render (m, 10, 10);
        const auto off = m.takeBusSpace (0);
        plan.getDynamicObject()->setProperty ("kMeter", true);
        m.setPlan (parsePlan (plan, kSr, nullptr, nullptr));
        render (m, 20, 10);
        m.takeBusSpace (0);
        render (m, 20, 10);
        const auto [mid, side] = m.takeBusSpace (0);
        check (off.first < 0 && mid > 1.0e-4f && side < mid * 1.0e-4f, "Intelligence reads each bus's mid and side after its fader (only when asked)",
               juce::String (10.0 * std::log10 (juce::jmax (1.0e-20f, mid)), 1) + " dB mid, " + juce::String (10.0 * std::log10 (juce::jmax (1.0e-20f, side)), 1) + " dB side");
    }
}

/** Direct outs: an interface output taken straight from a channel, after gain / plugins / fader. */
void testDirectOuts()
{
    std::cout << "Direct outs" << std::endl;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 4);
    auto planFor = [] (const char* tap, float post) {
        auto plan = tonePlan (1, "[]", "[]", post);
        plan["channels"][0].getDynamicObject()->setProperty ("gain", 0.5);
        plan["channels"][0].getDynamicObject()->setProperty ("direct", tap);
        plan.getDynamicObject()->setProperty ("outputs", juce::JSON::parse (R"([{"src":"ch1","side":0},{"src":"ch1","side":1},{"src":"ch2","side":0},{"src":"main","side":0}])"));
        return plan;
    };
    float lvl[3] {};
    const char* taps[3] = { "input", "pre", "post" };
    std::vector<float> last;
    for (int t = 0; t < 3; ++t)
    {
        m.setPlan (parsePlan (planFor (taps[t], 0.25f), kSr, nullptr, nullptr));
        last = render (m, 30, 10);
        lvl[t] = last[0];
    }
    check (std::abs (lvl[0] - 0.0625f) < 2e-3f && std::abs (lvl[1] - 0.0625f) < 2e-3f && std::abs (lvl[2] - 0.015625f) < 1e-3f,
           "a direct out is taken after gain, after the plugins, or after the fader",
           juce::String (lvl[0], 4) + " / " + juce::String (lvl[1], 4) + " / " + juce::String (lvl[2], 4));
    check (std::abs (last[1] - last[0]) < 1e-4f && last[2] < 1e-6f, "a mono channel's direct out is the same on L and R; an idle channel's is silent",
           juce::String (last[1], 4) + " / " + juce::String (last[2], 6));
    m.setPlan (parsePlan (planFor ("pre", 0.0f), kSr, nullptr, nullptr)); // fader down / muted
    const auto pre = render (m, 30, 10);
    m.setPlan (parsePlan (planFor ("post", 0.0f), kSr, nullptr, nullptr));
    const auto post = render (m, 30, 10);
    check (pre[0] > 0.06f && post[0] < 1e-4f, "pulling the fader (or muting) leaves a pre-fader direct out alone and silences a post-fader one",
           juce::String (pre[0], 4) + " / " + juce::String (post[0], 5));
}

/** The steady-block shortcuts (whole-block gains, silent buses skipped) must sound exactly like
    the sample-by-sample path: a delayed bus plays out its tail, goes to exact silence, and comes
    back the moment something is sent to it again; a fader move still ramps. */
void testSteadyPaths()
{
    std::cout << "Steady-block shortcuts" << std::endl;
    Mixer m;
    m.prepare (kSr, kBlock, 0, 2);
    auto plan = [] (bool on, float post) {
        // a route's level is its send gain (the console folds the fader into it)
        auto p = tonePlan (1, "[]", "[{\"bus\":\"bus1\",\"gain\":" + juce::String (post) + ",\"route\":true}]", 1.0f);
        p["channels"][0].getDynamicObject()->setProperty ("main", 0); // only through bus 1
        if (! on) p["channels"][0]["src"].getDynamicObject()->setProperty ("kind", "none");
        auto* b1 = p["buses"][0].getDynamicObject();
        b1->setProperty ("to", "main");
        b1->setProperty ("delayMs", 20); // 960 samples
        p.getDynamicObject()->setProperty ("outputs", juce::JSON::parse (R"([{"src":"main","side":0},{"src":"main","side":1}])"));
        return p;
    };
    juce::AudioBuffer<float> out (2, kBlock);
    std::vector<float> rec;
    auto run = [&] (int blocks) { for (int i = 0; i < blocks; ++i) { m.process (nullptr, 0, out.getArrayOfWritePointers(), 2, kBlock); rec.insert (rec.end(), out.getReadPointer (0), out.getReadPointer (0) + kBlock); } };
    m.setPlan (parsePlan (plan (true, 1.0f), kSr, nullptr, nullptr));
    run (100);
    const size_t cut = rec.size();
    m.setPlan (parsePlan (plan (false, 1.0f), kSr, nullptr, nullptr)); // the channel stops dead
    run (100); // long enough for every line to hold only zeros (the bus is then skipped)
    auto peak = [&] (size_t a, size_t b) { float p = 0; for (size_t i = a; i < b && i < rec.size(); ++i) p = juce::jmax (p, std::abs (rec[i])); return p; };
    const float before = peak (cut - 960, cut), tail = peak (cut + 100, cut + 900), after = peak (cut + 1200, rec.size());
    check (before > 0.05f && std::abs (tail - before) < 0.01f && after == 0.0f,
           "a delayed bus plays out its 20 ms tail after its input stops, then is exactly silent",
           juce::String (before, 3) + " / " + juce::String (tail, 3) + " / " + juce::String (after, 6));
    const size_t back = rec.size();
    m.setPlan (parsePlan (plan (true, 1.0f), kSr, nullptr, nullptr)); // and comes back
    run (40);
    const float early = peak (back, back + 900), late = peak (back + 1100, rec.size());
    check (early == 0.0f && std::abs (late - before) < 0.01f, "the silent bus wakes up on time: the delay is still exactly 20 ms",
           juce::String (early, 6) + " / " + juce::String (late, 3));
    // a fader move on a steady channel still ramps (no step) and lands on its value
    m.setPlan (parsePlan (plan (true, 0.25f), kSr, nullptr, nullptr));
    const size_t mv = rec.size();
    run (60);
    float worstStep = 0;
    for (size_t i = mv + 1; i < rec.size(); ++i) worstStep = juce::jmax (worstStep, std::abs (rec[i] - rec[i - 1]));
    float steadyStep = 0;
    for (size_t i = back + 2000; i < back + 4000; ++i) steadyStep = juce::jmax (steadyStep, std::abs (rec[i] - rec[i - 1]));
    const float end = peak (rec.size() - 2000, rec.size());
    check (worstStep <= steadyStep * 1.05f && std::abs (end - 0.25f * before) < 0.002f, "a fader move ramps smoothly and settles at its level",
           juce::String (worstStep, 4) + " vs " + juce::String (steadyStep, 4) + ", " + juce::String (end, 4));
}

/** Soak-test report: samples and events on disk, read back into stats and pass/fail checks. */
void testSoakReport()
{
    std::cout << "Soak report" << std::endl;
    const auto parent = juce::File::createTempFile ("merge-soak");
    parent.createDirectory();
    LoadHistogram hist;
    SoakRecorder rec;
    check (rec.start (parent, "system notes", "Test run") && rec.active(), "a soak run starts and records to its own folder");
    for (int i = 0; i < 120; ++i)
    {
        for (int b = 0; b < 750; ++b) hist.add (b < 740 ? 0.30 : 0.70); // per-block load: mostly 30%, some 70%
        SoakRecorder::Sample s;
        s.avg = 0.31; s.peak = i == 60 ? 1.2 : 0.7; s.blocks = 750; s.late = i == 60 ? 1 : 0; s.xruns = 0;
        s.memoryMB = 300; s.pathShare = 0.4; s.playing = true;
        rec.addSample (s, hist);
    }
    rec.addEvent ("warning", "late", "1 audio block over its time budget");
    const auto folder = rec.currentFolder();
    rec.stop();
    check (! rec.active() && ! parent.getChildFile ("active.txt").existsAsFile(), "stopping ends the run");
    const auto r = SoakRecorder::report (folder);
    auto checkNamed = [&] (const juce::String& name) { for (auto& c : *r["checks"].getArray()) if (c["name"].toString() == name) return c["pass"]; return juce::var(); };
    check ((int) r["samples"] == 120 && (double) r["late"] == 1 && std::abs ((double) r["dsp"]["peak"] - 1.2) < 1e-6,
           "the report totals the samples (seconds, late blocks, peak load)", juce::JSON::toString (r["dsp"], true).substring (0, 120));
    check (std::abs ((double) r["dsp"]["p50"] - 0.32) < 1e-6 && std::abs ((double) r["dsp"]["p99"] - 0.72) < 1e-6,
           "DSP percentiles come from the per-block histogram", r["dsp"]["p50"].toString() + " / " + r["dsp"]["p99"].toString());
    check (! (bool) checkNamed ("Deadline misses") && (bool) checkNamed ("Audio dropouts") && checkNamed ("Memory growth").isVoid() && ! (bool) r["pass"],
           "a late block fails the run; memory growth needs a longer run");

    // a run that was active when Merge quit carries on, and says Merge restarted
    juce::File second;
    {
        // Merge quits with the run still going: its files close, the run stays marked active
        SoakRecorder again;
        check (again.start (parent, "", "Second"), "a second run starts");
        second = again.currentFolder();
    }
    SoakRecorder after;
    check (after.resumeIfActive (parent) && after.currentFolder() == second, "a run active when Merge quit resumes on the next start");
    after.stop();
    const auto r2 = SoakRecorder::report (second);
    check (r2["events"].size() >= 2 && r2["events"][1]["kind"].toString() == "restart",
           "the restart is in the report's events", r2["events"].size() > 1 ? r2["events"][1]["text"].toString() : juce::String());
    check (SoakRecorder::processMemoryMB() > 1, "the process's memory can be read", juce::String (SoakRecorder::processMemoryMB(), 1) + " MB");
    parent.deleteRecursively();
}

/** The same plugin as an Audio Unit (macOS): the set-up that crashed FabFilter Pro-Q 4. On a bus
    with no sidechain key, then a key chosen, taken away and chosen again, and on a mono channel;
    each time real audio is rendered through it. `--au path/to/Merge Test Gain.component`. */
void testAudioUnitSidechain (const juce::String& auPath)
{
    if (auPath.isEmpty()) return; // only where the Audio Unit is built (macOS CI)
    std::cout << "Audio Unit hosting (sidechain)" << std::endl;
    Engine e;
    e.mixer().prepare (kSr, kBlock, 0, 4);
    e.host().setAudioConfig (kSr, kBlock);
    // the Audio Unit's description straight from the AU format, put in Merge's plugin list the way a
    // scan would; loading, sidechain and rendering below all go through Merge's own code
    juce::String pluginId, seen;
   #if JUCE_PLUGINHOST_AU && JUCE_MAC
    {
        juce::AudioUnitPluginFormat au;
        juce::OwnedArray<juce::PluginDescription> found;
        au.findAllTypesForFile (found, auPath);
        for (auto* d : found)
        {
            seen << d->pluginFormatName << ":" << d->name << " " << d->fileOrIdentifier << "; ";
            e.host().getKnownList().addType (*d);
            pluginId = d->pluginFormatName.toLowerCase() + ":" + d->createIdentifierString();
        }
    }
   #endif
    check (pluginId.isNotEmpty(), "the Audio Unit is found (from its file)", pluginId.isNotEmpty() ? seen : auPath);
    if (pluginId.isEmpty()) return;
    auto planMsg = [] (const juce::var& plan) {
        auto* o = new juce::DynamicObject();
        o->setProperty ("type", "plan");
        o->setProperty ("plan", plan);
        return juce::JSON::toString (juce::var (o));
    };
    // channel 1: a tone (the key source, not in the mix); bus 9 carries the plugin and has no
    // input of its own, so what comes out of it is the key; `monoCh`: the plugin on mono channel 2
    // (a tone, in the mix) instead
    auto plan = [&] (const juce::String& sc, bool monoCh) {
        juce::String chans;
        for (int i = 0; i < 32; ++i)
        {
            const juce::String ins = (monoCh && i == 1) ? "[{\"id\":\"auM\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false}]" : juce::String ("[]");
            chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (i == 0 || (monoCh && i == 1) ? "tone" : "none") << "\",\"freq\":1000},\"gain\":1,\"inserts\":" << ins
                  << ",\"pan\":0,\"post\":1,\"main\":" << ((monoCh && i == 1) ? 1 : 0) << ",\"sends\":[],\"cue\":0}";
        }
        const juce::String bus = monoCh ? juce::String ("{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"inserts\":[]}")
                                        : "{\"id\":\"bus9\",\"out\":1,\"to\":\"main\",\"inserts\":[{\"id\":\"auB\",\"pluginId\":\"" + pluginId + "\",\"bypass\":false" + sc + "}]}";
        return juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[" + bus + "],\"main\":{\"out\":1,\"inserts\":[]},"
                                  "\"monitor\":{\"source\":\"main\",\"gain\":1},\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1}]}");
    };
    auto level = [&] (const juce::var& p, const char* slot) {
        e.handleMessage (0, planMsg (p));
        for (int i = 0; i < 500 && (e.host().numLoading() > 0 || ! e.host().find (slot)); ++i) pump (10);
        e.handleMessage (0, planMsg (p)); // with the instance (and its sidechain set)
        pump (30);
        const float l = render (e.mixer(), 60, 20, 2)[0];
        return std::isfinite (l) ? l : 99.0f;
    };
    const juce::String key = ",\"sc\":{\"src\":\"ch1\",\"post\":false}";
    const float none1 = level (plan ("", false), "auB");
    check (e.host().find ("auB") != nullptr, "the Audio Unit loads on a bus with no sidechain key (and renders)");
    const float keyed1 = level (plan (key, false), "auB");
    const float none2 = level (plan ("", false), "auB");
    const float keyed2 = level (plan (key, false), "auB");
    const auto ins = e.host().find ("auB");
    check (ins != nullptr && ins->hasSidechainInput(), "the Audio Unit's sidechain input is detected");
    check (none1 < 1e-4f && keyed1 > 0.05f && none2 < 1e-4f && keyed2 > 0.05f,
           "Audio Unit sidechain: no key, key chosen, key removed, key chosen again (audio right each time, no crash)",
           "none " + juce::String (none1, 4) + ", key " + juce::String (keyed1, 4) + ", none " + juce::String (none2, 4) + ", key " + juce::String (keyed2, 4));
    const float mono = level (plan ("", true), "auM");
    check (mono > 0.05f && mono < 2.0f, "the Audio Unit on a mono channel passes its audio", juce::String (mono, 4));
}

/** A hang leaves a trace: the watchdog logs a message thread that stops responding. */
void testHangWatchdog()
{
    std::cout << "Hang watchdog" << std::endl;
    std::stringstream captured;
    {
        auto e = std::make_unique<Engine>();
        auto* old = std::cout.rdbuf (captured.rdbuf());
        e->startWatchdog();
        juce::Thread::sleep (2800); // the message thread "hangs": its timer can't tick
        e.reset();                  // stops the watchdog before the stream is restored
        std::cout.rdbuf (old);
    }
    const auto text = juce::String (captured.str());
    check (text.contains ("[hang] main thread not responding"), "a message thread that stops responding is logged", text.trim().substring (0, 120));
}

void testWebSocketRoundTrip()
{
    std::cout << "WebSocket round trip" << std::endl;
    Engine e;
    const int port = 18700 + juce::Random::getSystemRandom().nextInt (200);
    check (e.server().start (port), "server listens on localhost", juce::String (port));
    juce::StreamingSocket sock;
    check (sock.connect ("127.0.0.1", port, 2000), "client connects");
    const juce::String req = "GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                             "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nOrigin: http://localhost:5173\r\n\r\n";
    sock.write (req.toRawUTF8(), req.length());
    char buf[4096] {};
    pump (200);
    int got = sock.read (buf, sizeof (buf) - 1, false);
    const juce::String resp (buf, (size_t) juce::jmax (0, got));
    check (resp.startsWith ("HTTP/1.1 101") && resp.contains ("s3pPLMBiTxaQ9kYGzzhZRbK+xOo="), "handshake accepted");
    pump (200); // hello / device / plugins messages arrive
    while (sock.waitUntilReady (true, 50) == 1 && sock.read (buf, sizeof (buf), false) > 0) {}

    // masked client text frame
    const juce::String text = R"({"type":"ping","t":42})";
    const uint8_t mask[4] = { 1, 2, 3, 4 };
    juce::MemoryOutputStream f;
    f.writeByte ((char) 0x81);
    f.writeByte ((char) (0x80 | text.length()));
    f.write (mask, 4);
    for (int i = 0; i < text.length(); ++i) f.writeByte ((char) (text.toRawUTF8()[i] ^ mask[i & 3]));
    sock.write (f.getData(), (int) f.getDataSize());
    pump (300);
    juce::String reply;
    while (sock.waitUntilReady (true, 100) == 1)
    {
        got = sock.read (buf, sizeof (buf), false);
        if (got <= 0) break;
        reply += juce::String (buf + 2, (size_t) juce::jmax (0, got - 2));
    }
    check (reply.contains ("pong") && reply.contains ("42"), "ping → pong over the socket", reply.substring (0, 60));

    // a foreign website origin is refused
    juce::StreamingSocket evil;
    evil.connect ("127.0.0.1", port, 2000);
    const juce::String bad = req.replace ("http://localhost:5173", "https://evil.example.com");
    evil.write (bad.toRawUTF8(), bad.length());
    pump (200);
    got = evil.read (buf, sizeof (buf) - 1, false);
    check (juce::String (buf, (size_t) juce::jmax (0, got)).startsWith ("HTTP/1.1 403"), "foreign origin refused at handshake");
    sock.close();
    evil.close();
    e.server().stop();
}
} // namespace

/** `--bench`: Merge's own DSP cost per block (no plugins) for a broadcast-sized show: 40 live
    channels with sends, 16 buses in use (of 48), 512-sample blocks at 48 kHz. Not a test. */
juce::var benchPlan()
{
    juce::String chans;
    for (int i = 0; i < 64; ++i)
    {
        const bool on = i < 40;
        juce::String sends = "[]";
        if (on) sends = "[{\"bus\":\"bus" + juce::String (1 + i % 4) + "\",\"gain\":0.5,\"tap\":\"pre\"},{\"bus\":\"bus" + juce::String (5 + i % 4)
                        + "\",\"gain\":0.4,\"tap\":\"post\"},{\"bus\":\"bus" + juce::String (9 + i % 8) + "\",\"gain\":1,\"route\":true}]";
        chans << (i ? "," : "") << "{\"src\":{\"kind\":\"" << (on ? "input" : "none") << "\",\"input\":" << (on ? i : -1) << "},"
              << "\"gain\":0.5,\"delayMs\":0,\"inserts\":[],\"pan\":" << (-1.0 + i / 32.0) << ",\"post\":" << (on ? 0.7 : 0) << ",\"main\":1,\"sends\":" << sends << ",\"cue\":0}";
    }
    juce::String buses;
    for (int b = 1; b <= kNumBuses; ++b)
        buses << (b > 1 ? "," : "") << "{\"id\":\"bus" << b << "\",\"out\":" << (b <= 16 ? 0.8 : 0) << ",\"inserts\":[],\"to\":\"" << (b >= 9 && b <= 16 ? "main" : "") << "\"}";
    return juce::JSON::parse ("{\"channels\":[" + chans + "],\"buses\":[" + buses + "],\"main\":{\"out\":1,\"inserts\":[]},"
                              "\"monitor\":{\"source\":\"main\",\"gain\":1},"
                              "\"outputs\":[{\"src\":\"main\",\"side\":0},{\"src\":\"main\",\"side\":1},{\"src\":\"monitor\",\"side\":0},{\"src\":\"monitor\",\"side\":1},"
                              "{\"src\":\"bus1\",\"side\":0},{\"src\":\"bus1\",\"side\":1},{\"src\":\"bus2\",\"side\":0},{\"src\":\"bus2\",\"side\":1}]}");
}

int runBench (const juce::StringArray& args)
{
    constexpr int block = 512, blocks = 3000;
    const double budgetUs = block / 48000.0 * 1e6;
    for (int threads : { 1, 2, 6 })
    {
        if (args.contains ("--threads") && threads != args[args.indexOf ("--threads") + 1].getIntValue()) continue;
        Mixer m;
        m.setThreads (threads);
        m.prepare (48000.0, block, 40, 8);
        m.setPlan (parsePlan (benchPlan(), 48000.0, nullptr, nullptr));
        juce::AudioBuffer<float> out (8, block), in (40, block);
        juce::Random rng (1);
        for (int c = 0; c < 40; ++c) for (int i = 0; i < block; ++i) in.setSample (c, i, (rng.nextFloat() - 0.5f) * 0.2f);
        const float* const* ip = in.getArrayOfReadPointers();
        for (int b = 0; b < 200; ++b) m.process (ip, 40, out.getArrayOfWritePointers(), 8, block);
        std::vector<double> us;
        us.reserve (blocks);
        for (int b = 0; b < blocks; ++b)
        {
            const auto t0 = juce::Time::getHighResolutionTicks();
            m.process (ip, 40, out.getArrayOfWritePointers(), 8, block);
            us.push_back (juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - t0) * 1e6);
        }
        std::sort (us.begin(), us.end());
        double sum = 0;
        for (auto v : us) sum += v;
        const double avg = sum / blocks, p99 = us[(size_t) (blocks * 0.99)];
        std::cout << threads << " thread(s): avg " << juce::String (avg, 1) << " us (" << juce::String (avg / budgetUs * 100, 2) << "% of a 512 block), p99 "
                  << juce::String (p99, 1) << " us (" << juce::String (p99 / budgetUs * 100, 2) << "%)" << std::endl;
    }
    return 0;
}

int runSelfTest (const juce::StringArray& args)
{
    const int pi = args.indexOf ("--plugin");
    const auto pluginPath = pi >= 0 ? args[pi + 1].unquoted() : juce::String();
    const int ai = args.indexOf ("--au");
    const auto auPath = ai >= 0 ? args[ai + 1].unquoted() : juce::String();
    std::cout << "Merge Engine self-test" << std::endl;
    testProtocolBasics();
    testBigMessages();
    testMixer();
    testParallelStrips();
    testRouting();
    testLoudnessLong();
    testCrashAttribution();
    testNetworkMidi();
    testVirtualSoundcheck();
    testSendTaps();
    testStereoChannels();
    testTruePeak();
    testPluginHosting (pluginPath);
    testAudioUnitSidechain (auPath);
    testWebSocketRoundTrip();
    testHangWatchdog();
    testCriticalPath();
    testShowFiles();
    testOsc();
    testPreroll();
    testSoakReport();
    testMeterPoints();
    testDirectOuts();
    testSteadyPaths();
    std::cout << (failures == 0 ? "ALL PASSED" : juce::String (failures) + " FAILURE(S)") << std::endl;
    return failures;
}

} // namespace merge

#include <functional>
#include "Plan.h"
#include "PluginHost.h"

namespace merge
{

static float num (const juce::var& v, const char* key, float def)
{
    const auto& x = v[key];
    return x.isVoid() || x.isUndefined() ? def : (float) (double) x;
}
static bool flag (const juce::var& v, const char* key, bool def)
{
    const auto& x = v[key];
    return x.isVoid() || x.isUndefined() ? def : (bool) x;
}

static int busIndex (const juce::String& id) // "bus3" -> 2
{
    return id.startsWith ("bus") ? id.substring (3).getIntValue() - 1 : -1;
}

static std::vector<InsertRef> parseInserts (const juce::var& arr, const juce::String& strip,
                                           const std::function<std::shared_ptr<HostedInsert> (const juce::String&)>& resolve,
                                           std::vector<InsertSpec>* out, int channels = 2)
{
    std::vector<InsertRef> refs;
    if (auto* a = arr.getArray())
        for (auto& ins : *a)
        {
            // sidechain key: {"src": "ch5" | "bus2", "post": false, "input": false}
            int key = -1;
            const auto sc = ins["sc"];
            if (sc.isObject())
            {
                const auto src = sc["src"].toString();
                if (src.startsWith ("ch")) key = src.substring (2).getIntValue() - 1;
                else if (src.startsWith ("bus")) key = kNumChannels + busIndex (src);
                if (key < 0 || key >= kNumChannels + kNumBuses || src == strip) key = -1;
            }
            InsertSpec spec { strip, ins["id"].toString(), ins["pluginId"].toString(), (bool) ins["bypass"], channels, key >= 0 };
            if (out) out->push_back (spec);
            if ((int) refs.size() < kMaxInserts) refs.push_back ({ spec.slotId, resolve ? resolve (spec.slotId) : nullptr, key, key >= 0 && (bool) sc["post"] && ! (bool) sc["input"],
                                  key >= 0 && (bool) sc["input"] });
        }
    return refs;
}

std::unique_ptr<MixPlan> parsePlan (const juce::var& json, double /*sampleRate*/,
                                    const std::function<std::shared_ptr<HostedInsert> (const juce::String&)>& resolve,
                                    std::vector<InsertSpec>* insertsOut)
{
    auto plan = std::make_unique<MixPlan>();

    if (auto* chans = json["channels"].getArray())
    {
        for (int i = 0; i < juce::jmin (kNumChannels, chans->size()); ++i)
        {
            const auto& c = (*chans)[i];
            auto& p = plan->channels[(size_t) i];
            const auto src = c["src"];
            const auto kind = src["kind"].toString();
            p.source = kind == "tone" ? ChannelPlan::Source::tone
                     : kind == "noise" ? ChannelPlan::Source::noise
                     : kind == "speech" ? ChannelPlan::Source::speech
                     : kind == "input" ? ChannelPlan::Source::input
                                       : ChannelPlan::Source::none;
            p.toneFreq = num (src, "freq", 1000);
            p.inputChannel = (int) num (src, "input", -1);
            p.stereo = flag (c, "stereo", false);
            p.inputChannelR = (int) num (src, "inputR", p.inputChannel >= 0 ? (float) (p.inputChannel + 1) : -1.0f);
            p.playback = flag (c, "playback", false);
            if (auto* clips = c["clips"].getArray())
                for (auto& k : *clips)
                    if (k["file"].isString())
                    {
                        // seconds as doubles: a float is ~10 samples coarse an hour in
                        auto d = [&k] (const char* key) { const auto v = k[key]; return v.isDouble() || v.isInt() || v.isInt64() ? (double) v : 0.0; };
                        p.clips.push_back ({ k["file"].toString(), d ("start"), d ("offset"), d ("duration"), nullptr });
                    }
            p.gain = num (c, "gain", 1);
            p.delayMs = num (c, "delayMs", 0);


            p.inserts = parseInserts (c["inserts"], "ch" + juce::String (i + 1), resolve, insertsOut, p.stereo ? 2 : 1);
            p.pan = juce::jlimit (-1.0f, 1.0f, num (c, "pan", 0));
            p.post = num (c, "post", 0);
            p.mainGain = num (c, "main", 0);
            if (auto* sends = c["sends"].getArray())
                for (auto& s : *sends)
                {
                    const int b = busIndex (s["bus"].toString());
                    if (b < 0 || b >= kNumBuses) continue;
                    p.sendGain[(size_t) b] = num (s, "gain", 0);
                    const auto tap = s["tap"].toString();
                    using Tap = ChannelPlan::Tap;
                    Tap t = flag (s, "route", false) ? Tap::route
                          : tap == "input" ? Tap::input
                          : tap == "pre" ? Tap::pre
                          : tap == "psp" ? Tap::psp
                          : tap == "post" ? Tap::post
                          : flag (s, "pre", false) ? Tap::pre : Tap::post; // older plans: pre flag
                    int after = kMaxInserts;
                    if (t == Tap::pre && ! (s["after"].isVoid() || s["after"].isUndefined()))
                        after = juce::jlimit (1, kMaxInserts, (int) s["after"]);
                    if (t == Tap::pre && after >= (int) p.inserts.size()) after = kMaxInserts; // after the whole rack
                    p.sendTap[(size_t) b] = t;
                    p.sendAfter[(size_t) b] = (uint8_t) after;
                    if (t == Tap::input) p.tapMask |= 1u;
                    else if (t == Tap::pre && after < kMaxInserts) p.tapMask |= (1u << after);
                }
            p.cue = num (c, "cue", 0);
            p.cuePre = flag (c, "cuePre", true);
            const auto dt = c["direct"].toString();
            p.directTap = dt == "input" ? 0 : dt == "post" ? 2 : 1; // kept only if an output uses it (below)
        }
    }

    if (auto* buses = json["buses"].getArray())
        for (auto& b : *buses)
        {
            const int i = busIndex (b["id"].toString());
            if (i < 0 || i >= kNumBuses) continue;
            auto& p = plan->buses[(size_t) i];
            p.out = num (b, "out", 0);
            p.cuePre = num (b, "cuePre", 0);
            p.cuePost = num (b, "cuePost", 0);
            p.delayMs = num (b, "delayMs", 0);
            p.inserts = parseInserts (b["inserts"], b["id"].toString(), resolve, insertsOut);
            const auto to = b["to"].toString();
            p.to = to == "main" ? -2 : to.startsWith ("bus") ? busIndex (to) : -1;
            if (p.to >= kNumBuses || p.to == i) p.to = -1;
            if (auto* sends = b["sends"].getArray())
                for (auto& s : *sends)
                {
                    const int t = busIndex (s["bus"].toString());
                    if (t < 0 || t >= kNumBuses || t == i) continue;
                    p.sendGain[(size_t) t] = num (s, "gain", 0);
                    p.sendPre[(size_t) t] = (bool) s["pre"];
                }
        }

    // processing order (sources before the bus they feed); anything missing or looping is
    // appended in index order and its bus-to-bus link dropped, so a bad plan can't hang the mixer
    {
        std::array<bool, kNumBuses> placed {};
        int n = 0;
        if (auto* order = json["busOrder"].getArray())
            for (auto& id : *order)
            {
                const int b = busIndex (id.toString());
                if (b < 0 || b >= kNumBuses || placed[(size_t) b]) continue;
                placed[(size_t) b] = true;
                plan->busOrder[(size_t) n++] = b;
            }
        for (int b = 0; b < kNumBuses; ++b)
            if (! placed[(size_t) b]) plan->busOrder[(size_t) n++] = b;
        std::array<int, kNumBuses> pos {};
        for (int k = 0; k < kNumBuses; ++k) pos[(size_t) plan->busOrder[(size_t) k]] = k;
        for (int b = 0; b < kNumBuses; ++b)
        {
            auto& bp = plan->buses[(size_t) b];
            if (bp.to >= 0 && pos[(size_t) bp.to] <= pos[(size_t) b]) bp.to = -1;
            // a send may only feed a bus processed later (no loops)
            for (int t = 0; t < kNumBuses; ++t)
            {
                if (pos[(size_t) t] <= pos[(size_t) b]) bp.sendGain[(size_t) t] = 0;
                bp.anySends = bp.anySends || bp.sendGain[(size_t) t] > 0;
            }
        }
    }

    const auto main = json["main"];
    plan->main.out = num (main, "out", 1);
    plan->main.delayMs = num (main, "delayMs", 0);
    plan->main.inserts = parseInserts (main["inserts"], "main", resolve, insertsOut);

    const auto mon = json["monitor"];
    const auto ms = mon["source"].toString();
    plan->monitorSource = ms == "cue" ? -3 : ms.startsWith ("bus") ? busIndex (ms) : -2;
    plan->monitorGain = num (mon, "gain", 1);
    plan->meterPoint = juce::jlimit (0, 3, (int) num (json, "meterPoint", 1));
    plan->kMeter = (bool) json["kMeter"];

    if (auto* outs = json["outputs"].getArray())
        for (auto& o : *outs)
        {
            OutputRoute r;
            if (o.isObject())
            {
                const auto src = o["src"].toString();
                if (src.startsWith ("ch") && src.substring (2).containsOnly ("0123456789"))
                {
                    const int c = src.substring (2).getIntValue() - 1;
                    if (c >= 0 && c < kNumChannels) r.chan = c;
                }
                else r.source = src == "main" ? -2 : src == "monitor" ? -1 : busIndex (src);
                r.side = (int) num (o, "side", 0);
            }
            plan->outputs.push_back (r);
        }
    // direct outs: only the channels an output takes one from keep it (and need its tap)
    {
        std::array<bool, kNumChannels> used {};
        for (const auto& r : plan->outputs) if (r.chan >= 0) used[(size_t) r.chan] = true;
        for (int c = 0; c < kNumChannels; ++c)
        {
            auto& p = plan->channels[(size_t) c];
            if (! used[(size_t) c]) p.directTap = -1;
            else if (p.directTap == 0) p.tapMask |= 1u; // the INPUT tap (after gain, in time with the rest)
        }
    }

    const auto tb = json["talkback"];
    plan->talkbackGain = num (tb, "gain", 0);
    plan->talkbackInput = (int) num (tb, "input", -1);
    if (auto* d = tb["dest"].getArray())
        for (auto& id : *d)
            if (const int b = busIndex (id.toString()); b >= 0 && b < kNumBuses) plan->talkbackDest[(size_t) b] = true;

    // sidechain keys. A channel's plugin can only be keyed from another channel (buses run after
    // the channels); a channel keyed from a channel runs a level after it, and a key that would
    // make a loop (A keyed from B keyed from A) is dropped. Buses and Main LR can be keyed from
    // channels and buses: the mixer checks a bus key is ready before using it (Mixer::keyFor).
    {
        std::array<int, kNumChannels> state {}; // 0 new, 1 visiting, 2 done
        std::function<int (int)> level = [&] (int c) -> int {
            if (state[(size_t) c] == 2) return plan->chanLevel[(size_t) c];
            if (state[(size_t) c] == 1) return -1; // loop
            state[(size_t) c] = 1;
            int lv = 0;
            for (auto& r : plan->channels[(size_t) c].inserts)
            {
                if (r.keyStrip < 0) continue;
                if (r.keyStrip >= kNumChannels) { r.keyStrip = -1; continue; } // a bus can't key a channel
                const int up = level (r.keyStrip);
                if (up < 0) { r.keyStrip = -1; continue; }                       // would loop
                lv = juce::jmax (lv, up + 1);
            }
            state[(size_t) c] = 2;
            plan->chanLevel[(size_t) c] = lv;
            return lv;
        };
        for (int c = 0; c < kNumChannels; ++c) plan->maxChanLevel = juce::jmax (plan->maxChanLevel, level (c));
        auto mark = [&] (const std::vector<InsertRef>& list) {
            for (auto& r : list)
                if (r.keyStrip >= 0) (r.keyPreRack ? plan->isKeyPre : plan->isKey)[(size_t) r.keyStrip] = true;
        };
        for (auto& c : plan->channels) mark (c.inserts);
        for (auto& b : plan->buses) mark (b.inserts);
        mark (plan->main.inserts);
    }

    return plan;
}

} // namespace merge

#pragma once
#include <juce_core/juce_core.h>
#include <juce_dsp/juce_dsp.h>
#include <array>
#include <memory>
#include <vector>

namespace merge
{

constexpr int kNumChannels = 64;
constexpr int kNumBuses = 48; // 48 stereo buses; every bus can be a group, an aux/FX send or a feed: routing decides
constexpr int kMaxInserts = 8;

class HostedInsert;
struct PlaybackFile;

/** A recorded / imported audio clip on a channel's playback track (times in seconds). */
struct ClipRef
{
    juce::String file;
    double start = 0, offset = 0, duration = 0;
    std::shared_ptr<PlaybackFile> src; // opened by the engine on the message thread
};

/**
 * The compiled mix plan. The UI owns all console logic (mute groups, DCAs, solo,
 * mix-minus, scenes) and sends the resulting gains/params here; the engine just
 * renders it. Plans are immutable once built; the audio thread swaps to a new one
 * atomically and retired plans are freed on the message thread.
 */
struct InsertRef
{
    juce::String slotId;
    std::shared_ptr<HostedInsert> insert; // null if the plugin isn't loaded (yet)
    /** sidechain key: the strip feeding the plugin's sidechain input (channel c, or
        kNumChannels + bus; -1 none), after its plugin rack, before (or after) its fader */
    int keyStrip = -1;
    bool keyPost = false;
    /** the key taken before the source's plugins (its input): the keyed plugin then doesn't
        wait for the source's rack, and the two run side by side */
    bool keyPreRack = false;
};

struct ChannelPlan
{
    enum class Source { none, tone, noise, speech, input };
    Source source = Source::none;
    float toneFreq = 1000.0f;
    int inputChannel = -1;
    /** stereo channel: two signals (L/R) through the whole strip; pan becomes balance */
    bool stereo = false;
    int inputChannelR = -1;
    bool playback = false;
    /** playback mode: the clips on this channel's track (virtual soundcheck) */
    std::vector<ClipRef> clips;
    float gain = 1.0f; // linear, includes polarity
    float delayMs = 0.0f;
    std::vector<InsertRef> inserts;
    float pan = 0; // -1..1
    float post = 0; // fader * DCA * mute
    float mainGain = 0; // 1 if assigned & routed
    std::array<float, kNumBuses> sendGain {};
    /** Where each send taps the channel:
        route = output assignment (channel → group), panned exactly like the main mix;
        input = after gain/polarity, before delay and every plugin (mono, no fader);
        pre   = pre-fader after the rack, or after the first `sendAfter` plugins (mono, no fader);
        post  = after the rack and fader (mono, centre);
        psp   = post-fader and post-pan (panned like the main mix, unity at centre). */
    enum class Tap : uint8_t { post, route, input, pre, psp };
    std::array<Tap, kNumBuses> sendTap {};
    /** pre taps: number of rack plugins before the tap (kMaxInserts = after the whole rack) */
    std::array<uint8_t, kNumBuses> sendAfter {};
    /** which mid-rack taps this channel needs (bit k = after k plugins, k = 1..kMaxInserts-1; bit 0 = input) */
    uint32_t tapMask = 0;
    float cue = 0;
    bool cuePre = true;
    /** direct out (an interface output patched straight from this channel): where it's taken.
        0 after gain (before the plugins), 1 after the plugins (before the fader), 2 after the
        fader (and mute); -1 = no output uses it */
    int directTap = -1;
};

struct BusPlan
{
    float out = 0;
    float cuePre = 0, cuePost = 0;
    float delayMs = 0;
    std::vector<InsertRef> inserts;
    int to = -1; // where the bus goes after its fader: -1 nowhere (outputs only), -2 Main LR, 0.. another bus
    /** sends to buses later in the processing order (pre = after the rack, before the fader) */
    std::array<float, kNumBuses> sendGain {};
    std::array<bool, kNumBuses> sendPre {};
    bool anySends = false;
};

struct MainPlan
{
    float out = 1;
    float delayMs = 0;
    std::vector<InsertRef> inserts;
};

/** What feeds a physical output: source index (-2 main, -1 monitor, 0.. bus) or a channel's direct out, and side. */
struct OutputRoute
{
    int source = -3; // -3 = unpatched
    int side = 0;
    int chan = -1; // >= 0: channel direct out (source is then ignored)
};

struct MixPlan
{
    std::array<ChannelPlan, kNumChannels> channels;
    std::array<BusPlan, kNumBuses> buses;
    /** buses in processing order: every bus comes before the bus it feeds */
    std::array<int, kNumBuses> busOrder {};
    MainPlan main;
    int monitorSource = -2; // -2 main, -3 cue, 0..7 bus
    /** where channel meters read: 0 before gain (raw input), 1 after gain (before plugins),
        2 after plugins (before the fader), 3 after the fader */
    int meterPoint = 1;
    /** Intelligence: measure each channel's K-weighted loudness after its plugins (off: no cost) */
    bool kMeter = false;
    float monitorGain = 1;
    std::vector<OutputRoute> outputs;
    float talkbackGain = 0;
    int talkbackInput = -1;
    std::array<bool, kNumBuses> talkbackDest {};
    /** sidechain: strips another plugin is keyed from (their post-rack signal is kept each block) */
    std::array<bool, kNumChannels + kNumBuses> isKey {};
    /** strips keyed before their plugins (their input is kept too) */
    std::array<bool, kNumChannels + kNumBuses> isKeyPre {};
    /** channels keyed from other channels run after them: processing level per channel */
    std::array<int, kNumChannels> chanLevel {};
    int maxChanLevel = 0;
};

/** Inserts referenced by a plan, by strip ("ch1", "bus3", "main"), for the plugin host. */
struct InsertSpec
{
    juce::String strip;
    juce::String slotId;
    juce::String pluginId;
    bool bypass = false;
    int channels = 2; // the strip's width: 1 for mono channels, 2 for stereo channels / buses / main
    bool sidechain = false; // a key source is chosen: the plugin's sidechain input is switched on
};

/**
 * Parse the UI's plan JSON. Filter coefficients are computed here (message thread)
 * so the audio thread never allocates. `resolveInsert` maps slot ids to loaded
 * plugin instances.
 */
std::unique_ptr<MixPlan> parsePlan (const juce::var& json, double sampleRate,
                                    const std::function<std::shared_ptr<HostedInsert> (const juce::String&)>& resolveInsert,
                                    std::vector<InsertSpec>* insertsOut);

} // namespace merge

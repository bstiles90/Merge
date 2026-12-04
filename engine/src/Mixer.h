#pragma once
#include "Plan.h"
#include "Multitrack.h"
#include "PluginHost.h"
#include "TruePeak.h"
#include "ToneMeter.h"
#include <juce_audio_basics/juce_audio_basics.h>
#include <atomic>
#include <cmath>

namespace merge
{

/** Lock-free peak meter: audio thread raises, UI thread reads-and-resets. */
struct PeakMeter
{
    std::atomic<float> l { 0 }, r { 0 }, gr { 0 };
    void raise (float pl, float pr) noexcept
    {
        if (pl > l.load (std::memory_order_relaxed)) l.store (pl, std::memory_order_relaxed);
        if (pr > r.load (std::memory_order_relaxed)) r.store (pr, std::memory_order_relaxed);
    }
};

/** EBU R128 / BS.1770 loudness (momentary, short-term, gated integrated). */
class LoudnessMeter
{
public:
    void prepare (double sr);
    void process (const float* l, const float* r, int n) noexcept;
    void reset() { resetRequested = true; }
    std::atomic<float> momentary { -INFINITY }, shortTerm { -INFINITY }, integrated { -INFINITY };

private:
    struct Biquad
    {
        double b0 = 1, b1 = 0, b2 = 0, a1 = 0, a2 = 0, z1 = 0, z2 = 0;
        double run (double x) noexcept { const double y = b0 * x + z1; z1 = b1 * x - a1 * y + z2; z2 = b2 * x - a2 * y; return y; }
    };
    std::array<Biquad, 2> shelf, hp;
    int blockLen = 4800, count = 0;
    double acc = 0;
    std::array<double, 30> blocks {};
    int numBlocks = 0, blockWrite = 0;
    // integrated loudness: 400 ms block energies above the -70 LUFS gate, kept as a histogram in
    // 0.01 LU steps from -70 to +30 LUFS (count and exact energy per step), as libebur128 does.
    // Any length of programme, constant work per block, within ~0.005 LU of exact BS.1770 gating.
    static constexpr int kHistBins = 10000;
    static constexpr double kHistStep = 0.01, kHistFloor = -70.0;
    std::vector<uint32_t> histCount;
    std::vector<double> histEnergy;
    double gatedEnergy = 0;
    uint64_t gatedCount = 0;
    void clearIntegrated() noexcept;
    std::atomic<bool> resetRequested { false };
    void finishBlock() noexcept;
};

class Mixer
{
public:
    Mixer();
    ~Mixer();

    void prepare (double sampleRate, int maxBlock, int numInputs, int numOutputs);
    void release();

    /** Message thread: hand over a new plan (old one is freed once the audio thread is done with it). */
    void setPlan (std::unique_ptr<MixPlan> plan);
    /** Message thread: free retired plans (call regularly). */
    void collectGarbage();

    /** Audio thread. */
    void process (const float* const* inputs, int numInputs, float* const* outputs, int numOutputs, int numSamples) noexcept;

    // meters: ch1..ch32 = 0..31, buses 32..95, main 96, monitor 97
    static constexpr int kMeterMain = kNumChannels + kNumBuses, kMeterMonitor = kMeterMain + 1, kNumMeters = kMeterMonitor + 1;
    /** each channel's peaks this block before and after its gain (the meter points ahead of the
        rack), written by whichever thread runs the strip, read by the summing pass after it */
    std::array<std::array<float, 4>, kNumChannels> chanEarlyPeaks {};
    /** Each channel's source before its gain (what the interface delivers), since the last read:
        mean square and peak, for line check (setting gain to the level the plugins were built
        for). Written by the strip's thread, read and reset by the message thread. */
    struct InputStat { std::atomic<float> sumSq { 0 }, peak { 0 }; std::atomic<int> samples { 0 }; };
    std::array<InputStat, kNumChannels> inputStats {};
    /** Intelligence: each channel's K-weighted power after its plugins, before its fader (BS.1770
        weighting, the Lab's measure), summed over its sides; only while the plan asks (kMeter) */
    std::array<InputStat, kNumChannels> kStats {};
    /** Read and reset a channel's K-weighted mean square (0 when not measured). */
    float takeKPower (int c) noexcept
    {
        auto& s = kStats[(size_t) c];
        const int n = s.samples.exchange (0, std::memory_order_relaxed);
        const float sq = s.sumSq.exchange (0, std::memory_order_relaxed);
        return n > 0 ? juce::jmax (0.0f, sq) / (float) n : -1.0f;
    }
    /** Intelligence: each bus's output after its fader, mean square of mid (L+R)/2 and side
        (L-R)/2, for how wide and how wet each group is (only while the plan asks, kMeter). */
    struct SpaceStat { std::atomic<float> mid { 0 }, side { 0 }; std::atomic<int> samples { 0 }; };
    std::array<SpaceStat, kNumBuses> busSpace {};
    /** Read and reset a bus's {mid, side} mean squares; {-1, -1} when not measured. */
    std::pair<float, float> takeBusSpace (int b) noexcept
    {
        auto& s = busSpace[(size_t) b];
        const int n = s.samples.exchange (0, std::memory_order_relaxed);
        const float m = s.mid.exchange (0, std::memory_order_relaxed), sd = s.side.exchange (0, std::memory_order_relaxed);
        if (n <= 0) return { -1.0f, -1.0f };
        return { juce::jmax (0.0f, m) / (float) n, juce::jmax (0.0f, sd) / (float) n };
    }
    /** Intelligence: each channel's tone after its plugins (the Lab's octave bands), fed while
        the plan asks (kMeter); analysed and read on the message thread. */
    ToneMeter tone;
    /** Read and reset a channel's input stats: {peak, rms} (linear). */
    std::pair<float, float> takeInputStat (int c) noexcept
    {
        auto& s = inputStats[(size_t) c];
        const int n = s.samples.exchange (0, std::memory_order_relaxed);
        const float sq = s.sumSq.exchange (0, std::memory_order_relaxed), pk = s.peak.exchange (0, std::memory_order_relaxed);
        return { pk, n > 0 ? std::sqrt (juce::jmax (0.0f, sq) / (float) n) : 0.0f };
    }
    std::array<PeakMeter, kNumMeters> meters;
    LoudnessMeter loudness;
    // true-peak meter on the final program output (metering only: no processing, no latency).
    // Limiting is left to the master-bus plugin chain (main inserts).
    std::atomic<float> mainTruePeak[2] { { 0 }, { 0 } }; // linear, max since last read
    // ---- transport (virtual soundcheck): playback channels play their clips while running
    /** Message thread: run / stop the transport, and jump (seek < 0 = stay). */
    void setTransport (bool run, juce::int64 seekSample = -1) noexcept
    {
        if (seekSample >= 0) seekTo.store (seekSample);
        transportRunning.store (run);
    }
    /** Message thread: loop playback between two positions (samples); off while recording. */
    void setLoop (bool on, juce::int64 start, juce::int64 end) noexcept
    {
        loopStart.store (start);
        loopEnd.store (end);
        loopOn.store (on && end > start);
    }
    /** Current transport position in samples (audio thread writes, anyone reads). */
    juce::int64 transportPosition() const noexcept { return transportPos.load (std::memory_order_relaxed); }
    bool isTransportRunning() const noexcept { return transportRunning.load(); }
    /** Message thread: start / stop feeding a recording (stop returns the session once the
        audio thread has let go of it, so the files can be finished). */
    void startRecording (std::unique_ptr<RecordSession> s);
    std::unique_ptr<RecordSession> stopRecording();
    bool isRecording() const noexcept { return recording.load() != nullptr; }
    juce::int64 recordedSamples() const noexcept { auto* r = recording.load(); return r ? r->samplesWritten.load() : 0; }
    bool recordOverrun() const noexcept { auto* r = recording.load(); return r && r->overrun.load(); }

    /** Message thread, before prepare(): how many threads process channel strips (1 = the audio thread
        alone, as before). More threads run the channels' plugin racks on several cores at once; the
        sum into buses and Main LR stays on the audio thread, in the same order, so the output is
        identical either way. */
    static constexpr int kMaxThreads = 24; // the audio thread + up to 23 workers
    void setThreads (int numThreads) { wantedThreads = juce::jlimit (1, kMaxThreads, numThreads); }
    int getThreads() const noexcept;
    /** Diagnostics / tests: the strip handed out first in the last block (the most expensive channel). */
    int firstHandedOut() const noexcept { return order[0].load (std::memory_order_relaxed); }
    /** Diagnostics: channel strips processed by each thread ([0] = the audio thread) since the last
        call, and the slowest worker wake-up (ms) in that time. */
    std::vector<int> takeStripsPerThread();
    /** Multi-core stall guard: the strip whose plugins stalled on a worker (-1 = none; a channel,
        or kNumChannels + bus) since the last call. When it happens the mixer goes back to one thread until prepared again. */
    int takeStalledStrip() noexcept { return stalledStrip.exchange (-1, std::memory_order_acq_rel); }
    /** The plugin a worker was stuck in when the strip stalled (read after takeStalledStrip). */
    crash::Tag stalledTag;
    bool parallelSwitchedOff() const noexcept { return parallelOff.load(); }
    std::atomic<int> stalledStrip { -1 }, stuckStrips { 0 };
    std::atomic<bool> parallelOff { false };
    /** A strip still on a worker after this long is left out (silent) and multi-core switches off. */
    static constexpr double kStallSeconds = 0.25;
    double takeWorstWakeMs();
    /** Message thread: the audio device's workgroup (macOS): worker threads join it, so they are
        scheduled like the audio thread itself (on the performance cores). */
    void setWorkgroup (const juce::AudioWorkgroup& wg);

    double getSampleRate() const { return sampleRate; }
    int getMaxBlock() const { return maxBlock; }
    std::atomic<int> pdcSamples { 0 }; // current channel latency compensation
    /** playback reads whose audio wasn't buffered in time (heard as a gap): the disk fell behind */
    std::atomic<uint32_t> diskMisses { 0 };

private:
    struct Smooth
    {
        float cur = 0, target = 0;
        void set (float t) noexcept { target = t; }
        float next (float coef) noexcept { cur += (target - cur) * coef; return cur; }
        /** At its target: snaps there, so a steady block can run as one multiply. Float rounding
            stalls the one-pole ~1e-5 short of the target for good, so "there" is within 1e-4 of it
            (relative: 0.0009 dB, far below hearing; a step that small doesn't click). */
        bool settled() noexcept
        {
            if (cur == target) return true;
            if (std::abs (target - cur) > 1.0e-4f * juce::jmax (1.0f, std::abs (target))) return false;
            cur = target;
            return true;
        }
    };
    struct Delay
    {
        std::vector<float> buf;
        int pos = 0;
        // a change of delay crossfades from the old delay to the new one over fadeLen samples
        // (10 ms) instead of jumping: a plugin's latency switched on or off doesn't click
        int lastD = -1, fromD = 0, fadeLeft = 0, fadeLen = 480;
        void prepare (int maxSamples, int fade = 480)
        {
            buf.assign ((size_t) juce::jmax (1, maxSamples), 0.0f);
            pos = 0; lastD = -1; fromD = 0; fadeLeft = 0; fadeLen = juce::jmax (1, fade);
        }
        /** samples of silence in a row since the last real audio: once it covers the whole line
            the line is all zeros and more silence changes nothing (an idle bus costs nothing) */
        int zeroRun = 0;
        bool allZero() const noexcept { return zeroRun >= (int) buf.size(); }
        // multi-tap use: push one sample, read it back at several delays, then advance
        void push (float x) noexcept { buf[(size_t) pos] = x; zeroRun = 0; }
        float at (int d) const noexcept
        {
            const int n = (int) buf.size();
            int r = pos - juce::jlimit (0, n - 1, d);
            if (r < 0) r += n;
            return buf[(size_t) r];
        }
        void advance() noexcept { if (++pos >= (int) buf.size()) pos = 0; }
        void retarget (int d) noexcept
        {
            if (d == lastD) return;
            if (lastD >= 0) { fromD = lastD; fadeLeft = fadeLen; }
            lastD = d;
        }
        float run (float x, int d) noexcept
        {
            d = juce::jlimit (0, (int) buf.size() - 1, d);
            retarget (d);
            zeroRun = 0;
            buf[(size_t) pos] = x;
            float y = at (d);
            if (fadeLeft > 0)
            {
                const float w = (float) fadeLeft / (float) fadeLen;
                y = at (fromD) * w + y * (1.0f - w);
                --fadeLeft;
            }
            advance();
            return y;
        }
        /** A block in place. Always keeps the history, so a delay that is switched on later
            starts from real audio; with no delay and no fade it only stores the input. */
        void process (float* x, int n, int d) noexcept
        {
            d = juce::jlimit (0, (int) buf.size() - 1, d);
            retarget (d);
            if (d == 0 && fadeLeft == 0) { write (x, n); return; }
            for (int i = 0; i < n; ++i) x[i] = run (x[i], d);
        }
        /** Store a block (the history multi-tap reads use), without reading anything back. */
        void write (const float* x, int n) noexcept
        {
            zeroRun = 0;
            const int len = (int) buf.size();
            for (int i = 0; i < n;)
            {
                const int chunk = juce::jmin (n - i, len - pos);
                std::copy (x + i, x + i + chunk, buf.begin() + pos);
                i += chunk;
                pos = (pos + chunk) % len;
            }
        }
        /** A block of silence through the line (x is all zeros): the same as process() on zeros,
            but once the line holds nothing else it only keeps the bookkeeping. Returns false when
            the output is silent too (x untouched), true when x now holds the line's delayed tail. */
        bool processSilent (float* x, int n, int d) noexcept
        {
            d = juce::jlimit (0, (int) buf.size() - 1, d);
            if (allZero())
            {
                retarget (d);
                fadeLeft = juce::jmax (0, fadeLeft - n);
                return false; // every sample in the line is 0: so is the output (x already is)
            }
            const int before = zeroRun;
            process (x, n, d);
            zeroRun = before + n;
            return true;
        }
        /** Silence into a multi-tap line (push / advance for a block of zeros). */
        void writeSilent (int n) noexcept
        {
            if (allZero()) return; // position doesn't matter in a line of zeros
            const int len = (int) buf.size();
            for (int i = 0; i < n;)
            {
                const int chunk = juce::jmin (n - i, len - pos);
                std::fill (buf.begin() + pos, buf.begin() + pos + chunk, 0.0f);
                i += chunk;
                pos = (pos + chunk) % len;
            }
            zeroRun += n;
        }
    };
    struct ChannelState
    {
        double phase = 0;
        juce::Random rng;
        float b[7] {}; // pink noise
        float syll = 0, syllTarget = 0; int syllLeft = 0; float lp = 0;
        /** [0] left / mono, [1] right (stereo channels) */
        std::array<Delay, 2> delay, pdc;
        /** delay compensation for send taps earlier in the chain: [side][0] input, [side][k] after k plugins */
        std::array<std::array<Delay, kMaxInserts>, 2> tapPdc;
        Smooth post, main, panL, panR, cue;
        std::array<Smooth, kNumBuses> sends;
        /** K-weighting filter state per side: shelf z1, z2, high-pass z1, z2 */
        std::array<std::array<double, 4>, 2> kz {};
    };
    struct BusState
    {
        std::array<Delay, 2> delay;
        Smooth out, cuePre, cuePost;
        // delay compensation through the bus tree: the channel part of the bus input, and the bus
        // output on its way to Main LR / the next bus
        std::array<Delay, 2> chanPdc, outPdc;
        // bus-to-bus sends: the bus before and after its fader, tapped at each target's delay
        std::array<Delay, 2> preLine, postLine;
        // its cue (PFL / AFL) delayed to line up with the other cue sources
        std::array<Delay, 2> cuePdc;
        std::array<Smooth, kNumBuses> sends;
    };

    float sourceSample (ChannelState&, const ChannelPlan&, const float* const* in, int numIn, int i) noexcept;
    /** Playback: a channel's clips for the block starting at transport sample `pos`, into dst[0..1]. */
    void readClips (const ChannelPlan&, float* const* dst, int n, juce::int64 pos, juce::AudioBuffer<float>& readScratch) noexcept;

    /** Scratch for one thread processing channel strips (so channels can run on several threads). */
    struct Scratch
    {
        juce::AudioBuffer<float> play; // 2: the channel's playback for this block
        juce::AudioBuffer<float> read; // 2: file samples before resampling
        juce::AudioBuffer<float> raw;  // 2: the channel's source before gain (what gets recorded)
    };
    std::vector<Scratch> scratch; // [0] the audio thread, [1..] the workers
    /** What every channel strip of the current block needs (set by the audio thread before dispatch). */
    struct Block
    {
        MixPlan* plan = nullptr;
        const float* const* in = nullptr;
        int numIn = 0, n = 0, maxLat = 0;
        juce::int64 pos = 0;
        bool rolling = false;
        RecordSession* rec = nullptr;
        const int* chanLat = nullptr;
        const int* inLat = nullptr; // buses: delay compensation into each bus
    } block;
    // the block's data that strips read (owned here so a stalled worker never reads a dead stack)
    std::array<int, kNumChannels> blockChanLat {};
    std::array<int, kNumBuses> blockInLat {};
    std::array<const float*, 64> blockIn {};
    /** Strips: channels 0..kNumChannels-1, then bus b as kNumChannels + b. */
    static constexpr int kNumStrips = kNumChannels + kNumBuses;
    /** The bus part that may run on any thread: delay compensation, the feed from earlier buses,
        bus delay and the plugin rack. Touches only that bus's state and buffer. */
    void processBusStrip (int b) noexcept;
    /** This block's strip order: [0, kNumChannels) channels, then the buses level by level (a bus
        only after every bus feeding it). Pool rounds offer ranges of it. */
    std::array<std::atomic<int>, kNumStrips> order {};
    /** What a strip's plugins cost lately (for handing out the heaviest strips first). */
    static float stripCost (const std::vector<InsertRef>& inserts) noexcept;
    /** A channel strip's key source (another channel) has run this block; false if it stalled or is idle. */
    bool waitForKey (int src, bool preRack) const noexcept;
    /** One round: strips order[first .. first+count), on the workers when `parallel`, with the
        stall guard. Returns when every strip is done or left out. */
    void runRound (int first, int count, bool parallel) noexcept;
    uint32_t nextGeneration() noexcept;
    std::array<bool, kNumBuses> busReady {};
    std::array<uint32_t, kNumStrips> stripRoundGen {};
    // sidechain: each key source's signal after its rack, this block; bus processing levels
    juce::AudioBuffer<float> keyBuf;
    std::array<int, kNumBuses> busLevel {};
    /** within a bus level, buses keyed from another bus of the same level come after it (and wait for its key) */
    std::array<int, kNumBuses> busDepth {};
    /** keys taken before a strip's plugins, and the round in which each was last written */
    juce::AudioBuffer<float> keyPreBuf;
    std::array<std::atomic<uint32_t>, kNumStrips> keyPreGen {};
    /** dstLat = the delay the audio has reached at this plugin; keyDelay = how much later the key
        must arrive to line up with it (0 when the key's own path is as slow or slower). */
    bool keyFor (const InsertRef& r, int dst, int dstLat, const float* (&ptr)[2], float& gain, int& keyDelay) const noexcept;
    std::array<int, kNumBuses> blockOutLat {};
    static bool keyedAfter (const MixPlan* plan, int src, int dst) noexcept;
    /** Phase 1 of a block, one channel: source / playback, gain, delay, plugin rack, delay
        compensation, send taps. Touches only that channel's state: safe on any thread. */
    void processChannelStrip (int c, Scratch& sc) noexcept;
    std::array<bool, kNumChannels> stripActive {};
    std::array<bool, kNumChannels> stripReady {};
    // multi-core claims (see Mixer.cpp): (block generation << 1) | busy, per strip
    std::array<std::atomic<uint32_t>, kNumStrips> stripState {};
    std::array<std::atomic<bool>, kNumStrips> stripStuck {};
    std::atomic<uint32_t> openGen { 0 };
    uint32_t blockGen = 0, roundGen = 0;
    bool claimStrip (int c, uint32_t gen) noexcept;
    bool runStrip (int c, uint32_t gen, int thread) noexcept;
    /** A strip still on a worker after this long is left out (silent) and multi-core switches off. */


    class Pool;
    std::unique_ptr<Pool> pool;
    int wantedThreads = 1;
    juce::AudioWorkgroup deviceWorkgroup;

    std::atomic<bool> transportRunning { false };
    std::atomic<juce::int64> transportPos { 0 }, seekTo { -1 };
    std::atomic<bool> loopOn { false };
    std::atomic<juce::int64> loopStart { 0 }, loopEnd { 0 };
    std::atomic<RecordSession*> recording { nullptr };
    std::unique_ptr<RecordSession> recordingOwned;

    std::atomic<MixPlan*> current { nullptr };
    std::vector<std::pair<MixPlan*, uint64_t>> retired;
    std::atomic<uint64_t> blocksDone { 0 };
    std::atomic<bool> running { false };

    double sampleRate = 48000;
    int maxBlock = 512;
    float smoothCoef = 0.01f;
    std::array<ChannelState, kNumChannels> ch;
    std::array<BusState, kNumBuses> bus;
    std::array<Delay, 2> mainDelay;
    std::array<Delay, 2> mainDirectPdc; // channels straight to Main LR, aligned with bus paths
    std::array<Delay, 2> cueDirectPdc;  // channels' cue, aligned with the buses' cue
    /** Longest plugin delay the compensation can cover (samples): 1 s at the device rate. */
    int pdcCap = 16000;
public:
    /** The plugin delay the show needs (samples, uncapped) and the most the mixer covers: over the
        cap, paths through the slowest plugins are no longer lined up. */
    std::atomic<int> pdcWanted { 0 };
    int getPdcCap() const noexcept { return pdcCap; }
private:
    Smooth mainOut, monGain;
    TruePeakDetector outTp[2];

    // scratch (allocated in prepare)
    juce::AudioBuffer<float> chanBuf;   // 2 per channel strip: [2c] left / mono, [2c+1] right
    juce::AudioBuffer<float> directBuf; // 2 per channel: its direct out (only channels an output uses)
    /** K-weighting coefficients (shelf, high-pass: b0 b1 b2 a1 a2) for this sample rate */
    double kShelf[5] { 1, 0, 0, 0, 0 }, kHp[5] { 1, 0, 0, 0, 0 };
    juce::AudioBuffer<float> tapBuf;    // send taps, per channel: [(c * 2 + side) * kMaxInserts + k], k 0 = input
    juce::AudioBuffer<float> busBuf;    // 2 per bus: channel sends in, then the bus output
    juce::AudioBuffer<float> busFeed;   // 2 per bus: what other buses feed into it this block
    juce::AudioBuffer<float> busTmp;    // the bus being finished: its cue, or a silent bus's delayed tail
    juce::AudioBuffer<float> busPre;    // the bus being processed, before its fader (for pre sends)
    juce::AudioBuffer<float> mainFromBuses; // buses routed to Main LR
    juce::AudioBuffer<float> mainBuf, cueBuf, monBuf;
};

} // namespace merge

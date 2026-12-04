#include "Mixer.h"
#include <thread>

namespace merge
{
namespace
{
/** Windowed-sinc kernel for playing a file at another sample rate: 8 zero crossings each side,
    Kaiser window (beta 8, about -80 dB), tabulated at 512 points per zero crossing. */
struct SincTable
{
    static constexpr int kHalf = 8, kRes = 512;
    std::array<float, kHalf * kRes + 2> v {};
    SincTable()
    {
        auto bessel0 = [] (double x) {
            double sum = 1, term = 1;
            for (int k = 1; k < 40; ++k) { term *= (x / (2 * k)) * (x / (2 * k)); sum += term; }
            return sum;
        };
        constexpr double beta = 8.0;
        for (size_t i = 0; i < v.size(); ++i)
        {
            const double u = (double) i / kRes;
            if (u >= kHalf) { v[i] = 0; continue; }
            const double s = u == 0 ? 1.0 : std::sin (juce::MathConstants<double>::pi * u) / (juce::MathConstants<double>::pi * u);
            const double r = u / kHalf;
            v[i] = (float) (s * bessel0 (beta * std::sqrt (1.0 - r * r)) / bessel0 (beta));
        }
    }
    /** the kernel at `u` zero crossings from its centre */
    float at (double u) const noexcept
    {
        u = std::abs (u) * kRes;
        const int i = (int) u;
        if (i >= kHalf * kRes) return 0.0f;
        const float t = (float) (u - i);
        return v[(size_t) i] + (v[(size_t) i + 1] - v[(size_t) i]) * t;
    }
};
const SincTable& sincTable()
{
    static const SincTable t;
    return t;
}
} // namespace
} // namespace merge

namespace merge
{

// ======================================================================= Loudness
void LoudnessMeter::prepare (double fs)
{
    // K-weighting for arbitrary sample rates (as in libebur128 / pyloudnorm)
    double f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
    double K = std::tan (juce::MathConstants<double>::pi * f0 / fs), Vh = std::pow (10.0, G / 20), Vb = std::pow (Vh, 0.4996667741545416);
    double a0 = 1 + K / Q + K * K;
    Biquad s { (Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0 };
    f0 = 38.13547087602444; Q = 0.5003270373238773; K = std::tan (juce::MathConstants<double>::pi * f0 / fs);
    a0 = 1 + K / Q + K * K;
    Biquad h { 1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0 };
    shelf = { s, s };
    hp = { h, h };
    blockLen = (int) std::round (fs * 0.1);
    count = 0; acc = 0; numBlocks = 0; blockWrite = 0;
    histCount.assign (kHistBins, 0);
    histEnergy.assign (kHistBins, 0.0);
    clearIntegrated();
}

void LoudnessMeter::clearIntegrated() noexcept
{
    std::fill (histCount.begin(), histCount.end(), 0u);
    std::fill (histEnergy.begin(), histEnergy.end(), 0.0);
    gatedEnergy = 0;
    gatedCount = 0;
    integrated = -INFINITY;
}

void LoudnessMeter::process (const float* l, const float* r, int n) noexcept
{
    if (resetRequested.exchange (false)) clearIntegrated();
    for (int i = 0; i < n; ++i)
    {
        const double yl = hp[0].run (shelf[0].run (l[i]));
        const double yr = hp[1].run (shelf[1].run (r[i]));
        acc += yl * yl + yr * yr;
        if (++count >= blockLen) finishBlock();
    }
}

void LoudnessMeter::finishBlock() noexcept
{
    blocks[(size_t) blockWrite] = acc / count;
    blockWrite = (blockWrite + 1) % 30;
    numBlocks = juce::jmin (30, numBlocks + 1);
    acc = 0; count = 0;
    auto lufs = [] (double ms) { return ms > 0 ? -0.691 + 10 * std::log10 (ms) : -INFINITY; };
    auto meanLast = [this] (int k) {
        double s = 0;
        for (int j = 0; j < k; ++j) s += blocks[(size_t) ((blockWrite - 1 - j + 30) % 30)];
        return s / k;
    };
    if (numBlocks >= 4)
    {
        const double m = meanLast (4);
        momentary = (float) lufs (m);
        if (const double l = lufs (m); l > -70 && ! histCount.empty())
        {
            const int bin = juce::jlimit (0, kHistBins - 1, (int) std::floor ((l - kHistFloor) / kHistStep));
            ++histCount[(size_t) bin];
            histEnergy[(size_t) bin] += m;
            gatedEnergy += m;
            ++gatedCount;
        }
    }
    shortTerm = (float) lufs (meanLast (numBlocks));
    if (gatedCount)
    {
        // relative gate: 10 LU below the loudness of everything above the absolute gate
        const double rel = lufs (gatedEnergy / (double) gatedCount) - 10;
        // steps whose centre is above the relative gate
        const int from = juce::jlimit (0, kHistBins, (int) std::ceil ((rel - kHistFloor) / kHistStep - 0.5));
        double k = 0;
        uint64_t kc = 0;
        for (int b = from; b < kHistBins; ++b)
        {
            k += histEnergy[(size_t) b];
            kc += histCount[(size_t) b];
        }
        if (kc) integrated = (float) lufs (k / (double) kc);
    }
}

// ======================================================================= Mixer
// ======================================================================= worker pool
// Channel strips are independent until they are summed, so their racks can run on several cores.
// Per block the audio thread hands out channel indices through an atomic counter, works through
// them itself as well, and waits (briefly) until every strip is done. Workers sleep on an event
// between blocks and join the audio device's workgroup (macOS) so they're scheduled like the
// audio thread.
class Mixer::Pool
{
public:
    Pool (Mixer& m, int workers, double sampleRate, int block) : mixer (m)
    {
        for (int i = 0; i < workers; ++i)
        {
            auto w = std::make_unique<Worker> (*this, i + 1);
            if (! w->startRealtimeThread (juce::Thread::RealtimeOptions {}.withPriority (10).withApproximateAudioProcessingTime (block, sampleRate)))
                w->startThread (juce::Thread::Priority::highest);
            list.push_back (std::move (w));
        }
    }
    ~Pool()
    {
        for (auto& w : list) w->signalThreadShouldExit();
        for (auto& w : list) w->go.signal();
        for (auto& w : list) w->stopThread (2000);
    }
    int numWorkers() const noexcept { return (int) list.size(); }

    void setWorkgroup (const juce::AudioWorkgroup& wg)
    {
        const juce::SpinLock::ScopedLockType l (wgLock);
        workgroup = wg;
        ++wgGeneration;
    }

    std::array<std::atomic<int>, Mixer::kMaxThreads + 1> perThread {};
    std::atomic<double> worstWakeMs { 0 };

    /** Audio thread: offer strips order[first .. first+count) of generation `gen` to the workers. */
    void open (int first, int count, uint32_t gen) noexcept
    {
        startTicks.store (juce::Time::getHighResolutionTicks(), std::memory_order_relaxed);
        base.store (first, std::memory_order_relaxed);
        total.store (count, std::memory_order_relaxed);
        ticket.store ((uint64_t) gen << 32, std::memory_order_release); // after the block data is written
        for (auto& w : list) w->go.signal();
    }
    /** Audio thread: no more strips for this block. */
    void close() noexcept { ticket.store (kClosed, std::memory_order_release); }

    /** Take strips until the block runs out (audio thread: thread 0). A strip is only processed
        if this thread wins its claim for the current block, so nothing runs twice. */
    void work (int thread) noexcept
    {
        for (;;)
        {
            const uint64_t t = ticket.fetch_add (1, std::memory_order_acq_rel);
            const auto index = (uint32_t) t;
            if (index >= (uint32_t) total.load (std::memory_order_relaxed)) break;
            const auto gen = (uint32_t) (t >> 32);
            // a stale ticket (an earlier round) may name another strip: its claim or runStrip's
            // generation check turns it away untouched
            const int at = base.load (std::memory_order_relaxed) + (int) index;
            if (at < 0 || at >= kNumStrips) continue;
            const int strip = mixer.order[(size_t) at].load (std::memory_order_relaxed);
            if (strip < 0 || strip >= kNumStrips) continue;
            if (mixer.claimStrip (strip, gen) && mixer.runStrip (strip, gen, thread))
                perThread[(size_t) juce::jmin (thread, Mixer::kMaxThreads)].fetch_add (1, std::memory_order_relaxed);
        }
    }

private:
    static constexpr uint64_t kClosed = 0x80000000u; // index far past any block
    struct Worker : juce::Thread
    {
        Worker (Pool& p, int i) : juce::Thread ("Merge mix " + juce::String (i)), pool (p), id (i) {}
        void run() override
        {
            juce::ScopedNoDenormals noDenormals;
            crash::markWorkerThread (id); // a stall names the plugin this worker is stuck in
            juce::WorkgroupToken token;
            int joined = -1;
            while (! threadShouldExit())
            {
                go.wait (-1);
                if (threadShouldExit()) break;
                if (const int g = pool.wgGeneration.load(); g != joined)
                {
                    juce::AudioWorkgroup wg;
                    {
                        const juce::SpinLock::ScopedLockType l (pool.wgLock);
                        wg = pool.workgroup;
                    }
                    if (wg) wg.join (token); else token.reset();
                    joined = g;
                }
                const double wake = juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - pool.startTicks.load (std::memory_order_relaxed)) * 1000.0;
                if (wake > pool.worstWakeMs.load (std::memory_order_relaxed) && wake < 1000.0) pool.worstWakeMs.store (wake, std::memory_order_relaxed);
                pool.work (id);
            }
        }
        Pool& pool;
        const int id;
        juce::WaitableEvent go;
    };

    Mixer& mixer;
    std::vector<std::unique_ptr<Worker>> list;
    std::atomic<uint64_t> ticket { kClosed };
    std::atomic<int> total { 0 }, base { 0 };
    std::atomic<juce::int64> startTicks { 0 };
    juce::SpinLock wgLock;
    juce::AudioWorkgroup workgroup;
    std::atomic<int> wgGeneration { 0 };
};

// ---- strip claims: stripState[c] = (block generation << 1) | busy. Generations only grow, so a
// claim succeeds only for a newer block than the strip's last one, and never while it's busy.
bool Mixer::claimStrip (int c, uint32_t gen) noexcept
{
    auto& st = stripState[(size_t) c];
    uint32_t s = st.load (std::memory_order_acquire);
    if ((s & 1u) != 0 || (s >> 1) >= gen) return false;
    return st.compare_exchange_strong (s, (gen << 1) | 1u, std::memory_order_acq_rel);
}

bool Mixer::runStrip (int c, uint32_t gen, int thread) noexcept
{
    auto& st = stripState[(size_t) c];
    if (openGen.load (std::memory_order_acquire) != gen)
    {
        // a worker that woke too late for its block: give the strip back untouched
        st.store ((gen - 1) << 1, std::memory_order_release);
        return false;
    }
    if (c < kNumChannels) processChannelStrip (c, scratch[(size_t) thread]);
    else processBusStrip (c - kNumChannels);
    st.store (gen << 1, std::memory_order_release);
    if (stripStuck[(size_t) c].exchange (false, std::memory_order_acq_rel))
        stuckStrips.fetch_sub (1, std::memory_order_acq_rel); // a stalled strip came back
    return true;
}

Mixer::Mixer() = default;

int Mixer::getThreads() const noexcept { return pool && ! parallelOff.load() ? 1 + pool->numWorkers() : 1; }

std::vector<int> Mixer::takeStripsPerThread()
{
    std::vector<int> v;
    if (pool)
        for (int i = 0; i <= pool->numWorkers(); ++i) v.push_back (pool->perThread[(size_t) i].exchange (0));
    return v;
}

double Mixer::takeWorstWakeMs() { return pool ? pool->worstWakeMs.exchange (0) : 0.0; }

void Mixer::setWorkgroup (const juce::AudioWorkgroup& wg)
{
    deviceWorkgroup = wg;
    if (pool) pool->setWorkgroup (wg);
}

Mixer::~Mixer()
{
    running = false;
    pool.reset();
    delete current.exchange (nullptr);
    for (auto& r : retired) delete r.first;
}

void Mixer::prepare (double sr, int block, int, int)
{
    running = false;
    sampleRate = sr;
    maxBlock = juce::jmax (16, block);
    smoothCoef = (float) (1.0 - std::exp (-1.0 / (0.010 * sr))); // ~10 ms
    // delay compensation covers up to 1 s of plugin latency (lookahead limiters, linear-phase EQs,
    // noise reduction can add hundreds of ms); mid-rack send taps keep the smaller 16k lines
    pdcCap = juce::jmax (16000, (int) sr);
    const int pdcLen = pdcCap + 1;
    const int fade = juce::jmax (16, (int) (0.010 * sr)); // delay changes crossfade over 10 ms
    for (auto& c : ch)
    {
        c.phase = 0; // test tone starts again from zero phase (the same render every time)
        for (auto& d : c.delay) d.prepare ((int) sr + 1, fade); // up to 1 s channel delay
        for (auto& d : c.pdc) d.prepare (pdcLen, fade);         // plugin delay compensation
        for (auto& side : c.tapPdc)
            for (auto& d : side) d.prepare (16384, fade);
    }
    for (auto& b : bus)
    {
        for (auto& d : b.delay) d.prepare ((int) sr + 1, fade);
        for (auto& d : b.chanPdc) d.prepare (pdcLen, fade);
        for (auto& d : b.outPdc) d.prepare (pdcLen, fade);
        for (auto& d : b.preLine) d.prepare (pdcLen, fade);
        for (auto& d : b.postLine) d.prepare (pdcLen, fade);
        for (auto& d : b.cuePdc) d.prepare (pdcLen, fade);
    }
    for (auto& d : mainDirectPdc) d.prepare (pdcLen, fade);
    for (auto& d : cueDirectPdc) d.prepare (pdcLen, fade);
    for (auto& d : mainDelay) d.prepare ((int) (2 * sr) + 1, fade); // lip-sync up to 2 s
    chanBuf.setSize (kNumChannels * 2, maxBlock);
    directBuf.setSize (kNumChannels * 2, maxBlock);
    busTmp.setSize (2, maxBlock);
    {
        // K-weighting (BS.1770, as LoudnessMeter and the Lab), for the channels' loudness
        double f0 = 1681.974450955533, G = 3.999843853973347, Q = 0.7071752369554196;
        double K = std::tan (juce::MathConstants<double>::pi * f0 / sr), Vh = std::pow (10.0, G / 20), Vb = std::pow (Vh, 0.4996667741545416);
        double a0 = 1 + K / Q + K * K;
        const double s[5] { (Vh + Vb * K / Q + K * K) / a0, 2 * (K * K - Vh) / a0, (Vh - Vb * K / Q + K * K) / a0, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0 };
        f0 = 38.13547087602444; Q = 0.5003270373238773; K = std::tan (juce::MathConstants<double>::pi * f0 / sr);
        a0 = 1 + K / Q + K * K;
        const double h[5] { 1, -2, 1, 2 * (K * K - 1) / a0, (1 - K / Q + K * K) / a0 };
        std::copy (s, s + 5, kShelf);
        std::copy (h, h + 5, kHp);
        for (auto& c : ch) c.kz = {};
        tone.prepare (sr);
    }
    directBuf.clear();
    tapBuf.setSize (kNumChannels * 2 * kMaxInserts, maxBlock);
    busBuf.setSize (kNumBuses * 2, maxBlock);
    keyBuf.setSize (kNumStrips * 2, maxBlock);
    keyBuf.clear();
    keyPreBuf.setSize (kNumStrips * 2, maxBlock);
    keyPreBuf.clear();
    busFeed.setSize (kNumBuses * 2, maxBlock);
    busPre.setSize (2, maxBlock);
    // threads for the channel strips (the audio thread + workers), each with its own scratch
    pool.reset();
    for (auto& st : stripState) st.store (0);
    for (int i = 0; i < kNumStrips; ++i) order[(size_t) i].store (i < kNumChannels ? i : -1);
    for (auto& st : stripStuck) st.store (false);
    stuckStrips.store (0);
    stalledStrip.store (-1);
    parallelOff.store (false);
    blockGen = 0;
    openGen.store (0);
    if (wantedThreads > 1)
    {
        pool = std::make_unique<Pool> (*this, wantedThreads - 1, sr, maxBlock);
        pool->setWorkgroup (deviceWorkgroup);
    }
    scratch.resize ((size_t) wantedThreads);
    for (auto& sc : scratch)
    {
        sc.play.setSize (2, maxBlock);
        sincTable(); // built here, not on the audio thread
        // playback up to 4x the device rate (e.g. 192k files at 48k), plus the resampler's reach
        sc.read.setSize (2, maxBlock * 4 + 4 * 2 * SincTable::kHalf + 16);
        sc.raw.setSize (2, maxBlock);
    }
    mainFromBuses.setSize (2, maxBlock);
    mainBuf.setSize (2, maxBlock);
    cueBuf.setSize (2, maxBlock);
    monBuf.setSize (2, maxBlock);
    loudness.prepare (sr);
    outTp[0].reset();
    outTp[1].reset();
    running = true;
}

void Mixer::release()
{
    running = false;
    pool.reset();
    collectGarbage();
}

void Mixer::setPlan (std::unique_ptr<MixPlan> plan)
{
    auto* old = current.exchange (plan.release(), std::memory_order_acq_rel);
    if (old) retired.push_back ({ old, blocksDone.load() });
    collectGarbage();
}

void Mixer::collectGarbage()
{
    // a strip stalled on a worker may still be inside an old plan's plugins: keep every plan until it's back
    if (stuckStrips.load() > 0) return;
    const auto done = blocksDone.load();
    const bool idle = ! running.load();
    retired.erase (std::remove_if (retired.begin(), retired.end(), [&] (auto& r) {
                       if (idle || done >= r.second + 2) { delete r.first; return true; }
                       return false;
                   }),
                   retired.end());
}

float Mixer::sourceSample (ChannelState& c, const ChannelPlan& p, const float* const* in, int numIn, int i) noexcept
{
    if (p.playback) return 0.0f; // playback channels read their clips (readClips) instead
    switch (p.source)
    {
        case ChannelPlan::Source::input:
            return (p.inputChannel >= 0 && p.inputChannel < numIn && in[p.inputChannel]) ? in[p.inputChannel][i] : 0.0f;
        case ChannelPlan::Source::tone:
        {
            c.phase += p.toneFreq / sampleRate;
            if (c.phase >= 1.0) c.phase -= 1.0;
            return 0.125f * (float) std::sin (c.phase * juce::MathConstants<double>::twoPi); // -18 dBFS
        }
        case ChannelPlan::Source::noise:
        case ChannelPlan::Source::speech:
        {
            const float w = c.rng.nextFloat() * 2.0f - 1.0f;
            auto& b = c.b;
            b[0] = 0.99886f * b[0] + w * 0.0555179f;
            b[1] = 0.99332f * b[1] + w * 0.0750759f;
            b[2] = 0.969f * b[2] + w * 0.153852f;
            b[3] = 0.8665f * b[3] + w * 0.3104856f;
            b[4] = 0.55f * b[4] + w * 0.5329522f;
            b[5] = -0.7616f * b[5] - w * 0.016898f;
            const float pink = (b[0] + b[1] + b[2] + b[3] + b[4] + b[5] + b[6] + w * 0.5362f) * 0.08f;
            b[6] = w * 0.115926f;
            if (p.source == ChannelPlan::Source::noise) return pink;
            // crude talker: band-limited noise with syllable envelope and pauses
            if (--c.syllLeft <= 0)
            {
                c.syllLeft = (int) (sampleRate * (0.12 + c.rng.nextFloat() * 0.18));
                c.syllTarget = c.rng.nextFloat() < 0.15f ? 0.0f : 0.4f + c.rng.nextFloat() * 0.6f;
            }
            c.syll += (c.syllTarget - c.syll) * 0.002f;
            c.lp += (pink - c.lp) * 0.25f;
            return c.lp * c.syll * 3.0f;
        }
        case ChannelPlan::Source::none:
        default:
            return 0.0f;
    }
}

void Mixer::process (const float* const* in, int numIn, float* const* out, int numOut, int numSamples) noexcept
{
    juce::ScopedNoDenormals noDenormals;
    int offset = 0;
    while (offset < numSamples)
    {
        int n = juce::jmin (maxBlock, numSamples - offset);
        // offset views onto the device buffers
        const float* inPtrs[64] {};
        float* outPtrs[64] {};
        const int ni = juce::jmin (numIn, 64), no = juce::jmin (numOut, 64);
        for (int i = 0; i < ni; ++i) inPtrs[i] = in[i] ? in[i] + offset : nullptr;
        for (int i = 0; i < no; ++i) outPtrs[i] = out[i] ? out[i] + offset : nullptr;

        MixPlan* plan = current.load (std::memory_order_acquire);
        if (plan == nullptr || ! running)
        {
            for (int i = 0; i < no; ++i) if (outPtrs[i]) juce::FloatVectorOperations::clear (outPtrs[i], n);
            offset += n;
            continue;
        }
        const float k = smoothCoef;

        // transport (virtual soundcheck playback, recording)
        if (const auto sk = seekTo.exchange (-1); sk >= 0) transportPos.store (sk, std::memory_order_relaxed);
        const bool rolling = transportRunning.load (std::memory_order_relaxed);
        juce::int64 pos = transportPos.load (std::memory_order_relaxed);
        RecordSession* rec = rolling ? recording.load (std::memory_order_acquire) : nullptr; // only while rolling
        // loop playback (not while recording): jump back at the loop end, sample-accurately, by
        // ending this chunk exactly there
        if (rolling && rec == nullptr && loopOn.load (std::memory_order_relaxed))
        {
            const auto ls = loopStart.load (std::memory_order_relaxed), le = loopEnd.load (std::memory_order_relaxed);
            // only playback that reaches the loop end from inside the loop jumps back: a jump (or a
            // loop drawn) past the end plays on from there instead of being pulled back to the start
            if (le > ls)
            {
                if (pos == le) { pos = ls; transportPos.store (pos, std::memory_order_relaxed); }
                if (pos < le && pos + n > le) n = (int) (le - pos);
            }
        }
        if (rec != nullptr && rec->startSample < 0) rec->startSample = pos; // stamped by the first block it takes

        // plugin delay compensation: delay every channel up to the slowest one
        // per-block data the strips read lives in the mixer, not on this stack: a strip stalled on a
        // worker can come back after this callback has returned and must still read valid memory
        int* chanLat = blockChanLat.data();
        std::fill (blockChanLat.begin(), blockChanLat.end(), 0);
        int maxLat = 0;
        for (int c = 0; c < kNumChannels; ++c)
        {
            for (auto& r : plan->channels[(size_t) c].inserts)
                if (r.insert) chanLat[c] += r.insert->getLatency();
            maxLat = juce::jmax (maxLat, chanLat[c]);
        }
        const int chanWanted = maxLat;
        maxLat = juce::jmin (maxLat, pdcCap);

        // delay compensation through the bus tree: every path into a bus (and into Main LR)
        // arrives at the same time, whatever plugins sit on the buses along the way
        int* inLat = blockInLat.data();
        int outLat[kNumBuses];
        for (int b = 0; b < kNumBuses; ++b) inLat[b] = maxLat;
        int mainIn = maxLat, wanted = chanWanted;
        for (int oi = 0; oi < kNumBuses; ++oi)
        {
            const int b = plan->busOrder[(size_t) oi];
            int lat = 0;
            for (auto& r : plan->buses[(size_t) b].inserts)
                if (r.insert) lat += r.insert->getLatency();
            wanted = juce::jmax (wanted, inLat[b] + lat);
            outLat[b] = juce::jmin (inLat[b] + lat, pdcCap);
            const int t = plan->buses[(size_t) b].to;
            if (t >= 0) inLat[t] = juce::jmax (inLat[t], outLat[b]);
            else if (t == -2) mainIn = juce::jmax (mainIn, outLat[b]);
            if (plan->buses[(size_t) b].anySends)
                for (int x = 0; x < kNumBuses; ++x)
                    if (plan->buses[(size_t) b].sendGain[(size_t) x] > 0) inLat[x] = juce::jmax (inLat[x], outLat[b]);
        }
        for (int b = 0; b < kNumBuses; ++b) blockOutLat[(size_t) b] = outLat[b];
        pdcSamples.store (mainIn, std::memory_order_relaxed);
        pdcWanted.store (wanted, std::memory_order_relaxed);

        busBuf.clear (0, n);
        busFeed.clear (0, n);
        mainFromBuses.clear (0, n);
        mainBuf.clear (0, n);
        cueBuf.clear (0, n);
        float* mainL = mainBuf.getWritePointer (0);
        float* mainR = mainBuf.getWritePointer (1);
        float* cueL = cueBuf.getWritePointer (0);
        float* cueR = cueBuf.getWritePointer (1);

        // ------------------------------------------------------------ channels
        // phase 1 (any thread): each strip's source, gain, delay, plugin rack, delay compensation
        block.plan = plan;
        std::copy (std::begin (inPtrs), std::end (inPtrs), blockIn.begin());
        block.in = blockIn.data();
        block.numIn = ni;
        block.n = n;
        block.maxLat = maxLat;
        block.pos = pos;
        block.rolling = rolling;
        block.rec = rec;
        block.chanLat = chanLat;
        block.inLat = inLat;
        const bool parallel = pool != nullptr && ! parallelOff.load (std::memory_order_relaxed);
        // All channels in one round, handed out key sources first (a strip keyed from another
        // channel waits only for that one: waitForKey), and within that the most expensive racks
        // first: a heavy rack picked up last would leave every other core idle while it runs.
        // The order only decides who processes what; the mix is summed in channel order after.
        {
            int list[kNumChannels];
            float cost[kNumChannels];
            for (int c = 0; c < kNumChannels; ++c)
            {
                list[c] = c;
                cost[c] = stripCost (plan->channels[(size_t) c].inserts);
            }
            auto before = [&] (int a, int b) {
                const int la = plan->chanLevel[(size_t) a], lb = plan->chanLevel[(size_t) b];
                return la != lb ? la < lb : cost[a] > cost[b];
            };
            for (int i = 1; i < kNumChannels; ++i) // insertion sort: 64 entries, nearly sorted block to block
                for (int j = i; j > 0 && before (list[j], list[j - 1]); --j) std::swap (list[j], list[j - 1]);
            for (int i = 0; i < kNumChannels; ++i) order[(size_t) i].store (list[i], std::memory_order_relaxed);
            runRound (0, kNumChannels, parallel);
        }
        for (int c = 0; c < kNumChannels; ++c)
            stripReady[(size_t) c] = stripState[(size_t) c].load (std::memory_order_acquire) == (stripRoundGen[(size_t) c] << 1) && stripActive[(size_t) c];

        // phase 2 (audio thread, channel order as always): sum the strips into Main LR, cue and buses
        for (int c = 0; c < kNumChannels; ++c)
        {
            if (! stripReady[(size_t) c]) continue;
            auto& st = ch[(size_t) c];
            const auto& cp = plan->channels[(size_t) c];
            const bool stereo = cp.stereo;
            const uint32_t taps = cp.tapMask;
            float* xs[2] = { chanBuf.getWritePointer (c * 2), chanBuf.getWritePointer (c * 2 + 1) };

            // only the sends that are on (or still fading out): 64 buses, most unused per channel
            int active[kNumBuses];
            const float* src[kNumBuses][2];
            int numActive = 0;
            for (int b = 0; b < kNumBuses; ++b)
            {
                auto& sm = st.sends[(size_t) b];
                if (sm.target != 0.0f || std::abs (sm.cur) > 1.0e-6f)
                {
                    const auto tap = cp.sendTap[(size_t) b];
                    const int after = cp.sendAfter[(size_t) b];
                    const int kk = tap == ChannelPlan::Tap::input ? 0
                                 : tap == ChannelPlan::Tap::pre && after < kMaxInserts && (taps & (1u << after)) ? after
                                                                                                               : -1;
                    for (int sd = 0; sd < 2; ++sd)
                    {
                        const int side = stereo ? sd : 0;
                        src[numActive][sd] = kk >= 0 ? tapBuf.getReadPointer ((c * 2 + side) * kMaxInserts + kk) : xs[side];
                    }
                    active[numActive++] = b;
                }
                else sm.cur = 0.0f;
            }
            float peakL = 0, peakR = 0, postPkL = 0, postPkR = 0;
            constexpr float sqrt2 = juce::MathConstants<float>::sqrt2;
            const float* xl = xs[0];
            const float* xr = stereo ? xs[1] : xs[0];
            // direct out: after gain or after the plugins copied now; after the fader in the loop below
            float* dOut[2] = { nullptr, nullptr };
            if (cp.directTap >= 0)
            {
                float* d[2] = { directBuf.getWritePointer (c * 2), directBuf.getWritePointer (c * 2 + 1) };
                if (cp.directTap == 2) { dOut[0] = d[0]; dOut[1] = d[1]; }
                else
                    for (int sd = 0; sd < 2; ++sd)
                    {
                        const int side = stereo ? sd : 0;
                        const float* from = cp.directTap == 0 && (taps & 1u) ? tapBuf.getReadPointer ((c * 2 + side) * kMaxInserts) : xs[side];
                        juce::FloatVectorOperations::copy (d[sd], from, n);
                    }
            }
            // nothing moving (the usual block): whole-block multiply-adds instead of per-sample gains
            bool steady = st.post.settled() && st.main.settled() && st.panL.settled() && st.panR.settled() && st.cue.settled();
            for (int a = 0; a < numActive && steady; ++a) steady = st.sends[(size_t) active[a]].settled();
            if (steady)
            {
                using FVO = juce::FloatVectorOperations;
                auto absMax = [n] (const float* x) { const auto r = FVO::findMinAndMax (x, n); return juce::jmax (-r.getStart(), r.getEnd()); };
                const float post = st.post.cur, m = post * st.main.cur, pl = st.panL.cur, pr = st.panR.cur, cue = st.cue.cur;
                peakL = absMax (xl);
                peakR = stereo ? absMax (xr) : peakL;
                postPkL = peakL * std::abs (post);
                postPkR = peakR * std::abs (post);
                if (dOut[0]) { FVO::multiply (dOut[0], xl, post, n); FVO::multiply (dOut[1], xr, post, n); }
                if (m != 0) { FVO::addWithMultiply (mainL, xl, m * pl, n); FVO::addWithMultiply (mainR, xr, m * pr, n); }
                if (cue != 0)
                {
                    FVO::addWithMultiply (cueL, xl, cp.cuePre ? cue : cue * pl, n);
                    FVO::addWithMultiply (cueR, xr, cp.cuePre ? cue : cue * pr, n);
                }
                for (int a = 0; a < numActive; ++a)
                {
                    const int b = active[a];
                    const float g = st.sends[(size_t) b].cur;
                    if (g == 0) continue;
                    const auto tap = cp.sendTap[(size_t) b];
                    const float pspK = stereo ? 1.0f : sqrt2;
                    const float gl = tap == ChannelPlan::Tap::route ? pl : tap == ChannelPlan::Tap::psp ? pl * pspK : 1.0f;
                    const float gr = tap == ChannelPlan::Tap::route ? pr : tap == ChannelPlan::Tap::psp ? pr * pspK : 1.0f;
                    FVO::addWithMultiply (busBuf.getWritePointer (b * 2), src[a][0], g * gl, n);
                    FVO::addWithMultiply (busBuf.getWritePointer (b * 2 + 1), src[a][1], g * gr, n);
                }
            }
            else
            for (int i = 0; i < n; ++i)
            {
                const float sl = xl[i], sr = xr[i];
                peakL = juce::jmax (peakL, std::abs (sl));
                peakR = juce::jmax (peakR, std::abs (sr));
                const float post = st.post.next (k);
                postPkL = juce::jmax (postPkL, std::abs (sl * post));
                postPkR = juce::jmax (postPkR, std::abs (sr * post));
                if (dOut[0]) { dOut[0][i] = sl * post; dOut[1][i] = sr * post; }
                const float pl = st.panL.next (k), pr = st.panR.next (k);
                const float m = post * st.main.next (k);
                mainL[i] += sl * m * pl;
                mainR[i] += sr * m * pr;
                const float cue = st.cue.next (k);
                if (cue != 0)
                {
                    if (cp.cuePre) { cueL[i] += sl * cue; cueR[i] += sr * cue; }
                    else { cueL[i] += sl * cue * pl; cueR[i] += sr * cue * pr; }
                }
                for (int a = 0; a < numActive; ++a)
                {
                    const int b = active[a];
                    const float g = st.sends[(size_t) b].next (k);
                    if (g == 0) continue;
                    // route: panned exactly like Main LR; psp: panned, unity at centre (stereo: balance);
                    // input / pre / post: straight in (mono: both sides; stereo: L to L, R to R)
                    const auto tap = cp.sendTap[(size_t) b];
                    const float pspK = stereo ? 1.0f : sqrt2;
                    const float gl = tap == ChannelPlan::Tap::route ? pl : tap == ChannelPlan::Tap::psp ? pl * pspK : 1.0f;
                    const float gr = tap == ChannelPlan::Tap::route ? pr : tap == ChannelPlan::Tap::psp ? pr * pspK : 1.0f;
                    busBuf.getWritePointer (b * 2)[i] += src[a][0][i] * g * gl;
                    busBuf.getWritePointer (b * 2 + 1)[i] += src[a][1][i] * g * gr;
                }
            }
            // the meter point chosen in Setup: before / after gain, after plugins (here), after fader
            const auto& early = chanEarlyPeaks[(size_t) c];
            switch (plan->meterPoint)
            {
                case 0:  meters[(size_t) c].raise (early[0], early[1]); break;
                case 1:  meters[(size_t) c].raise (early[2], early[3]); break;
                case 3:  meters[(size_t) c].raise (postPkL, postPkR); break;
                default: meters[(size_t) c].raise (peakL, peakR); break;
            }
        }

        // the channels' cue (PFL / AFL) lined up with the buses' cue: a soloed channel and the bus
        // it feeds arrive together, as they do in Main LR
        cueDirectPdc[0].process (cueL, n, mainIn - maxLat);
        cueDirectPdc[1].process (cueR, n, mainIn - maxLat);

        // ------------------------------------------------------------ talkback
        if (plan->talkbackGain > 0 && plan->talkbackInput >= 0 && plan->talkbackInput < ni && inPtrs[plan->talkbackInput])
            for (int b = 0; b < kNumBuses; ++b)
                if (plan->talkbackDest[(size_t) b])
                    for (int side = 0; side < 2; ++side)
                        juce::FloatVectorOperations::addWithMultiply (busBuf.getWritePointer (b * 2 + side), inPtrs[plan->talkbackInput], plan->talkbackGain, n);

        // ------------------------------------------------------------ buses
        // levels: a bus comes after every bus that feeds it (output, send, or a send still fading
        // out). Buses on one level don't feed each other, so their plugin racks can run at once;
        // the summing below stays on this thread, in the same order with one thread or many.
        int level[kNumBuses] {}, depth[kNumBuses] {};
        int maxLevel = 0;
        for (int oi = 0; oi < kNumBuses; ++oi)
        {
            const int b = plan->busOrder[(size_t) oi];
            const auto& bp = plan->buses[(size_t) b];
            maxLevel = juce::jmax (maxLevel, level[b]);
            auto feeds = [&] (int t) { if (t >= 0 && t < kNumBuses && t != b) level[t] = juce::jmax (level[t], level[b] + 1); };
            feeds (bp.to);
            for (int t = 0; t < kNumBuses; ++t)
                if (bp.sendGain[(size_t) t] > 0 || bus[(size_t) b].sends[(size_t) t].cur > 1.0e-6f) feeds (t);
            // sidechain: a bus keyed from this one stays on the same level (not the next: it would
            // wait for every bus of this one), handed out after it, and waits only for its key
            if (plan->isKey[(size_t) (kNumChannels + b)] || plan->isKeyPre[(size_t) (kNumChannels + b)])
                for (int x = 0; x < kNumBuses; ++x)
                    for (auto& r : plan->buses[(size_t) x].inserts)
                        if (r.keyStrip == kNumChannels + b && x != b && keyedAfter (plan, b, x))
                        {
                            if (level[x] < level[b]) { level[x] = level[b]; depth[x] = depth[b] + 1; }
                            else if (level[x] == level[b]) depth[x] = juce::jmax (depth[x], depth[b] + 1);
                        }
        }
        for (int b = 0; b < kNumBuses; ++b) { busLevel[(size_t) b] = level[b]; busDepth[(size_t) b] = depth[b]; }
        int levelStart[kNumBuses + 1] {};
        int busList[kNumBuses]; // by level, in processing order: how the buses are summed (fixed)
        {
            int at = 0;
            for (int L = 0; L <= maxLevel; ++L)
            {
                levelStart[L] = at;
                for (int oi = 0; oi < kNumBuses; ++oi)
                    if (const int b = plan->busOrder[(size_t) oi]; level[b] == L) busList[at++] = b;
            }
            levelStart[maxLevel + 1] = at;
            // the racks are handed out most expensive first within each level
            float cost[kNumBuses];
            for (int b = 0; b < kNumBuses; ++b) cost[b] = stripCost (plan->buses[(size_t) b].inserts);
            for (int L = 0; L <= maxLevel; ++L)
            {
                int rack[kNumBuses];
                const int first = levelStart[L], count = levelStart[L + 1] - first;
                for (int i = 0; i < count; ++i) rack[i] = busList[first + i];
                // key sources before the buses keyed from them, then the most expensive first
                auto ahead = [&] (int a, int b) { return depth[a] != depth[b] ? depth[a] < depth[b] : cost[a] > cost[b]; };
                for (int i = 1; i < count; ++i)
                    for (int j = i; j > 0 && ahead (rack[j], rack[j - 1]); --j) std::swap (rack[j], rack[j - 1]);
                for (int i = 0; i < count; ++i) order[(size_t) (kNumChannels + first + i)].store (kNumChannels + rack[i], std::memory_order_relaxed);
            }
        }
        for (int L = 0; L <= maxLevel; ++L)
        {
            const int first = levelStart[L], count = levelStart[L + 1] - first;
            // workers only when at least two buses on this level have plugins to run
            int racks = 0;
            for (int i = first; i < first + count; ++i)
            {
                const int b = order[(size_t) (kNumChannels + i)].load (std::memory_order_relaxed) - kNumChannels;
                for (auto& r : plan->buses[(size_t) b].inserts)
                    if (r.insert && ! r.insert->bypass.load (std::memory_order_relaxed)) { ++racks; break; }
            }
            const bool par = pool != nullptr && racks >= 2 && ! parallelOff.load (std::memory_order_relaxed);
            runRound (kNumChannels + first, count, par);
            for (int i = first; i < first + count; ++i)
            {
                const int b = busList[i];
                busReady[(size_t) b] = stripState[(size_t) (kNumChannels + b)].load (std::memory_order_acquire) == (stripRoundGen[(size_t) (kNumChannels + b)] << 1);
            }
          for (int bi = first; bi < first + count; ++bi)
          {
            const int b = busList[bi];
            auto& st = bus[(size_t) b];
            const auto& bp = plan->buses[(size_t) b];
            float* lr[2] = { busBuf.getWritePointer (b * 2), busBuf.getWritePointer (b * 2 + 1) };
            if (! busReady[(size_t) b]) // its plugins stalled on a worker: silent this block
                for (int side = 0; side < 2; ++side) juce::FloatVectorOperations::clear (lr[side], n);
            st.out.set (bp.out);
            st.cuePre.set (bp.cuePre);
            st.cuePost.set (bp.cuePost);
            // its cue reaches the cue bus delayed by what the slowest path into Main LR adds after it
            const int cueDelay = juce::jlimit (0, pdcCap, mainIn - outLat[b]);
            // bus-to-bus sends (only ever to buses processed later); a send just turned off fades out first
            int tgt[kNumBuses], tdel[kNumBuses], nt = 0;
            bool sendsSteady = true;
            for (int t = 0; t < kNumBuses; ++t)
            {
                auto& sm = st.sends[(size_t) t];
                sm.set (bp.sendGain[(size_t) t]);
                if (bp.sendGain[(size_t) t] > 0 || sm.cur > 1.0e-6f)
                {
                    tgt[nt] = t;
                    tdel[nt++] = juce::jlimit (0, pdcCap, inLat[t] - outLat[b]);
                    sendsSteady = sendsSteady && sm.settled();
                }
                else sm.cur = 0;
            }
            using FVO = juce::FloatVectorOperations;
            auto absMax = [n] (const float* x) { const auto r = FVO::findMinAndMax (x, n); return juce::jmax (-r.getStart(), r.getEnd()); };
            const bool steady = st.out.settled() && st.cuePre.settled() && st.cuePost.settled() && sendsSteady;
            // an unused bus (nothing in, no plugins: most of the 48) is silence all the way through;
            // its lines already hold only zeros, so it costs next to nothing and changes nothing
            // (a bus with sends on to other buses takes the full path: its lines' tails feed them)
            const bool silent = steady && nt == 0 && bp.inserts.empty() && absMax (lr[0]) == 0.0f && absMax (lr[1]) == 0.0f;
            float* tmp[2] = { busTmp.getWritePointer (0), busTmp.getWritePointer (1) };
            if (silent)
            {
                meters[(size_t) (kNumChannels + b)].raise (0, 0);
                for (int side = 0; side < 2; ++side)
                {
                    FVO::clear (tmp[side], n);
                    if (st.cuePdc[(size_t) side].processSilent (tmp[side], n, cueDelay)) FVO::add (side ? cueR : cueL, tmp[side], n);
                    st.preLine[(size_t) side].writeSilent (n);
                    st.postLine[(size_t) side].writeSilent (n);
                }
                if (bp.to != -1)
                {
                    const int target = bp.to == -2 ? mainIn : inLat[bp.to];
                    const int od = juce::jlimit (0, pdcCap, target - outLat[b]);
                    for (int side = 0; side < 2; ++side)
                    {
                        FVO::clear (tmp[side], n);
                        float* dst = bp.to == -2 ? mainFromBuses.getWritePointer (side) : busFeed.getWritePointer (bp.to * 2 + side);
                        if (st.outPdc[(size_t) side].processSilent (tmp[side], n, od)) FVO::add (dst, tmp[side], n);
                    }
                }
                continue;
            }
            for (int side = 0; side < 2; ++side) busPre.copyFrom (side, 0, lr[side], n);
            float pl = 0, pr = 0;
            if (steady)
            {
                // nothing moving: whole-block gains
                const float g = st.out.cur, cpre = st.cuePre.cur, cpost = st.cuePost.cur;
                for (int side = 0; side < 2; ++side)
                {
                    float* q = tmp[side];
                    if (cpre != 0) FVO::multiply (q, lr[side], cpre, n); else FVO::clear (q, n);
                    FVO::multiply (lr[side], g, n);
                    if (cpost != 0) FVO::addWithMultiply (q, lr[side], cpost, n);
                    if (cpre != 0 || cpost != 0)
                    {
                        st.cuePdc[(size_t) side].process (q, n, cueDelay);
                        FVO::add (side ? cueR : cueL, q, n);
                    }
                    else if (st.cuePdc[(size_t) side].processSilent (q, n, cueDelay))
                        FVO::add (side ? cueR : cueL, q, n);
                }
                pl = absMax (lr[0]);
                pr = absMax (lr[1]);
            }
            else
            for (int i = 0; i < n; ++i)
            {
                const float cpre = st.cuePre.next (k);
                float qL = lr[0][i] * cpre, qR = lr[1][i] * cpre;
                const float g = st.out.next (k);
                lr[0][i] *= g;
                lr[1][i] *= g;
                const float cpost = st.cuePost.next (k);
                qL += lr[0][i] * cpost;
                qR += lr[1][i] * cpost;
                qL = st.cuePdc[0].run (qL, cueDelay);
                qR = st.cuePdc[1].run (qR, cueDelay);
                cueL[i] += qL;
                cueR[i] += qR;
                pl = juce::jmax (pl, std::abs (lr[0][i]));
                pr = juce::jmax (pr, std::abs (lr[1][i]));
            }
            meters[(size_t) (kNumChannels + b)].raise (pl, pr);
            if (plan->kMeter) // Intelligence: how wide and how wet each group is (mid / side after the fader)
            {
                double sm = 0, ss = 0;
                for (int i = 0; i < n; ++i)
                {
                    const double l = lr[0][i], r = lr[1][i];
                    sm += 0.25 * (l + r) * (l + r);
                    ss += 0.25 * (l - r) * (l - r);
                }
                auto& bs = busSpace[(size_t) b];
                float c0 = bs.mid.load (std::memory_order_relaxed);
                while (! bs.mid.compare_exchange_weak (c0, c0 + (float) sm, std::memory_order_relaxed)) {}
                float c1 = bs.side.load (std::memory_order_relaxed);
                while (! bs.side.compare_exchange_weak (c1, c1 + (float) ss, std::memory_order_relaxed)) {}
                bs.samples.fetch_add (n, std::memory_order_relaxed);
            }

            // the lines always run, so a send that is turned on starts from current audio
            if (nt == 0)
                for (int side = 0; side < 2; ++side)
                {
                    st.preLine[(size_t) side].write (busPre.getReadPointer (side), n);
                    st.postLine[(size_t) side].write (lr[side], n);
                }
            else
            {
                const float* pre[2] = { busPre.getReadPointer (0), busPre.getReadPointer (1) };
                for (int i = 0; i < n; ++i)
                {
                    for (int side = 0; side < 2; ++side)
                    {
                        st.preLine[(size_t) side].push (pre[side][i]);
                        st.postLine[(size_t) side].push (lr[side][i]);
                    }
                    for (int j = 0; j < nt; ++j)
                    {
                        const int t = tgt[j];
                        const float g = st.sends[(size_t) t].next (k);
                        auto& line = bp.sendPre[(size_t) t] ? st.preLine : st.postLine;
                        for (int side = 0; side < 2; ++side)
                            busFeed.getWritePointer (t * 2 + side)[i] += line[(size_t) side].at (tdel[j]) * g;
                    }
                    for (int side = 0; side < 2; ++side) { st.preLine[(size_t) side].advance(); st.postLine[(size_t) side].advance(); }
                }
            }

            // on to Main LR or the next bus, delayed to line up with the other paths into it
            if (bp.to != -1)
            {
                const int target = bp.to == -2 ? mainIn : inLat[bp.to];
                const int od = juce::jlimit (0, pdcCap, target - outLat[b]);
                for (int side = 0; side < 2; ++side)
                {
                    float* dst = bp.to == -2 ? mainFromBuses.getWritePointer (side) : busFeed.getWritePointer (bp.to * 2 + side);
                    float* t = busPre.getWritePointer (side); // free again: its sends are done
                    FVO::copy (t, lr[side], n);
                    st.outPdc[(size_t) side].process (t, n, od);
                    FVO::add (dst, t, n);
                }
            }
          }
        }

        // ------------------------------------------------------------ main
        {
            // channels straight to Main LR, lined up with the bus paths, plus the buses
            mainDirectPdc[0].process (mainL, n, mainIn - maxLat);
            mainDirectPdc[1].process (mainR, n, mainIn - maxLat);
            juce::FloatVectorOperations::add (mainL, mainFromBuses.getReadPointer (0), n);
            juce::FloatVectorOperations::add (mainR, mainFromBuses.getReadPointer (1), n);
            float* lr[2] = { mainL, mainR };
            int mainLatSoFar = mainIn;
            for (auto& r : plan->main.inserts)
                if (r.insert)
                {
                    const float* kp[2] {};
                    float kg = 1;
                    int kd = 0;
                    const bool k = keyFor (r, -1, mainLatSoFar, kp, kg, kd);
                    r.insert->process (lr, 2, n, k ? kp : nullptr, 2, kg, kd);
                    mainLatSoFar += r.insert->getLatency();
                }
            const int d = (int) (plan->main.delayMs * 0.001 * sampleRate);
            mainOut.set (plan->main.out);
            float pl = 0, pr = 0;
            for (int i = 0; i < n; ++i)
            {
                mainL[i] = mainDelay[0].run (mainL[i], d);
                mainR[i] = mainDelay[1].run (mainR[i], d);
                const float g = mainOut.next (k);
                mainL[i] *= g;
                mainR[i] *= g;
                pl = juce::jmax (pl, std::abs (mainL[i]));
                pr = juce::jmax (pr, std::abs (mainR[i]));
            }
            // true-peak metering of the final program (after inserts, delay and fader)
            float tpl = 0, tpr = 0;
            pl = pr = 0;
            for (int i = 0; i < n; ++i)
            {
                tpl = juce::jmax (tpl, outTp[0].process (mainL[i]));
                tpr = juce::jmax (tpr, outTp[1].process (mainR[i]));
                pl = juce::jmax (pl, std::abs (mainL[i]));
                pr = juce::jmax (pr, std::abs (mainR[i]));
            }
            if (tpl > mainTruePeak[0].load (std::memory_order_relaxed)) mainTruePeak[0].store (tpl, std::memory_order_relaxed);
            if (tpr > mainTruePeak[1].load (std::memory_order_relaxed)) mainTruePeak[1].store (tpr, std::memory_order_relaxed);
            meters[kMeterMain].raise (pl, pr);
            loudness.process (mainL, mainR, n);
            if (rec != nullptr && rec->program)
            {
                const float* pg[2] = { mainL, mainR };
                if (! rec->program->write (pg, n)) rec->overrun.store (true, std::memory_order_relaxed);
            }
        }

        // ------------------------------------------------------------ monitor
        {
            const float* srcL = mainL;
            const float* srcR = mainR;
            if (plan->monitorSource == -3) { srcL = cueL; srcR = cueR; }
            else if (plan->monitorSource >= 0 && plan->monitorSource < kNumBuses)
            {
                srcL = busBuf.getReadPointer (plan->monitorSource * 2);
                srcR = busBuf.getReadPointer (plan->monitorSource * 2 + 1);
            }
            monGain.set (plan->monitorGain);
            float* ml = monBuf.getWritePointer (0);
            float* mr = monBuf.getWritePointer (1);
            float pl = 0, pr = 0;
            for (int i = 0; i < n; ++i)
            {
                const float g = monGain.next (k);
                ml[i] = srcL[i] * g;
                mr[i] = srcR[i] * g;
                pl = juce::jmax (pl, std::abs (ml[i]));
                pr = juce::jmax (pr, std::abs (mr[i]));
            }
            meters[kMeterMonitor].raise (pl, pr);
        }

        // ------------------------------------------------------------ output patch
        for (int o = 0; o < no; ++o)
        {
            if (! outPtrs[o]) continue;
            const OutputRoute r = o < (int) plan->outputs.size() ? plan->outputs[(size_t) o] : OutputRoute {};
            const float* src = nullptr;
            const int side = juce::jlimit (0, 1, r.side);
            if (r.chan >= 0)
            {
                // a channel's direct out: silent while the strip is idle (nothing patched)
                if (r.chan < kNumChannels && plan->channels[(size_t) r.chan].directTap >= 0 && stripReady[(size_t) r.chan])
                    src = directBuf.getReadPointer (r.chan * 2 + side);
            }
            else if (r.source == -2) src = mainBuf.getReadPointer (side);
            else if (r.source == -1) src = monBuf.getReadPointer (side);
            else if (r.source >= 0 && r.source < kNumBuses) src = busBuf.getReadPointer (r.source * 2 + side);
            if (src) juce::FloatVectorOperations::copy (outPtrs[o], src, n);
            else juce::FloatVectorOperations::clear (outPtrs[o], n);
        }
        if (rolling) transportPos.store (pos + n, std::memory_order_relaxed);
        if (rec != nullptr) rec->samplesWritten.fetch_add (n, std::memory_order_relaxed);
        offset += n;
    }
    blocksDone.fetch_add (1, std::memory_order_release);
}

/** Bus `dst` is keyed from bus `src`: only usable when src is processed first (earlier in the bus
    order, so it can be put on an earlier level without disturbing the routing levels). */
bool Mixer::keyedAfter (const MixPlan* plan, int src, int dst) noexcept
{
    for (int oi = 0; oi < kNumBuses; ++oi)
    {
        const int b = plan->busOrder[(size_t) oi];
        if (b == src) return true;
        if (b == dst) return false;
    }
    return false;
}

/** The sidechain key for insert `r` on strip `dst` (channel c, kNumChannels + bus, -1 Main LR):
    the source strip's signal after its rack this block, if the source has already run. */
bool Mixer::keyFor (const InsertRef& r, int dst, int dstLat, const float* (&ptr)[2], float& gain, int& keyDelay) const noexcept
{
    keyDelay = 0;
    const int src = r.keyStrip;
    const auto* plan = block.plan;
    if (src < 0 || src >= kNumStrips || plan == nullptr) return false;
    const bool pre = r.keyPreRack;
    if (! (pre ? plan->isKeyPre : plan->isKey)[(size_t) src]) return false;
    bool ready, wait = false;
    if (dst < 0) ready = true;                                   // Main LR runs after everything
    else if (dst < kNumChannels)
    {
        // channels run in one round, key sources handed out first: wait for this one
        ready = wait = src < kNumChannels && plan->chanLevel[(size_t) src] < plan->chanLevel[(size_t) dst];
    }
    else if (src < kNumChannels) ready = true;                   // channels run before buses
    else
    {
        // a bus keyed from a bus: an earlier level is done; on the same level it was handed out first
        const int sb = src - kNumChannels, db = dst - kNumChannels;
        const int ls = busLevel[(size_t) sb], ld = busLevel[(size_t) db];
        ready = ls < ld || (ls == ld && busDepth[(size_t) sb] < busDepth[(size_t) db]);
        wait = ls == ld;
    }
    if (! ready) return false;
    if (wait && ! waitForKey (src, pre)) return false;
    if (src < kNumChannels && dst >= kNumChannels && ! stripReady[(size_t) src]) return false; // a silent / stalled channel
    const auto& buf = pre ? keyPreBuf : keyBuf;
    ptr[0] = buf.getReadPointer (src * 2);
    ptr[1] = buf.getReadPointer (src * 2 + 1);
    gain = pre || ! r.keyPost ? 1.0f : src < kNumChannels ? plan->channels[(size_t) src].post : plan->buses[(size_t) (src - kNumChannels)].out;
    // the key leaves its source before or after the source's plugins; delay it to meet the audio here
    const int keyLat = pre ? (src < kNumChannels ? 0 : block.inLat[src - kNumChannels])
                           : (src < kNumChannels ? block.chanLat[src] : blockOutLat[(size_t) (src - kNumChannels)]);
    keyDelay = juce::jmax (0, dstLat - keyLat);
    return true;
}

/** Add a block of a channel's pre-gain source to its input stats (one writer per channel). */
static void addInputStat (Mixer::InputStat& st, const float* l, const float* r, int n) noexcept
{
    float sq = 0, pk = 0;
    for (int i = 0; i < n; ++i)
    {
        const float a = l ? l[i] : 0.0f, b = r ? r[i] : a;
        sq += 0.5f * (a * a + b * b);
        pk = juce::jmax (pk, std::abs (a), std::abs (b));
    }
    float cur = st.sumSq.load (std::memory_order_relaxed);
    while (! st.sumSq.compare_exchange_weak (cur, cur + sq, std::memory_order_relaxed)) {}
    float p = st.peak.load (std::memory_order_relaxed);
    while (pk > p && ! st.peak.compare_exchange_weak (p, pk, std::memory_order_relaxed)) {}
    st.samples.fetch_add (n, std::memory_order_relaxed);
}

float Mixer::stripCost (const std::vector<InsertRef>& inserts) noexcept
{
    float c = 0;
    for (auto& r : inserts)
        if (r.insert && ! r.insert->bypass.load (std::memory_order_relaxed)) c += 1.0f + r.insert->recentTicks.load (std::memory_order_relaxed);
    return c;
}

bool Mixer::waitForKey (int src, bool preRack) const noexcept
{
    const uint32_t gen = stripRoundGen[(size_t) src];
    // done: the whole strip (or, for a key before its plugins, just that far)
    auto done = [&] {
        return stripState[(size_t) src].load (std::memory_order_acquire) == (gen << 1)
            || (preRack && keyPreGen[(size_t) src].load (std::memory_order_acquire) == gen);
    };
    if (! done())
    {
        // it's on another thread right now (sources are handed out before the strips they key):
        // wait for it, up to the stall limit (a hung plugin there: no key this block)
        const auto deadline = juce::Time::getHighResolutionTicks() + juce::Time::secondsToHighResolutionTicks (kStallSeconds);
        while (! done())
        {
            if (juce::Time::getHighResolutionTicks() > deadline) return false;
            std::this_thread::yield();
        }
    }
    // a channel with nothing patched skips its processing: no fresh key in the buffer this block
    if (src < kNumChannels && stripState[(size_t) src].load (std::memory_order_acquire) == (gen << 1)) return stripActive[(size_t) src];
    return true;
}

uint32_t Mixer::nextGeneration() noexcept
{
    // generations only grow; near the top (days of running, several rounds a block) start again
    // from 1 with every claim reset: safe between rounds unless a strip is still stuck on a worker
    if (blockGen >= 0x7fffff00u && stuckStrips.load() == 0)
    {
        for (auto& st : stripState) st.store (0, std::memory_order_relaxed);
        blockGen = 0;
    }
    blockGen = (blockGen + 1) & 0x7fffffffu;
    if (blockGen == 0) blockGen = 1;
    return blockGen;
}

void Mixer::runRound (int first, int count, bool parallel) noexcept
{
    if (count <= 0) return;
    // a new generation for this round; claims for older rounds can no longer succeed
    const uint32_t gen = nextGeneration();
    roundGen = gen;
    for (int i = first; i < first + count; ++i)
        if (const int c = order[(size_t) i].load (std::memory_order_relaxed); c >= 0 && c < kNumStrips) stripRoundGen[(size_t) c] = gen;
    openGen.store (gen, std::memory_order_release);
    if (parallel)
    {
        pool->open (first, count, gen);
        pool->work (0);
    }
    // anything nobody took (and everything, on one thread)
    for (int i = first; i < first + count; ++i)
        if (const int c = order[(size_t) i].load (std::memory_order_relaxed); claimStrip (c, gen)) runStrip (c, gen, 0);
    if (! parallel) return;
    // wait for the strips workers are still on; a strip that doesn't finish in time is
    // left out of this block (silent) instead of freezing the whole console
    const auto deadline = juce::Time::getHighResolutionTicks() + juce::Time::secondsToHighResolutionTicks (kStallSeconds);
    for (int i = first; i < first + count; ++i)
    {
        const int c = order[(size_t) i].load (std::memory_order_relaxed);
        for (;;)
        {
            const uint32_t s = stripState[(size_t) c].load (std::memory_order_acquire);
            if (s == (gen << 1)) break;                                                     // done
            if ((s & 1u) == 0) { if (claimStrip (c, gen)) runStrip (c, gen, 0); continue; } // given back
            if ((s >> 1) != gen) break;                                                     // still stuck from an earlier round
            if (juce::Time::getHighResolutionTicks() > deadline)
            {
                if (! stripStuck[(size_t) c].exchange (true, std::memory_order_acq_rel))
                    stuckStrips.fetch_add (1, std::memory_order_acq_rel);
                // which plugin: the one a worker is still inside (copied: the plugin may go away)
                stalledTag.text[0] = 0;
                for (int w = 0; w < crash::kMaxWorkers; ++w)
                    if (const auto* t = crash::workerTag (w)) { stalledTag = *t; break; }
                stalledStrip.store (c, std::memory_order_release);
                parallelOff.store (true, std::memory_order_relaxed); // back to one thread
                break;
            }
            std::this_thread::yield();
        }
    }
    pool->close();
}

void Mixer::processBusStrip (int b) noexcept
{
    const auto* plan = block.plan;
    const int n = block.n;
    auto& st = bus[(size_t) b];
    const auto& bp = plan->buses[(size_t) b];
    float* lr[2] = { busBuf.getWritePointer (b * 2), busBuf.getWritePointer (b * 2 + 1) };
    // nothing in and no plugins (an unused bus): silence through its delays, at next to no cost
    if (bp.inserts.empty() && ! plan->isKey[(size_t) (kNumChannels + b)] && ! plan->isKeyPre[(size_t) (kNumChannels + b)])
    {
        auto silentBlock = [n] (const float* x) { const auto r = juce::FloatVectorOperations::findMinAndMax (x, n); return r.getStart() == 0.0f && r.getEnd() == 0.0f; };
        bool quiet = true;
        for (int side = 0; side < 2 && quiet; ++side)
            quiet = silentBlock (lr[side]) && silentBlock (busFeed.getReadPointer (b * 2 + side));
        if (quiet)
        {
            const int d = (int) (bp.delayMs * 0.001 * sampleRate);
            for (int side = 0; side < 2; ++side)
            {
                // lr is all zeros; a line still holding audio hands back its tail (then runs as usual)
                const bool tail1 = st.chanPdc[(size_t) side].processSilent (lr[side], n, block.inLat[b] - block.maxLat);
                if (tail1) st.delay[(size_t) side].process (lr[side], n, d);
                else st.delay[(size_t) side].processSilent (lr[side], n, d);
            }
            return;
        }
    }
    // channel part delayed to line up with other buses feeding this one, then add those
    for (int side = 0; side < 2; ++side) st.chanPdc[(size_t) side].process (lr[side], n, block.inLat[b] - block.maxLat);
    for (int side = 0; side < 2; ++side)
        juce::FloatVectorOperations::add (lr[side], busFeed.getReadPointer (b * 2 + side), n);
    const int d = (int) (bp.delayMs * 0.001 * sampleRate);
    for (int side = 0; side < 2; ++side) st.delay[(size_t) side].process (lr[side], n, d);
    if (plan->isKeyPre[(size_t) (kNumChannels + b)]) // its input keys a plugin elsewhere: ready now, before its own rack
    {
        for (int side = 0; side < 2; ++side) juce::FloatVectorOperations::copy (keyPreBuf.getWritePointer ((kNumChannels + b) * 2 + side), lr[side], n);
        keyPreGen[(size_t) (kNumChannels + b)].store (stripRoundGen[(size_t) (kNumChannels + b)], std::memory_order_release);
    }
    int busLatSoFar = block.inLat[b];
    for (auto& r : bp.inserts)
        if (r.insert)
        {
            const float* kp[2] {};
            float kg = 1;
            int kd = 0;
            const bool k = keyFor (r, kNumChannels + b, busLatSoFar, kp, kg, kd);
            r.insert->process (lr, 2, n, k ? kp : nullptr, 2, kg, kd);
            busLatSoFar += r.insert->getLatency();
        }
    if (plan->isKey[(size_t) (kNumChannels + b)]) // its signal after the rack keys a plugin elsewhere
        for (int side = 0; side < 2; ++side) juce::FloatVectorOperations::copy (keyBuf.getWritePointer ((kNumChannels + b) * 2 + side), lr[side], n);
}

void Mixer::processChannelStrip (int c, Scratch& sc) noexcept
{
    const auto& bk = block;
    MixPlan* plan = bk.plan;
    const float* const* inPtrs = bk.in;
    const int ni = bk.numIn, n = bk.n, maxLat = bk.maxLat;
    const juce::int64 pos = bk.pos;
    const bool rolling = bk.rolling;
    RecordSession* rec = bk.rec;
    const int* chanLat = bk.chanLat;
    float* raw[2] = { sc.raw.getWritePointer (0), sc.raw.getWritePointer (1) };
    auto recordChannel = [rec, &raw, n] (int ch) noexcept {
        if (rec == nullptr || ch >= (int) rec->channel.size() || ! rec->channel[(size_t) ch]) return;
        if (! rec->channel[(size_t) ch]->write (raw, n)) rec->overrun.store (true, std::memory_order_relaxed);
    };
    auto& st = ch[(size_t) c];
    const auto& cp = plan->channels[(size_t) c];
    const float panAngle = (cp.pan + 1.0f) * juce::MathConstants<float>::pi * 0.25f;
    st.post.set (cp.post);
    st.main.set (cp.mainGain);
    // mono: equal-power pan; stereo: balance (unity at centre, the far side turns down)
    st.panL.set (cp.stereo ? juce::jmin (1.0f, 1.0f - cp.pan) : std::cos (panAngle));
    st.panR.set (cp.stereo ? juce::jmin (1.0f, 1.0f + cp.pan) : std::sin (panAngle));
    st.cue.set (cp.cue);
    for (int b = 0; b < kNumBuses; ++b) st.sends[(size_t) b].set (cp.sendGain[(size_t) b]);

    if (cp.source == ChannelPlan::Source::none && ! cp.playback && cp.inserts.empty())
    {
        meters[(size_t) c].raise (0, 0);
        if (rec != nullptr)
        {
            // an armed channel with nothing patched still records silence (tracks stay aligned)
            juce::FloatVectorOperations::clear (raw[0], n);
            juce::FloatVectorOperations::clear (raw[1], n);
            recordChannel (c);
        }
        stripActive[(size_t) c] = false;
        return; // nothing patched: skip DSP
    }

    const bool stereo = cp.stereo;
    const int nch = stereo ? 2 : 1;
    float* xs[2] = { chanBuf.getWritePointer (c * 2), chanBuf.getWritePointer (c * 2 + 1) };
    const int delaySamples = (int) (cp.delayMs * 0.001 * sampleRate);
    const uint32_t taps = cp.tapMask;
    auto tapPtr = [this, c] (int side, int slot) { return tapBuf.getWritePointer ((c * 2 + side) * kMaxInserts + slot); };
    float* tapIn[2] = { (taps & 1u) ? tapPtr (0, 0) : nullptr, (taps & 1u) && stereo ? tapPtr (1, 0) : nullptr };
    const bool inR = stereo && cp.source == ChannelPlan::Source::input && ! cp.playback;
    // playback (virtual soundcheck): the channel's clips replace its source while the transport runs
    const bool play = cp.playback;
    float* pb[2] = { sc.play.getWritePointer (0), sc.play.getWritePointer (1) };
    if (play)
    {
        if (rolling && ! cp.clips.empty()) readClips (cp, pb, n, pos, sc.read);
        else { juce::FloatVectorOperations::clear (pb[0], n); juce::FloatVectorOperations::clear (pb[1], n); }
    }
    const bool rec1 = rec != nullptr && c < (int) rec->channel.size() && rec->channel[(size_t) c] != nullptr;
    float inPkL = 0, inPkR = 0, gainPkL = 0, gainPkR = 0; // meter points ahead of the rack
    float testSq = 0; // the test sources' power, for the input stats
    // Channels have no built-in processing: input gain/polarity and delay, then the plugin rack.
    if (play || cp.source == ChannelPlan::Source::input)
    {
        // a block at a time (interface inputs and playback; the test sources run sample by sample)
        const float* s0 = play ? pb[0] : (cp.inputChannel >= 0 && cp.inputChannel < ni ? inPtrs[cp.inputChannel] : nullptr);
        const float* s1 = s0;
        if (play) s1 = stereo ? pb[1] : pb[0];
        else if (inR) s1 = cp.inputChannelR >= 0 && cp.inputChannelR < ni ? inPtrs[cp.inputChannelR] : nullptr;
        auto absMax = [n] (const float* x) {
            if (x == nullptr) return 0.0f;
            const auto r = juce::FloatVectorOperations::findMinAndMax (x, n);
            return juce::jmax (-r.getStart(), r.getEnd());
        };
        inPkL = absMax (s0);
        inPkR = absMax (s1);
        addInputStat (inputStats[(size_t) c], s0, stereo ? s1 : s0, n);
        if (rec1)
        {
            if (s0) juce::FloatVectorOperations::copy (raw[0], s0, n); else juce::FloatVectorOperations::clear (raw[0], n);
            if (s1) juce::FloatVectorOperations::copy (raw[1], s1, n); else juce::FloatVectorOperations::clear (raw[1], n);
        }
        // |x * g| peaks at |peak of x| * |g| (rounding keeps the order), so no second pass
        gainPkL = inPkL * std::abs (cp.gain);
        gainPkR = inPkR * std::abs (cp.gain);
        for (int sd = 0; sd < nch; ++sd)
        {
            const float* x = sd ? s1 : s0;
            if (x) juce::FloatVectorOperations::multiply (xs[sd], x, cp.gain, n);
            else juce::FloatVectorOperations::clear (xs[sd], n);
            if (tapIn[sd]) juce::FloatVectorOperations::copy (tapIn[sd], xs[sd], n); // INPUT tap: gain only
            st.delay[(size_t) sd].process (xs[sd], n, delaySamples);
        }
    }
    else
    for (int i = 0; i < n; ++i)
    {
        // the source before gain: what a recording captures, and what playback replaces
        const float src = play ? pb[0][i] : sourceSample (st, cp, inPtrs, ni, i);
        float srcR = src; // test sources: the same signal on both sides
        if (play) srcR = stereo ? pb[1][i] : src;
        else if (inR) srcR = cp.inputChannelR >= 0 && cp.inputChannelR < ni && inPtrs[cp.inputChannelR] ? inPtrs[cp.inputChannelR][i] : 0.0f;
        if (rec1) { raw[0][i] = src; raw[1][i] = srcR; }
        float smp = src * cp.gain;
        float smpR = srcR * cp.gain;
        inPkL = juce::jmax (inPkL, std::abs (src));
        inPkR = juce::jmax (inPkR, std::abs (srcR));
        testSq += 0.5f * (src * src + srcR * srcR);
        gainPkL = juce::jmax (gainPkL, std::abs (smp));
        gainPkR = juce::jmax (gainPkR, std::abs (smpR));
        if (tapIn[0]) tapIn[0][i] = smp; // INPUT tap: gain only
        if (tapIn[1]) tapIn[1][i] = smpR;
        smp = st.delay[0].run (smp, delaySamples);
        if (stereo) smpR = st.delay[1].run (smpR, delaySamples);
        xs[0][i] = smp;
        if (stereo) xs[1][i] = smpR;
    }
    if (rec1) recordChannel (c);
    if (! (play || cp.source == ChannelPlan::Source::input)) // test sources (the block path counted its own)
    {
        auto& is = inputStats[(size_t) c];
        float cur = is.sumSq.load (std::memory_order_relaxed);
        while (! is.sumSq.compare_exchange_weak (cur, cur + testSq, std::memory_order_relaxed)) {}
        const float pk = juce::jmax (inPkL, inPkR);
        float p = is.peak.load (std::memory_order_relaxed);
        while (pk > p && ! is.peak.compare_exchange_weak (p, pk, std::memory_order_relaxed)) {}
        is.samples.fetch_add (n, std::memory_order_relaxed);
    }
    chanEarlyPeaks[(size_t) c] = { inPkL, stereo ? inPkR : inPkL, gainPkL, stereo ? gainPkR : gainPkL };
    if (plan->isKeyPre[(size_t) c]) // its signal before the rack keys a plugin elsewhere
    {
        for (int sd = 0; sd < 2; ++sd) juce::FloatVectorOperations::copy (keyPreBuf.getWritePointer (c * 2 + sd), xs[stereo ? sd : 0], n);
        keyPreGen[(size_t) c].store (stripRoundGen[(size_t) c], std::memory_order_release);
    }
    // the rack, capturing mid-rack PRE taps (after k plugins) on the way
    int latSoFar = 0;
    int tapLat[kMaxInserts] {};
    for (int slot = 0; slot < (int) cp.inserts.size(); ++slot)
    {
        if (slot > 0 && slot < kMaxInserts && (taps & (1u << slot)))
        {
            for (int sd = 0; sd < nch; ++sd) juce::FloatVectorOperations::copy (tapPtr (sd, slot), xs[sd], n);
            tapLat[slot] = latSoFar;
        }
        if (auto& r = cp.inserts[(size_t) slot]; r.insert)
        {
            const float* kp[2] {};
            float kg = 1;
            int kd = 0;
            const bool k = keyFor (r, c, latSoFar, kp, kg, kd);
            r.insert->process (xs, nch, n, k ? kp : nullptr, 2, kg, kd);
            latSoFar += r.insert->getLatency();
        }
    }
    if (plan->kMeter) // Intelligence: its loudness after the plugins (K-weighted power, summed over its sides)
    {
        double sq = 0;
        for (int sd = 0; sd < nch; ++sd)
        {
            auto& z = st.kz[(size_t) sd];
            const float* x = xs[sd];
            for (int i = 0; i < n; ++i)
            {
                double v = x[i];
                double y = kShelf[0] * v + z[0];
                z[0] = kShelf[1] * v - kShelf[3] * y + z[1];
                z[1] = kShelf[2] * v - kShelf[4] * y;
                v = y;
                y = kHp[0] * v + z[2];
                z[2] = kHp[1] * v - kHp[3] * y + z[3];
                z[3] = kHp[2] * v - kHp[4] * y;
                sq += y * y;
            }
        }
        auto& ks = kStats[(size_t) c];
        float cur = ks.sumSq.load (std::memory_order_relaxed);
        while (! ks.sumSq.compare_exchange_weak (cur, cur + (float) sq, std::memory_order_relaxed)) {}
        ks.samples.fetch_add (n, std::memory_order_relaxed);
        tone.push (c, xs[0], nch > 1 ? xs[1] : nullptr, n); // and its tone (the FFTs run on the message thread)
    }
    if (plan->isKey[(size_t) c]) // its signal after the rack keys a plugin elsewhere (sidechain)
        for (int sd = 0; sd < 2; ++sd) juce::FloatVectorOperations::copy (keyBuf.getWritePointer (c * 2 + sd), xs[stereo ? sd : 0], n);
    const int comp = maxLat - chanLat[c];
    for (int sd = 0; sd < nch; ++sd) st.pdc[(size_t) sd].process (xs[sd], n, comp);
    // earlier taps get the rest of the delay, so every tap stays in time with everything else
    for (int slot = 0; slot < kMaxInserts; ++slot)
    {
        if (! (taps & (1u << slot))) continue;
        const int tc = juce::jlimit (0, 16000, maxLat - tapLat[slot]);
        if (tc > 0)
            for (int sd = 0; sd < nch; ++sd)
            {
                float* t = tapPtr (sd, slot);
                for (int i = 0; i < n; ++i) t[i] = st.tapPdc[(size_t) sd][(size_t) slot].run (t[i], tc);
            }
    }
    stripActive[(size_t) c] = true;
}


void Mixer::readClips (const ChannelPlan& cp, float* const* dst, int n, juce::int64 pos, juce::AudioBuffer<float>& readBuf) noexcept
{
    juce::FloatVectorOperations::clear (dst[0], n);
    juce::FloatVectorOperations::clear (dst[1], n);
    const double sr = sampleRate;
    for (const auto& clip : cp.clips)
    {
        const auto* f = clip.src.get();
        if (f == nullptr || f->reader == nullptr || f->sampleRate <= 0) continue;
        // the part of this block the clip covers (in device samples)
        const auto a = juce::jmax (pos, (juce::int64) std::ceil (clip.start * sr));
        const auto b = juce::jmin (pos + n, (juce::int64) std::floor ((clip.start + clip.duration) * sr));
        if (a >= b) continue;
        const int count = (int) (b - a), at = (int) (a - pos);
        const double ratio = f->sampleRate / sr;
        if (ratio > 4.0) continue; // more than readBuf holds (a 192 kHz file on a 44.1 kHz device)
        const double from = (clip.offset + ((double) a / sr - clip.start)) * f->sampleRate; // in file samples
        float* rb[2] = { readBuf.getWritePointer (0), readBuf.getWritePointer (1) };
        const int fch = juce::jlimit (1, 2, f->numChannels);
        if (std::abs (ratio - 1.0) < 1e-9)
        {
            // same rate: sample-accurate copy
            const auto start = (juce::int64) std::llround (from);
            if (! f->reader->read (rb, fch, start, count)) diskMisses.fetch_add (1, std::memory_order_relaxed);
            for (int c = 0; c < 2; ++c)
                juce::FloatVectorOperations::add (dst[c] + at, rb[juce::jmin (c, fch - 1)], count);
        }
        else
        {
            // other rates: windowed sinc from exact positions (no state across blocks, so seeking
            // and looping stay sample-accurate). Going down in rate, the cutoff follows the new
            // Nyquist so nothing above it folds back.
            const auto& sinc = sincTable();
            const double fc = juce::jmin (1.0, 1.0 / ratio);
            const double reach = SincTable::kHalf / fc; // kernel half-width in file samples
            const int half = (int) std::ceil (reach);
            const auto base = (juce::int64) std::floor (from) - half; // file sample at rb[..][0]
            const double x0 = from - (double) base;
            const int need = juce::jmin (readBuf.getNumSamples(), (int) std::ceil (x0 + count * ratio) + half + 2);
            // before the file's start: silence (the reader isn't asked for negative positions)
            const int pre = (int) juce::jlimit ((juce::int64) 0, (juce::int64) need, -base);
            for (int c = 0; c < fch; ++c) juce::FloatVectorOperations::clear (rb[c], pre);
            float* rbAt[2] = { rb[0] + pre, rb[1] + pre };
            if (pre < need && ! f->reader->read (rbAt, fch, base + pre, need - pre)) diskMisses.fetch_add (1, std::memory_order_relaxed);
            for (int c = 0; c < 2; ++c)
            {
                const float* in = rb[juce::jmin (c, fch - 1)];
                for (int i = 0; i < count; ++i)
                {
                    const double x = x0 + i * ratio;
                    const int k0 = juce::jmax (0, (int) std::ceil (x - reach));
                    const int k1 = juce::jmin (need - 1, (int) std::floor (x + reach));
                    float sum = 0.0f;
                    for (int k = k0; k <= k1; ++k) sum += in[k] * sinc.at ((x - k) * fc);
                    dst[c][at + i] += sum * (float) fc;
                }
            }
        }
    }
    // a mono channel playing a stereo file hears both sides
    if (! cp.stereo)
        for (int i = 0; i < n; ++i) dst[0][i] = (dst[0][i] + dst[1][i]) * 0.5f;
}

void Mixer::startRecording (std::unique_ptr<RecordSession> s)
{
    if (s == nullptr) return;
    stopRecording();
    s->startSample = -1; // the audio thread stamps the transport position of the first recorded block
    recordingOwned = std::move (s);
    recording.store (recordingOwned.get(), std::memory_order_release);
}

std::unique_ptr<RecordSession> Mixer::stopRecording()
{
    if (recording.exchange (nullptr, std::memory_order_acq_rel) == nullptr) return nullptr;
    // wait for the audio thread to finish any block that was still writing to it
    const auto seen = blocksDone.load();
    for (int t = 0; t < 100 && running.load() && blocksDone.load() < seen + 2; ++t)
        juce::Thread::sleep (2);
    return std::move (recordingOwned);
}

} // namespace merge

// Soak-test recording: a long real-world run (e.g. SoundGrid playback through the full show)
// logged once a second to CSV files, with timestamped events, then summed up into a report.
//
// Nothing here runs on the audio thread. The only audio-thread cost is the load histogram the
// engine keeps (one relaxed atomic increment per block). Samples and events go straight to disk
// (flushed per line), so a crash or a force-quit loses at most the last second, and a run that
// was active when Merge quit carries on in the same folder when Merge starts again.
#pragma once

#include <juce_core/juce_core.h>
#include <array>
#include <atomic>
#include <memory>

namespace merge
{

/** Per-block DSP load, as a histogram: bin i = load in [i, i+1) * kWidth; the last bin is everything above. */
struct LoadHistogram
{
    static constexpr int kBins = 101;
    static constexpr double kWidth = 0.02; // 2% of the buffer time per bin, up to 200%
    std::array<std::atomic<uint32_t>, kBins> bins {};
    void add (double load) noexcept
    {
        const int i = load <= 0 ? 0 : load >= (kBins - 1) * kWidth ? kBins - 1 : (int) (load / kWidth);
        bins[(size_t) i].fetch_add (1, std::memory_order_relaxed);
    }
};

class SoakRecorder
{
public:
    /** Above this share of the buffer time a block leaves the device too little headroom: a dropout
        then counts against the load, not the device (the same line as the DSP-load check). */
    static constexpr double kHeadroomLoad = 0.85;
    struct Sample
    {
        double avg = 0, peak = 0, pathShare = 0, memoryMB = -1;
        int blocks = 0, late = 0, xruns = 0, disk = 0, stuckMs = 0, threads = 1;
        bool noAudio = false, playing = false, recording = false, recOverrun = false;
    };

    /** Start a run in a new dated folder under `parent`, or carry on with the one that was active. */
    bool start (const juce::File& parent, const juce::String& systemReport, const juce::String& name);
    /** If a run was active when Merge last quit, carry on with it (logs that Merge restarted). */
    bool resumeIfActive (const juce::File& parent);
    void stop();
    bool active() const { return folder != juce::File(); }
    juce::File currentFolder() const { return folder; }
    /** The most recent run's folder (active or finished), if any. */
    static juce::File lastFolder (const juce::File& parent);

    /** Once a second, from the message thread. `hist` is cumulative since the engine started. */
    void addSample (const Sample&, const LoadHistogram& hist);
    /** level: "info" | "warning" | "error". */
    void addEvent (const juce::String& level, const juce::String& kind, const juce::String& text);

    /** Seconds since the run started (wall clock), 0 when idle. */
    double elapsed() const;
    juce::var status() const;

    /** The whole run, read back from its files: summary stats, pass/fail checks, events and
        series cut down to at most `points` buckets (averages kept, peaks kept as peaks). */
    static juce::var report (const juce::File& runFolder, int points = 1200);

    /** Resident memory of this process in MB (-1 if unknown). */
    static double processMemoryMB();

private:
    void openFiles();
    juce::File folder;
    juce::Time started;
    std::unique_ptr<juce::FileOutputStream> samples, events;
    std::array<uint32_t, LoadHistogram::kBins> histAtStart {};
    std::array<juce::int64, LoadHistogram::kBins> histBase {}; // counted by an earlier Merge session of this run
    bool haveHistStart = false;
    int eventsWritten = 0, eventsSuppressed = 0;
    int histTick = 0;
    juce::String lastKind;
    juce::String runName;
};

} // namespace merge

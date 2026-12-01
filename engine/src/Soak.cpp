#include "Soak.h"
#include <algorithm>
#include <cmath>
#include <map>

#if JUCE_MAC
 #include <mach/mach.h>
#elif JUCE_WINDOWS
 #ifndef NOMINMAX
  #define NOMINMAX
 #endif
 #include <windows.h>
 #include <psapi.h>
#endif

namespace merge
{
namespace
{
const juce::String kSamplesHeader = "time,t_s,dsp_avg,dsp_peak,blocks,late_blocks,xruns,disk_misses,no_audio,stuck_ms,memory_mb,critical_path,threads,playing,recording,rec_overrun";
const juce::String kEventsHeader = "time,t_s,level,kind,text";
constexpr int kMaxEvents = 20000;

juce::String csvQuote (const juce::String& s)
{
    return "\"" + s.replace ("\"", "\"\"").replaceCharacters ("\r\n", "  ") + "\"";
}

/** Split one CSV line (quotes allowed in fields). */
juce::StringArray csvSplit (const juce::String& line)
{
    juce::StringArray out;
    juce::String cur;
    bool quoted = false;
    for (auto p = line.getCharPointer(); ! p.isEmpty(); ++p)
    {
        const auto c = *p;
        if (quoted)
        {
            if (c == '"')
            {
                auto next = p + 1;
                if (*next == '"') { cur << '"'; ++p; }
                else quoted = false;
            }
            else cur << juce::String::charToString (c);
        }
        else if (c == '"') quoted = true;
        else if (c == ',') { out.add (cur); cur.clear(); }
        else cur << juce::String::charToString (c);
    }
    out.add (cur);
    return out;
}

juce::var o (std::initializer_list<std::pair<const char*, juce::var>> props)
{
    auto* d = new juce::DynamicObject();
    for (auto& [k, v] : props) d->setProperty (k, v);
    return juce::var (d);
}

double r3 (double x) { return std::round (x * 1000.0) / 1000.0; }

juce::File activeMarker (const juce::File& parent) { return parent.getChildFile ("active.txt"); }
} // namespace

double SoakRecorder::processMemoryMB()
{
   #if JUCE_MAC
    // the memory footprint (what Activity Monitor shows): unlike resident size it includes pages
    // macOS has compressed, so it doesn't fall when the system squeezes memory - a leak shows
    task_vm_info_data_t vm {};
    mach_msg_type_number_t count = TASK_VM_INFO_COUNT;
    if (task_info (mach_task_self(), TASK_VM_INFO, (task_info_t) &vm, &count) == KERN_SUCCESS)
        return (double) vm.phys_footprint / (1024.0 * 1024.0);
    return -1;
   #elif JUCE_WINDOWS
    PROCESS_MEMORY_COUNTERS pmc {};
    if (K32GetProcessMemoryInfo (GetCurrentProcess(), &pmc, sizeof (pmc))) return (double) pmc.WorkingSetSize / (1024.0 * 1024.0);
    return -1;
   #else
    // Linux: resident pages from /proc/self/statm
    const auto parts = juce::StringArray::fromTokens (juce::File ("/proc/self/statm").loadFileAsString(), " ", "");
    if (parts.size() < 2) return -1;
    return parts[1].getLargeIntValue() * 4096.0 / (1024.0 * 1024.0);
   #endif
}

void SoakRecorder::openFiles()
{
    auto open = [this] (const juce::String& name, const juce::String& header) {
        const auto f = folder.getChildFile (name);
        const bool fresh = ! f.existsAsFile() || f.getSize() == 0;
        auto s = std::make_unique<juce::FileOutputStream> (f); // appends
        if (s->openedOk() && fresh) { s->writeText (header + "\n", false, false, nullptr); s->flush(); }
        return s->openedOk() ? std::move (s) : nullptr;
    };
    samples = open ("samples.csv", kSamplesHeader);
    events = open ("events.csv", kEventsHeader);
}

bool SoakRecorder::start (const juce::File& parent, const juce::String& systemReport, const juce::String& name)
{
    stop();
    started = juce::Time::getCurrentTime();
    runName = name.isNotEmpty() ? name : juce::String ("Soak test");
    parent.createDirectory();
    folder = parent.getNonexistentChildFile (started.formatted ("%Y-%m-%d %H-%M-%S"), {}, false); // never someone else's run
    if (! folder.createDirectory()) { folder = juce::File(); return false; }
    folder.getChildFile ("run.json").replaceWithText (juce::JSON::toString (o ({ { "name", runName }, { "started", (double) started.toMilliseconds() } })));
    folder.getChildFile ("system.txt").replaceWithText (systemReport);
    activeMarker (parent).replaceWithText (folder.getFullPathName());
    haveHistStart = false;
    histBase.fill (0);
    eventsWritten = eventsSuppressed = 0;
    openFiles();
    addEvent ("info", "start", "Soak test started: " + runName);
    std::cout << "[soak] started, recording to " << folder.getFullPathName() << std::endl;
    return samples != nullptr;
}

bool SoakRecorder::resumeIfActive (const juce::File& parent)
{
    const juce::File f (activeMarker (parent).loadFileAsString().trim());
    if (! juce::File::isAbsolutePath (f.getFullPathName()) || ! f.isDirectory()) return false;
    const auto run = juce::JSON::parse (f.getChildFile ("run.json").loadFileAsString());
    folder = f;
    runName = run["name"].toString();
    started = juce::Time ((juce::int64) (double) run["started"]);
    haveHistStart = false; // the engine's histogram restarted with it: hist.csv holds the run so far
    histBase.fill (0);
    {
        const auto saved = juce::StringArray::fromTokens (f.getChildFile ("hist.csv").loadFileAsString(), ",", "");
        for (int i = 0; i < juce::jmin (saved.size(), (int) histBase.size()); ++i) histBase[(size_t) i] = saved[i].getLargeIntValue();
    }
    eventsWritten = juce::StringArray::fromLines (f.getChildFile ("events.csv").loadFileAsString()).size();
    openFiles();
    addEvent ("error", "restart", "Merge started again during the soak test (the previous run of Merge ended or was quit)");
    std::cout << "[soak] resumed " << folder.getFullPathName() << std::endl;
    return true;
}

void SoakRecorder::stop()
{
    if (! active()) return;
    addEvent ("info", "stop", "Soak test stopped after " + juce::RelativeTime (elapsed()).getDescription());
    if (eventsSuppressed > 0 && events)
        events->writeText (juce::Time::getCurrentTime().toISO8601 (true) + "," + juce::String (elapsed(), 1) + ",warning,suppressed,"
                               + csvQuote (juce::String (eventsSuppressed) + " further events were not written (over " + juce::String (kMaxEvents) + ")") + "\n",
                           false, false, nullptr);
    samples.reset();
    events.reset();
    activeMarker (folder.getParentDirectory()).deleteFile();
    std::cout << "[soak] stopped" << std::endl;
    folder = juce::File();
}

juce::File SoakRecorder::lastFolder (const juce::File& parent)
{
    auto dirs = parent.findChildFiles (juce::File::findDirectories, false);
    dirs.removeIf ([] (const juce::File& d) { return ! d.getChildFile ("samples.csv").existsAsFile(); });
    if (dirs.isEmpty()) return {};
    std::sort (dirs.begin(), dirs.end(), [] (const juce::File& a, const juce::File& b) { return a.getFileName() > b.getFileName(); });
    return dirs[0];
}

double SoakRecorder::elapsed() const
{
    return active() ? (juce::Time::getCurrentTime() - started).inSeconds() : 0.0;
}

juce::var SoakRecorder::status() const
{
    if (! active()) return o ({ { "active", false } });
    return o ({ { "active", true }, { "name", runName }, { "elapsed", std::round (elapsed()) }, { "folder", folder.getFullPathName() }, { "events", eventsWritten } });
}

void SoakRecorder::addEvent (const juce::String& level, const juce::String& kind, const juce::String& text)
{
    if (! active() || events == nullptr) return;
    if (eventsWritten >= kMaxEvents) { ++eventsSuppressed; return; }
    ++eventsWritten;
    events->writeText (juce::Time::getCurrentTime().toISO8601 (true) + "," + juce::String (elapsed(), 1) + "," + level + "," + kind + "," + csvQuote (text) + "\n",
                       false, false, nullptr);
    events->flush();
}

void SoakRecorder::addSample (const Sample& s, const LoadHistogram& hist)
{
    if (! active() || samples == nullptr) return;
    if (! haveHistStart)
    {
        for (size_t i = 0; i < histAtStart.size(); ++i) histAtStart[i] = hist.bins[i].load (std::memory_order_relaxed);
        haveHistStart = true;
    }
    juce::String line;
    line << juce::Time::getCurrentTime().toISO8601 (true) << "," << juce::String (elapsed(), 1) << ","
         << r3 (s.avg) << "," << r3 (s.peak) << "," << s.blocks << "," << s.late << "," << s.xruns << "," << s.disk << ","
         << (s.noAudio ? 1 : 0) << "," << s.stuckMs << "," << juce::String (s.memoryMB, 1) << "," << r3 (s.pathShare) << ","
         << s.threads << "," << (s.playing ? 1 : 0) << "," << (s.recording ? 1 : 0) << "," << (s.recOverrun ? 1 : 0) << "\n";
    samples->writeText (line, false, false, nullptr);
    samples->flush();
    // the run's load histogram: what this engine counted since the run (re)started, on top of
    // what an earlier Merge session of the same run saved
    if (++histTick >= 10)
    {
        histTick = 0;
        const auto hf = folder.getChildFile ("hist.csv");
        juce::StringArray out;
        for (size_t i = 0; i < histAtStart.size(); ++i)
            out.add (juce::String (histBase[i] + (juce::int64) (hist.bins[i].load (std::memory_order_relaxed) - histAtStart[i])));
        juce::TemporaryFile tmp (hf);
        if (tmp.getFile().replaceWithText (out.joinIntoString (","))) tmp.overwriteTargetFileWithTemporary();
    }
}

juce::var SoakRecorder::report (const juce::File& dir, int points)
{
    struct Row { double t, avg, peak, mem, path; int blocks, late, xruns, disk, stuck; bool noAudio, playing, recording, recOverrun; };
    std::vector<Row> rows;
    {
        juce::FileInputStream in (dir.getChildFile ("samples.csv"));
        if (! in.openedOk()) return {};
        in.readNextLine(); // header
        while (! in.isExhausted())
        {
            const auto f = juce::StringArray::fromTokens (in.readNextLine(), ",", "");
            if (f.size() < 16) continue;
            rows.push_back ({ f[1].getDoubleValue(), f[2].getDoubleValue(), f[3].getDoubleValue(), f[10].getDoubleValue(), f[11].getDoubleValue(),
                              f[4].getIntValue(), f[5].getIntValue(), f[6].getIntValue(), f[7].getIntValue(), f[9].getIntValue(),
                              f[8] == "1", f[13] == "1", f[14] == "1", f[15] == "1" });
        }
    }
    juce::Array<juce::var> events;
    std::map<juce::String, int> kinds;
    int warnings = 0, errors = 0;
    {
        juce::FileInputStream in (dir.getChildFile ("events.csv"));
        if (in.openedOk())
        {
            in.readNextLine();
            while (! in.isExhausted())
            {
                const auto f = csvSplit (in.readNextLine());
                if (f.size() < 5) continue;
                ++kinds[f[3]];
                if (f[2] == "warning") ++warnings;
                if (f[2] == "error") ++errors;
                if (events.size() < 3000)
                    events.add (o ({ { "time", f[0] }, { "t", f[1].getDoubleValue() }, { "level", f[2] }, { "kind", f[3] }, { "text", f[4] } }));
            }
        }
    }
    const auto run = juce::JSON::parse (dir.getChildFile ("run.json").loadFileAsString());

    // totals
    double loadSum = 0, peak = 0, pathMax = 0, pathSum = 0, memMax = 0;
    juce::int64 blocks = 0, late = 0, xruns = 0, xrunsMergeOk = 0, disk = 0;
    int noAudio = 0, stuckEpisodes = 0, stuckMax = 0, recOverrun = 0, gaps = 0, playingSec = 0, recordingSec = 0;
    double gapSeconds = 0;
    bool wasStuck = false;
    for (size_t i = 0; i < rows.size(); ++i)
    {
        const auto& r = rows[i];
        loadSum += r.avg * r.blocks;
        blocks += r.blocks;
        peak = std::max (peak, r.peak);
        pathMax = std::max (pathMax, r.path);
        pathSum += r.path;
        if (r.mem > 0) memMax = std::max (memMax, r.mem);
        late += r.late;
        xruns += r.xruns;
        if (r.late == 0 && r.peak < kHeadroomLoad) xrunsMergeOk += r.xruns; // the device dropped out while the mix had headroom
        disk += r.disk;
        noAudio += r.noAudio ? 1 : 0;
        if (r.stuck > 0 && ! wasStuck) ++stuckEpisodes;
        wasStuck = r.stuck > 0;
        stuckMax = std::max (stuckMax, r.stuck);
        recOverrun += r.recOverrun ? 1 : 0;
        playingSec += r.playing ? 1 : 0;
        recordingSec += r.recording ? 1 : 0;
        if (i > 0 && r.t - rows[i - 1].t > 5.0) { ++gaps; gapSeconds += r.t - rows[i - 1].t - 1.0; }
    }
    const double duration = rows.empty() ? 0 : rows.back().t;

    // DSP load percentiles from the per-block histogram
    juce::Array<juce::var> histVar;
    std::vector<juce::int64> hist;
    for (auto& s : juce::StringArray::fromTokens (dir.getChildFile ("hist.csv").loadFileAsString(), ",", ""))
        hist.push_back (s.getLargeIntValue());
    juce::int64 histTotal = 0;
    for (auto h : hist) { histTotal += h; histVar.add ((double) h); }
    auto pct = [&] (double p) -> juce::var {
        if (histTotal <= 0) return {};
        const double want = p * (double) histTotal;
        juce::int64 acc = 0;
        for (size_t i = 0; i < hist.size(); ++i)
            if ((acc += hist[i]) >= want) return r3 ((double) (i + 1) * LoadHistogram::kWidth); // upper edge of the bin
        return r3 (LoadHistogram::kBins * LoadHistogram::kWidth);
    };

    // memory: start, end and growth (least squares, after the first 10 minutes settle)
    auto medianOf = [] (std::vector<double> v) { if (v.empty()) return -1.0; std::sort (v.begin(), v.end()); return v[v.size() / 2]; };
    std::vector<double> first, last;
    double sx = 0, sy = 0, sxx = 0, sxy = 0;
    int nfit = 0;
    for (const auto& r : rows)
    {
        if (r.mem <= 0) continue;
        if (r.t <= 300) first.push_back (r.mem);
        if (r.t >= duration - 300) last.push_back (r.mem);
        if (r.t >= 600) { const double x = r.t / 3600.0; sx += x; sy += r.mem; sxx += x * x; sxy += x * r.mem; ++nfit; }
    }
    const double slope = nfit > 10 && (nfit * sxx - sx * sx) > 1e-9 ? (nfit * sxy - sx * sy) / (nfit * sxx - sx * sx) : 0; // MB per hour

    // series, cut down to `points` buckets
    juce::Array<juce::var> series;
    const size_t per = std::max<size_t> (1, (rows.size() + (size_t) points - 1) / (size_t) points);
    for (size_t i = 0; i < rows.size(); i += per)
    {
        double a = 0, pk = 0, mem = 0, path = 0; int lt = 0, xr = 0, na = 0, st = 0, n = 0, pl = 0;
        for (size_t j = i; j < std::min (rows.size(), i + per); ++j, ++n)
        {
            const auto& r = rows[j];
            a += r.avg; pk = std::max (pk, r.peak); mem = std::max (mem, r.mem); path = std::max (path, r.path);
            lt += r.late; xr += r.xruns; na += r.noAudio ? 1 : 0; st = std::max (st, r.stuck); pl += r.playing ? 1 : 0;
        }
        series.add (juce::Array<juce::var> { rows[i].t, r3 (a / n), r3 (pk), std::round (mem * 10) / 10, r3 (path), lt, xr, na, st, pl > 0 });
    }

    const auto count = [&] (const char* k) { auto it = kinds.find (k); return it == kinds.end() ? 0 : it->second; };
    const int stalls = count ("stall") + count ("plugin-error") + count ("plugin-stuck");
    const int deviceInterruptions = count ("device-stopped") + count ("device-error") + count ("device-changed") + count ("no-audio");
    const int recErrors = recOverrun + count ("record-error");
    const auto p99 = pct (0.99);
    juce::Array<juce::var> checks;
    auto check = [&] (const char* name, juce::var pass, const juce::String& value, const char* rule) {
        checks.add (o ({ { "name", name }, { "pass", pass }, { "value", value }, { "rule", rule } }));
    };
    const bool enough = duration >= 1800;
    check ("Audio dropouts", xruns == 0 && noAudio == 0 && stuckEpisodes == 0,
           juce::String (xruns) + " device xruns" + (xruns > 0 ? " (" + juce::String (xrunsMergeOk) + " while Merge's processing had headroom; the rest came with the load near or over the buffer time)" : juce::String())
               + ", " + juce::String (noAudio) + " s without audio, " + juce::String (stuckEpisodes) + " stuck",
           "none");
    check ("Deadline misses", late == 0, juce::String (late) + " late blocks", "no audio block over its time budget");
    check ("DSP load (99th percentile)", p99.isVoid() ? juce::var() : juce::var ((double) p99 < kHeadroomLoad),
           p99.isVoid() ? juce::String ("no data") : juce::String (juce::roundToInt ((double) p99 * 100)) + "%", "under 85% of the buffer time");
    check ("Critical path", pathMax < 0.9, juce::String (juce::roundToInt (pathMax * 100)) + "% of one core at most", "under 90%: more cores can't fix a chain over 100%");
    check ("Plugin stalls and failures", stalls == 0, juce::String (stalls), "none");
    check ("Audio device interruptions", deviceInterruptions == 0, juce::String (deviceInterruptions), "none");
    check ("Recording errors", recErrors == 0, juce::String (recErrors), "none");
    check ("Disk playback misses", disk == 0, juce::String (disk), "none");
    check ("Memory growth", enough ? juce::var (slope < 25.0) : juce::var(),
           enough ? juce::String (slope, 1) + " MB per hour" : juce::String ("needs 30 min or more"), "under 25 MB per hour after the first 10 minutes");
    check ("Merge kept running", gaps == 0 && count ("restart") == 0,
           gaps == 0 && count ("restart") == 0 ? juce::String ("yes") : juce::String (count ("restart")) + " restart(s), " + juce::String (juce::roundToInt (gapSeconds)) + " s missing",
           "no restarts or gaps");

    bool allPass = true;
    for (auto& c : checks) if (c["pass"].isBool() && ! (bool) c["pass"]) allPass = false;

    return o ({
        { "name", run["name"] }, { "started", run["started"] }, { "folder", dir.getFullPathName() },
        { "system", dir.getChildFile ("system.txt").loadFileAsString() },
        { "duration", duration }, { "samples", (int) rows.size() }, { "playingSeconds", playingSec }, { "recordingSeconds", recordingSec },
        { "dsp", o ({ { "avg", blocks ? r3 (loadSum / (double) blocks) : 0.0 }, { "peak", r3 (peak) }, { "p50", pct (0.5) }, { "p95", pct (0.95) },
                      { "p99", p99 }, { "p999", pct (0.999) }, { "blocks", (double) blocks }, { "hist", histVar }, { "histWidth", LoadHistogram::kWidth } }) },
        { "late", (double) late }, { "xruns", (double) xruns }, { "xrunsMergeOk", (double) xrunsMergeOk }, { "disk", (double) disk }, { "noAudioSeconds", noAudio },
        { "stuckEpisodes", stuckEpisodes }, { "stuckMaxMs", stuckMax },
        { "memory", o ({ { "start", r3 (medianOf (first)) }, { "end", r3 (medianOf (last)) }, { "max", r3 (memMax) }, { "growthPerHour", r3 (slope) } }) },
        { "criticalPath", o ({ { "avg", rows.empty() ? 0.0 : r3 (pathSum / (double) rows.size()) }, { "max", r3 (pathMax) } }) },
        { "warnings", warnings }, { "errors", errors }, { "gaps", gaps },
        { "checks", checks }, { "pass", allPass }, { "events", events },
        { "series", series }, { "seriesColumns", juce::Array<juce::var> { "t", "avg", "peak", "memMB", "path", "late", "xruns", "noAudio", "stuckMs", "playing" } },
    });
}

} // namespace merge

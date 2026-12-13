#include "Edition.h"
#include "Engine.h"
#include <algorithm>
#include <iostream>
#if JUCE_MAC
 #include <sys/sysctl.h>
#endif
#include <functional>
#include <map>
#include <set>

namespace merge
{
#if JUCE_MAC
bool macCreateClockAggregate (const juce::String& inName, const juce::String& outName, bool clockIsInput,
                              juce::String& aggregateName, int& outputOffset, juce::String& error); // MacSupport.mm
void macDestroyClockAggregate();
#endif


namespace
{
juce::var obj (std::initializer_list<std::pair<const char*, juce::var>> kv)
{
    auto* o = new juce::DynamicObject();
    for (auto& [k, v] : kv) o->setProperty (k, v);
    return juce::var (o);
}
juce::var arr (std::initializer_list<juce::var> items)
{
    juce::Array<juce::var> a;
    for (auto& v : items) a.add (v);
    return a;
}
double round3 (float x) { return std::round ((double) x * 1000.0) / 1000.0; }
} // namespace

void VirtualDevice::run()
{
    juce::AudioBuffer<float> out (2, block);
    auto next = juce::Time::getMillisecondCounterHiRes();
    const double blockMs = 1000.0 * block / sampleRate;
    while (! threadShouldExit())
    {
        mixer.process (nullptr, 0, out.getArrayOfWritePointers(), 2, block);
        next += blockMs;
        const auto wait = next - juce::Time::getMillisecondCounterHiRes();
        if (wait > 0) Thread::sleep ((int) wait);
        else next = juce::Time::getMillisecondCounterHiRes(); // fell behind: resync
    }
}

/** Engine settings that belong to this computer (devices, master clock). */
static juce::PropertiesFile& engineSettings()
{
    static juce::PropertiesFile props ([] {
        juce::PropertiesFile::Options o;
        o.applicationName = "engine";
        o.folderName = MERGE_DATA_FOLDER;
        o.filenameSuffix = ".settings";
        o.osxLibrarySubFolder = "Application Support";
        return o;
    }());
    return props;
}

/** Shows opened or saved lately (newest first, up to 12): the loading screen offers them. */
static void addRecentShow (const juce::File& f)
{
    juce::StringArray list;
    list.addLines (engineSettings().getValue ("recentShows"));
    list.removeString (f.getFullPathName());
    list.removeEmptyStrings();
    list.insert (0, f.getFullPathName());
    while (list.size() > 12) list.remove (list.size() - 1);
    engineSettings().setValue ("recentShows", list.joinIntoString ("\n"));
    engineSettings().saveIfNeeded();
}

static juce::var recentShows()
{
    juce::StringArray list;
    list.addLines (engineSettings().getValue ("recentShows"));
    juce::Array<juce::var> out;
    for (const auto& p : list)
    {
        if (p.isEmpty() || ! juce::File::isAbsolutePath (p)) continue;
        const juce::File f (p);
        if (! f.existsAsFile()) continue; // moved or deleted: not offered
        auto name = f.getFileName();
        for (const char* ext : { ".merge.json", ".json" })
            if (name.endsWithIgnoreCase (ext)) { name = name.dropLastCharacters ((int) strlen (ext)); break; }
        out.add (obj ({ { "path", p }, { "name", name }, { "time", (double) f.getLastModificationTime().toMilliseconds() } }));
    }
    return out;
}

/** Cores that run audio reliably: on Apple Silicon every core that isn't an Efficiency core
    (Efficiency cores are slower and less predictable, as Ableton notes for Live; newer chips can
    have more than one fast tier, and all of them count); elsewhere the physical cores. */
static int audioCores()
{
#if JUCE_MAC
    int levels = 0;
    size_t len = sizeof (levels);
    if (sysctlbyname ("hw.nperflevels", &levels, &len, nullptr, 0) == 0 && levels > 0) // Apple Silicon (Intel Macs have none)
    {
        int total = 0;
        for (int i = 0; i < levels; ++i)
        {
            char name[64] {};
            size_t nameLen = sizeof (name) - 1;
            const auto nameKey = "hw.perflevel" + juce::String (i) + ".name";
            const bool named = sysctlbyname (nameKey.toRawUTF8(), name, &nameLen, nullptr, 0) == 0;
            // the slowest tier is the Efficiency one: by name, or (no name) the last level of several
            if (named ? juce::String (name).containsIgnoreCase ("efficiency") : (levels > 1 && i == levels - 1)) continue;
            int n = 0;
            size_t nLen = sizeof (n);
            const auto key = "hw.perflevel" + juce::String (i) + ".physicalcpu";
            if (sysctlbyname (key.toRawUTF8(), &n, &nLen, nullptr, 0) == 0 && n > 0) total += n;
        }
        if (total > 0) return total;
    }
#endif
    return juce::SystemStats::getNumPhysicalCpus();
}

/** Threads for the channel strips (always several: multi-core is the engine, not an option): the
    audio thread plus one worker per fast core, up to 24. MERGE_THREADS overrides (1 = single
    thread, for diagnosis). If a plugin stalls a worker the mixer drops to one thread by itself
    until the device restarts (Mixer::parallelOff). */
static int channelThreads()
{
    const auto env = juce::SystemStats::getEnvironmentVariable ("MERGE_THREADS", {});
    if (env.isNotEmpty()) return juce::jlimit (1, Mixer::kMaxThreads, env.getIntValue());
    // Apple Silicon: the system and the console run on the Efficiency cores; with no fast / slow
    // split leave two cores for everything else
    const int cores = audioCores();
    const bool split = cores < juce::SystemStats::getNumPhysicalCpus();
    return juce::jlimit (2, Mixer::kMaxThreads, split ? cores : cores - 2);
}

/** Logs when the audio callback or the message thread hangs (and when it comes back): which
    plugin it is inside, the last console message, and what is loading. Without it a hang leaves
    no trace: the log just stops. Reads only atomics and a spin-locked string. */
class HangWatchdog : public juce::Thread
{
public:
    explicit HangWatchdog (Engine& e) : Thread ("Merge watchdog"), engine (e) {}
    ~HangWatchdog() override { stopThread (2000); }

    static constexpr double kAudioHangMs = 1000, kMainHangMs = 2000, kBlameMs = 3000;

    void run() override
    {
        bool audioHung = false, mainHung = false, blamed = false;
        double audioWorst = 0, mainWorst = 0;
        while (! threadShouldExit())
        {
            wait (250);
            const double now = juce::Time::getMillisecondCounterHiRes();
            // audio: one callback that has not returned
            const double since = engine.audioBusySinceMs.load();
            const double audioFor = since > 0 ? now - since : 0;
            if (audioFor > kAudioHangMs)
            {
                if (! audioHung)
                    log ("[hang] audio thread stuck in one block for " + ms (audioFor) + ", inside " + crash::describe (crash::audioThreadTag())
                         + " (" + juce::String (engine.mix.getThreads()) + " mix thread(s))");
                audioHung = true;
                audioWorst = juce::jmax (audioWorst, audioFor);
                // stuck for good, most likely: if Merge is force-quit now, the next launch offers to switch it off
                if (! blamed && audioFor > kBlameMs && crash::audioThreadTag() != nullptr)
                {
                    crash::blame (crash::audioThreadTag());
                    blamed = true;
                    log ("[hang] still stuck after " + ms (audioFor) + " in " + crash::describe (crash::audioThreadTag())
                         + ": quit Merge and it will offer to switch that plugin off when it opens again");
                }
            }
            else if (audioHung)
            {
                log ("[hang] audio thread back after about " + ms (audioWorst));
                if (blamed) crash::clearBlame();
                audioHung = blamed = false;
                audioWorst = 0;
            }
            // message thread: the 30 Hz timer stopped ticking
            const double beat = engine.mainBeatMs.load();
            const double mainFor = beat > 0 ? now - beat : 0;
            if (mainFor > kMainHangMs)
            {
                if (! mainHung)
                {
                    juce::String last;
                    {
                        const juce::SpinLock::ScopedLockType sl (engine.lastMessageLock);
                        last = engine.lastMessage;
                    }
                    log ("[hang] main thread not responding for " + ms (mainFor) + ", inside " + crash::describe (crash::mainThreadTag())
                         + "; last console message: " + (last.isNotEmpty() ? last : juce::String ("none"))
                         + "; audio thread " + (since > 0 ? "inside a block for " + ms (audioFor) + " (" + crash::describe (crash::audioThreadTag()) + ")" : juce::String ("running")));
                }
                mainHung = true;
                mainWorst = juce::jmax (mainWorst, mainFor);
            }
            else if (mainHung)
            {
                log ("[hang] main thread back after about " + ms (mainWorst));
                mainHung = false;
                mainWorst = 0;
            }
        }
    }

private:
    static juce::String ms (double v) { return juce::String (juce::roundToInt (v)) + " ms"; }
    static void log (const juce::String& line) { std::cout << line << std::endl; }
    Engine& engine;
};

Engine::Engine()
{
    mix.setThreads (channelThreads());
    plugins.send = [this] (const juce::var& m) { send (m); };
    midi.send = [this] (const juce::var& m) { send (m); };
    midi.net = &netMidi;
    osc.onMessage = [this] (const juce::String& address, const juce::Array<juce::var>& args) {
        send (obj ({ { "type", "osc" }, { "address", address }, { "args", args } }));
    };
    applyOsc();
    netMidi.send = [this] (const juce::var& m) {
        send (m);
        send (midi.describe()); // its port comes and goes with the session
    };
    netMidi.onMidi = [this] (const std::vector<uint8_t>& m) { midi.inject (NetworkMidi::ownPortName, m); };
    plugins.onInstancesChanged = [this] { if (! lastPlan.isVoid()) applyPlan (lastPlan); };
    ws.onMessage = [this] (int id, const juce::String& t) { handleMessage (id, t); };
    remote.toConsole = [this] (const juce::String& t) { ws.broadcast (t); };
    ws.onConnect = [this] (int id) {
        std::cout << "[ws] UI client connected" << std::endl;
        send (obj ({ { "type", "hello" }, { "engine", "merge-engine" }, { "version", MERGE_ENGINE_VERSION }, { "crashed", crashedLastRun }, { "crashedPlugin", crashedPlugin } }), id);
        send (deviceInfo(), id);
        // (MIDI devices are listed when the console asks: midi.list)
        send (obj ({ { "type", "plugins" }, { "list", plugins.describePlugins() }, { "scanning", plugins.isScanning() } }), id);
    };
    settingsFile = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile (MERGE_DATA_FOLDER "/audio-device.xml");
}

Engine::~Engine()
{
    quitting = true; // closing the device on the way out isn't an interruption (a soak run resumes next launch)
    if (soak.active()) soak.addEvent ("warning", "quit", "Merge quit during the soak test");
    watchdog.reset();
    stopTimer();
    netMidi.send = nullptr;
    netMidi.setEnabled (false, {}); // its network thread delivers into `midi`: stop it first
    alive.reset();
    jobs.removeAllJobs (true, 2000);
    mix.stopRecording(); // a recording still running is finished (its files closed) on the way out
    if (runMarker != juce::File()) runMarker.deleteFile(); // a clean quit
    ws.stop();
    devices.removeAudioCallback (this);
    devices.closeAudioDevice();
   #if JUCE_MAC
    if (clockAggregate.isNotEmpty()) macDestroyClockAggregate();
   #endif
    virtualDevice.reset();
    mix.release();
}

void Engine::startWatchdog()
{
    crash::markMainThread();
    mainBeatMs = juce::Time::getMillisecondCounterHiRes();
    watchdog = std::make_unique<HangWatchdog> (*this);
    watchdog->startThread (juce::Thread::Priority::low);
}

bool Engine::start (const Options& opt)
{
    // crash detection: the marker is removed on a clean quit, so finding it means the last run
    // ended unexpectedly (most likely a plugin): the console then offers to bypass every plugin
    runMarker = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile (MERGE_DATA_FOLDER "/running.marker");
    crashedLastRun = runMarker.existsAsFile();
    runMarker.getParentDirectory().createDirectory();
    runMarker.replaceWithText (juce::Time::getCurrentTime().toISO8601 (true));
    // ...and which plugin it was in, if it was in one
    const auto culprit = runMarker.getSiblingFile ("crash-plugin.txt");
    if (auto r = crash::takeReport (culprit); r && crashedLastRun)
    {
        crashedPlugin = obj ({ { "kind", r->kind }, { "slotId", r->slotId }, { "name", r->name } });
        std::cout << "[crash] last run crashed in " << r->name << " (" << r->slotId << ", " << r->kind << ")" << std::endl;
    }
    crash::install (culprit);
    startWatchdog();
    // a soak test that was running when Merge last quit carries on (not for the self-test's virtual engines)
    if (! opt.virtualDevice && soak.resumeIfActive (soakParent()) && crashedLastRun)
        soak.addEvent ("error", "crash", "Merge crashed" + (crashedPlugin.isObject() ? " in " + crashedPlugin["name"].toString() : juce::String()));
    if (! opt.virtualDevice)
    {
        auto saved = juce::parseXML (settingsFile);
        const auto err = devices.initialise (64, 64, saved.get(), true);
        if (err.isNotEmpty()) DBG ("Audio device: " << err);
        devices.addChangeListener (this);
        if (devices.getCurrentAudioDevice() != nullptr) devices.addAudioCallback (this);
        // a master clock from last time: open the two devices as one again (the aggregate is private
        // and doesn't outlive Merge)
        clockMaster = engineSettings().getValue ("clockMaster");
        // the saved devices (and master clock), now if they're there; an interface whose driver comes
        // up after Merge (SoundGrid, a USB box being powered on) is retried for a while from the timer
        if (! restoreSavedDevice())
        {
            restoreUntilMs = juce::Time::getMillisecondCounterHiRes() + 30000.0;
            nextRestoreMs = juce::Time::getMillisecondCounterHiRes() + 1000.0;
            std::cout << "[device] saved devices aren't ready yet: retrying for 30 s" << std::endl;
        }
    }
    if (devices.getCurrentAudioDevice() == nullptr) startVirtual();
    startTimerHz (30);
    // if another copy of Merge already uses the port, take the next free one (the window is told which)
    for (int p = opt.port; p < opt.port + 10; ++p)
        if (ws.start (p))
        {
            if (! opt.virtualDevice) applyRemoteSettings(); // the booth remote, if it was on last time
            return true;
        }
    return false;
}

void Engine::applyRemoteSettings()
{
    remote.configure (engineSettings().getBoolValue ("remoteEnabled", false), engineSettings().getIntValue ("remotePort", 18680),
                      engineSettings().getValue ("remotePin"));
}

bool Engine::restoreSavedDevice()
{
    auto saved = juce::parseXML (settingsFile);
    juce::String type = saved ? saved->getStringAttribute ("deviceType") : juce::String();
    juce::String wantIn = saved ? saved->getStringAttribute ("audioInputDeviceName") : juce::String();
    juce::String wantOut = saved ? saved->getStringAttribute ("audioOutputDeviceName") : juce::String();
    const bool wantClock = clockMaster == "input" || clockMaster == "output";
    if (wantClock)
    {
        const auto ci = engineSettings().getValue ("clockIn"), co = engineSettings().getValue ("clockOut");
        if (ci.isNotEmpty() && co.isNotEmpty() && ci != co) { wantIn = ci; wantOut = co; }
    }
    if (wantIn.isEmpty() && wantOut.isEmpty()) return true; // nothing saved: whatever opened is right
    if (type.isNotEmpty() && type != devices.getCurrentAudioDeviceType()) devices.setCurrentAudioDeviceType (type, true);
    // already open as saved?
    juce::AudioDeviceManager::AudioDeviceSetup setup;
    devices.getAudioDeviceSetup (setup);
    const auto curIn = clockAggregate.isNotEmpty() ? clockIn : setup.inputDeviceName;
    const auto curOut = clockAggregate.isNotEmpty() ? clockOut : setup.outputDeviceName;
    const bool clockOk = ! wantClock || wantIn == wantOut || clockAggregate.isNotEmpty();
    if (devices.getCurrentAudioDevice() != nullptr && (wantIn.isEmpty() || curIn == wantIn) && (wantOut.isEmpty() || curOut == wantOut) && clockOk)
        return true;
    // only try once both are actually there (no error popping up every second while a driver loads)
    auto* t = devices.getCurrentDeviceTypeObject();
    if (t == nullptr) return false;
    t->scanForDevices();
    if ((wantIn.isNotEmpty() && ! t->getDeviceNames (true).contains (wantIn)) || (wantOut.isNotEmpty() && ! t->getDeviceNames (false).contains (wantOut)))
        return false;
    auto msg = obj ({ { "inputDevice", wantIn }, { "outputDevice", wantOut } });
    if (saved && saved->hasAttribute ("audioDeviceRate")) msg.getDynamicObject()->setProperty ("sampleRate", saved->getDoubleAttribute ("audioDeviceRate"));
    if (saved && saved->hasAttribute ("audioDeviceBufferSize")) msg.getDynamicObject()->setProperty ("bufferSize", saved->getIntAttribute ("audioDeviceBufferSize"));
    std::cout << "[device] opening the saved devices: " << wantIn << " -> " << wantOut << std::endl;
    setDevice (msg);
    return devices.getCurrentAudioDevice() != nullptr && (! wantClock || wantIn == wantOut || clockAggregate.isNotEmpty());
}

void Engine::startVirtual()
{
    if (virtualDevice) return;
    virtualDevice = std::make_unique<VirtualDevice> (mix);
    mix.prepare (virtualDevice->sampleRate, virtualDevice->block, 0, 2);
    plugins.setAudioConfig (virtualDevice->sampleRate, virtualDevice->block);
    if (! lastPlan.isVoid()) applyPlan (lastPlan);
    virtualDevice->startThread (juce::Thread::Priority::high);
}

juce::File Engine::soakParent() const
{
    return juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile (MERGE_DATA_FOLDER "/Soak");
}

void Engine::soakSecond (double avg, double peak, int blocks, int late, int xruns, int disk, bool noAudio, int stuckMs, double pathShare, bool playing)
{
    SoakRecorder::Sample s;
    s.avg = avg; s.peak = peak; s.blocks = blocks; s.late = late; s.xruns = xruns; s.disk = disk; s.noAudio = noAudio;
    s.stuckMs = stuckMs; s.pathShare = pathShare; s.playing = playing; s.threads = mix.getThreads();
    s.recording = mix.isRecording();
    s.recOverrun = s.recording && mix.recordOverrun();
    s.memoryMB = SoakRecorder::processMemoryMB();
    soak.addSample (s, loadHist);
    // timestamped warnings and errors: once per episode, not once a second
    if (late > 0) soak.addEvent ("warning", "late", juce::String (late) + " audio block(s) over their time budget (peak load " + juce::String (juce::roundToInt (peak * 100)) + "%)");
    if (xruns > 0)
        // macOS needs headroom on its audio thread: a block that takes most of the buffer time
        // can make the device drop out even though it finished "in time"
        soak.addEvent ("error", "xrun", juce::String (xruns) + " dropout(s) reported by the audio device"
                                            + (late == 0 && peak < SoakRecorder::kHeadroomLoad
                                                   ? " while Merge's processing had headroom (peak " + juce::String (juce::roundToInt (peak * 100)) + "%): the device or system, not the mix"
                                               : late == 0 && peak < 1.0
                                                   ? " with Merge's processing close to its limit (peak " + juce::String (juce::roundToInt (peak * 100)) + "% of the buffer; the device needs headroom): too much load for this buffer size"
                                                   : juce::String (" with Merge over its time budget")));
    if (disk > 0) soak.addEvent ("warning", "disk", juce::String (disk) + " playback read(s) missed (disk too slow)");
    if (noAudio != soakWasNoAudio) soak.addEvent (noAudio ? "error" : "info", noAudio ? "no-audio" : "audio-back", noAudio ? "The audio device stopped asking for audio" : "The audio device is delivering audio again");
    if ((stuckMs > 0) != soakWasStuck)
        soak.addEvent (stuckMs > 0 ? "error" : "info", stuckMs > 0 ? "plugin-stuck" : "unstuck",
                       stuckMs > 0 ? "Audio stuck for over a second in " + crash::describe (crash::audioThreadTag()) : "Audio running again");
    if (s.recOverrun && ! soakWasRecOverrun) soak.addEvent ("error", "record-error", "Recording: the disk is not keeping up, audio dropped");
    soakWasNoAudio = noAudio;
    soakWasStuck = stuckMs > 0;
    soakWasRecOverrun = s.recOverrun;
}

void Engine::handleSoakMessage (int clientId, const juce::String& type, const juce::var& msg)
{
    if (type == "soak.start")
    {
        soakWasNoAudio = soakWasStuck = soakWasRecOverrun = soakPdcOver = false;
        soak.start (soakParent(), systemReport(), msg["name"].toString());
        if (auto* d = devices.getCurrentAudioDevice())
        {
            soak.addEvent ("info", "device", d->getTypeName() + " / " + d->getName() + " at " + juce::String ((int) d->getCurrentSampleRate()) + " Hz, "
                                                + juce::String (d->getCurrentBufferSizeSamples()) + " samples, " + juce::String (mix.getThreads()) + " mixer thread(s)");
            const auto setup = devices.getAudioDeviceSetup();
            if (clockAggregate.isNotEmpty())
                soak.addEvent ("info", "clock", "Input " + clockIn + ", output " + clockOut + ", master clock " + (clockMaster == "input" ? clockIn : clockOut) + " (macOS keeps the other in step)");
            else if (setup.inputDeviceName.isNotEmpty() && setup.outputDeviceName.isNotEmpty() && setup.inputDeviceName != setup.outputDeviceName)
                soak.addEvent ("warning", "device-mix", "Input (" + setup.inputDeviceName + ") and output (" + setup.outputDeviceName
                                                         + ") are different devices with no master clock: their clocks drift apart, which causes dropouts the device doesn't report (this report under-counts them). Set a master clock on the I/O page, or use one interface for both.");
        }
    }
    else if (type == "soak.stop") soak.stop();
    else if (type == "soak.event") soak.addEvent ("info", "note", msg["text"].toString()); // the engineer's own note
    else if (type == "soak.report")
    {
        // the run in progress, else the last one; worked out off the message thread (a day is 86,400 rows)
        const auto dir = soak.active() ? soak.currentFolder() : SoakRecorder::lastFolder (soakParent());
        std::weak_ptr<bool> ok = alive;
        jobs.addJob ([this, dir, ok, clientId] {
            auto r = dir == juce::File() ? juce::var() : SoakRecorder::report (dir);
            juce::MessageManager::callAsync ([this, ok, clientId, r] {
                if (! ok.expired()) send (obj ({ { "type", "soak.report" }, { "report", r } }), clientId);
            });
        });
    }
    else if (type == "soak.export")
    {
        // the report page the console made, saved where the engineer chooses
        const auto html = msg["html"].toString();
        const auto name = juce::File::createLegalFileName (msg["name"].toString().isNotEmpty() ? msg["name"].toString() : juce::String ("Merge soak report")) + ".html";
        chooser = std::make_unique<juce::FileChooser> ("Save soak report", juce::File::getSpecialLocation (juce::File::userDesktopDirectory).getChildFile (name), "*.html");
        chooser->launchAsync (juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles | juce::FileBrowserComponent::warnAboutOverwriting,
                              [this, html, clientId] (const juce::FileChooser& fc) {
                                  auto f = fc.getResult();
                                  if (f == juce::File()) return;
                                  if (! f.hasFileExtension ("html")) f = f.withFileExtension ("html");
                                  const bool ok = writeAtomically (f, html);
                                  send (obj ({ { "type", "soak.exported" }, { "ok", ok }, { "path", f.getFullPathName() } }), clientId);
                              });
    }
    else if (type == "soak.reveal")
    {
        const auto dir = soak.active() ? soak.currentFolder() : SoakRecorder::lastFolder (soakParent());
        if (dir.isDirectory()) dir.revealToUser();
    }
    send (obj ({ { "type", "soak.status" }, { "status", soak.status() } }), clientId);
}

juce::var Engine::applyOsc()
{
    const bool on = engineSettings().getBoolValue ("oscEnabled", false);
    const int port = engineSettings().getIntValue ("oscPort", 8000);
    juce::String error;
    if (! on) osc.listen (0);
    else if (osc.port() != port)
    {
        if (osc.listen (port)) std::cout << "[osc] listening on UDP port " << port << std::endl;
        else error = "UDP port " + juce::String (port) + " is in use by another app";
    }
    if (error.isNotEmpty()) std::cout << "[osc] " << error << std::endl;
    return obj ({ { "type", "osc.status" }, { "enabled", on }, { "port", port }, { "listening", osc.port() > 0 }, { "error", error } });
}

juce::String Engine::systemReport()
{
    using SS = juce::SystemStats;
    juce::String r;
    r << MERGE_APP_NAME " " << MERGE_ENGINE_VERSION << "\n"
      << "Report time: " << juce::Time::getCurrentTime().toString (true, true) << "\n"
      << "OS: " << SS::getOperatingSystemName() << (SS::isOperatingSystem64Bit() ? " 64-bit" : "") << "\n"
      << "Computer: " << SS::getDeviceDescription() << " / " << SS::getCpuModel() << "\n"
      << "CPU cores: " << SS::getNumPhysicalCpus() << " physical, " << SS::getNumCpus() << " logical; mixer threads " << channelThreads() << " (fast cores " << audioCores() << ")" << "\n"
      << "Memory: " << SS::getMemorySizeInMegabytes() << " MB\n";
    if (auto* d = devices.getCurrentAudioDevice())
    {
        r << "Audio device: " << d->getTypeName() << " / " << d->getName() << "\n"
          << "Sample rate: " << d->getCurrentSampleRate() << " Hz, buffer " << d->getCurrentBufferSizeSamples() << " samples\n"
          << "Latency: in " << d->getInputLatencyInSamples() << ", out " << d->getOutputLatencyInSamples() << " samples\n"
          << "Channels: " << d->getActiveInputChannels().countNumberOfSetBits() << " in, " << d->getActiveOutputChannels().countNumberOfSetBits() << " out\n";
    }
    else
        r << "Audio device: none open\n";
    r << "Delay compensation: " << mix.getPdcCap() << " samples cap\n";
    return r;
}

juce::String Engine::statusText() const
{
    juce::String s = "ws://127.0.0.1:" + juce::String (ws.getPort()) + "  ·  " + juce::String (ws.numClients()) + " UI client(s)  ·  "
                     + juce::String (mix.getThreads()) + " mix thread(s)\n";
    if (auto* d = devices.getCurrentAudioDevice())
        s << d->getTypeName() << ": " << d->getName() << "  ·  " << (int) d->getCurrentSampleRate() << " Hz / " << d->getCurrentBufferSizeSamples() << " samples";
    else
        s << "Virtual device (no audio interface open)";
    return s;
}

void Engine::audioDeviceAboutToStart (juce::AudioIODevice* d)
{
    virtualDevice.reset();
    perfSampleRate = d->getCurrentSampleRate();
    mix.setWorkgroup (d->getWorkgroup()); // macOS: worker threads join the device's audio workgroup
    perfLastXruns = -1;
    mix.prepare (d->getCurrentSampleRate(), d->getCurrentBufferSizeSamples(),
                 d->getActiveInputChannels().countNumberOfSetBits(),
                 juce::jmax (0, d->getActiveOutputChannels().countNumberOfSetBits() - clockOutOffset.load())); // the aggregate's skipped outputs aren't Merge's
    // every device start (including a switch of input or output device): each plugin is reset and
    // prepared again before the new device's first block, even if the rate and block size are unchanged
    std::cout << "[device] starting " << d->getName() << " at " << (int) d->getCurrentSampleRate() << " Hz / "
              << d->getCurrentBufferSizeSamples() << " samples: preparing plugins" << std::endl;
    plugins.setAudioConfig (d->getCurrentSampleRate(), d->getCurrentBufferSizeSamples(), true);
    soak.addEvent ("info", "device-started", d->getTypeName() + " / " + d->getName() + " started at " + juce::String ((int) d->getCurrentSampleRate())
                                                 + " Hz, " + juce::String (d->getCurrentBufferSizeSamples()) + " samples");
}

void Engine::audioDeviceError (const juce::String& message)
{
    std::cout << "[device] error: " << message << std::endl;
    soak.addEvent ("error", "device-error", "Audio device error: " + message);
}

void Engine::audioDeviceStopped()
{
    std::cout << "[device] stopped" << std::endl;
    if (! quitting) soak.addEvent ("error", "device-stopped", "Audio device stopped");
    mix.release();
}

void Engine::audioDeviceIOCallbackWithContext (const float* const* in, int numIn, float* const* out, int numOut, int n,
                                               const juce::AudioIODeviceCallbackContext&)
{
    // master clock aggregate: the input device's outputs come first; Merge's outputs start after them
    if (const int skip = clockOutOffset.load (std::memory_order_relaxed); skip > 0)
    {
        for (int c = 0; c < juce::jmin (skip, numOut); ++c) if (out[c] != nullptr) juce::FloatVectorOperations::clear (out[c], n);
        out += juce::jmin (skip, numOut);
        numOut = juce::jmax (0, numOut - skip);
    }
    const auto t0 = juce::Time::getHighResolutionTicks();
    crash::markAudioThread(); // the device may change its audio thread: cheap, so every block
    audioBusySinceMs.store (juce::Time::getMillisecondCounterHiRes(), std::memory_order_relaxed);
    mix.process (in, numIn, out, numOut, n);
    audioBusySinceMs.store (0, std::memory_order_relaxed);
    // load = time spent / time available for this block; over 1 the block was late (a dropout)
    const double load = juce::Time::highResolutionTicksToSeconds (juce::Time::getHighResolutionTicks() - t0) * perfSampleRate / juce::jmax (1, n);
    perfLoadSum.store (perfLoadSum.load (std::memory_order_relaxed) + load, std::memory_order_relaxed);
    if (load > perfLoadPeak.load (std::memory_order_relaxed)) perfLoadPeak.store (load, std::memory_order_relaxed);
    perfBlocks.fetch_add (1, std::memory_order_relaxed);
    if (load > 1.0) perfOverruns.fetch_add (1, std::memory_order_relaxed);
    loadHist.add (load); // soak report percentiles: one relaxed atomic add
}

/** The heaviest chain of strips that must run one after another (a channel, the buses it feeds
    in turn, Main LR), from the routing in the last plan and the measured plugin time per strip:
    {share, strips: [[id, share], ...]} in signal order. */
juce::var Engine::criticalPath (const juce::var& lastPlan, const std::vector<PluginHost::Cost>& costs)
{
    std::map<juce::String, double> cost;
    for (auto& c : costs) cost[c.strip] += c.share;
    auto costOf = [&] (const juce::String& id) { auto it = cost.find (id); return it == cost.end() ? 0.0 : it->second; };
    // feeders of each bus and of main: channel sends / main, bus outputs and bus sends
    std::map<juce::String, juce::StringArray> feeders;
    if (auto* chans = lastPlan["channels"].getArray())
        for (int i = 0; i < chans->size(); ++i)
        {
            const auto& c = chans->getReference (i);
            const auto id = "ch" + juce::String (i + 1);
            if ((double) c["main"] > 0) feeders["main"].addIfNotAlreadyThere (id);
            if (auto* sends = c["sends"].getArray())
                for (auto& sd : *sends)
                    if ((double) sd["gain"] > 0) feeders[sd["bus"].toString()].addIfNotAlreadyThere (id);
        }
    if (auto* buses = lastPlan["buses"].getArray())
        for (auto& b : *buses)
        {
            const auto id = b["id"].toString();
            if (const auto to = b["to"].toString(); to.isNotEmpty() && to != id) feeders[to].addIfNotAlreadyThere (id);
            if (auto* sends = b["sends"].getArray())
                for (auto& sd : *sends)
                    if ((double) sd["gain"] > 0 && sd["bus"].toString() != id) feeders[sd["bus"].toString()].addIfNotAlreadyThere (id);
        }
    // longest path into each strip (memoised; a routing loop is cut)
    std::map<juce::String, std::pair<double, juce::String>> best; // id -> (path share, previous strip)
    std::set<juce::String> visiting;
    std::function<double (const juce::String&)> longest = [&] (const juce::String& id) -> double {
        if (auto it = best.find (id); it != best.end()) return it->second.first;
        if (! visiting.insert (id).second) return 0.0;
        double in = 0;
        juce::String prev;
        if (auto f = feeders.find (id); f != feeders.end())
            for (auto& src : f->second)
                if (const double v = longest (src); v > in) { in = v; prev = src; }
        visiting.erase (id);
        best[id] = { in + costOf (id), prev };
        return in + costOf (id);
    };
    juce::String end = "main";
    double share = longest ("main");
    for (auto& [id, c] : cost) // a chain that doesn't reach Main LR (e.g. a bus only on outputs)
        if (const double v = longest (id); v > share) { share = v; end = id; }
    juce::Array<juce::var> strips;
    for (juce::String id = end; id.isNotEmpty(); id = best[id].second)
    {
        strips.insert (0, arr ({ id, std::round (costOf (id) * 1000.0) / 1000.0 }));
        if (strips.size() > 70) break;
    }
    return obj ({ { "share", std::round (share * 1000.0) / 1000.0 }, { "strips", strips } });
}

void Engine::reportPerformance()
{
    const int blocks = perfBlocks.exchange (0);
    const double avg = blocks ? perfLoadSum.exchange (0) / blocks : 0, peak = perfLoadPeak.exchange (0);
    const int overruns = perfOverruns.exchange (0);
    const int disk = (int) mix.diskMisses.exchange (0);
    if (const int stalled = mix.takeStalledStrip(); stalled >= 0)
    {
        // a channel's plugins stalled on a worker thread: it was left out and the mixer is back on one thread
        std::cout << "[mix] " << (stalled < kNumChannels ? "channel " + juce::String (stalled + 1) : "bus " + juce::String (stalled - kNumChannels + 1))
                  << " stalled on a worker thread (over "
                  << juce::roundToInt (Mixer::kStallSeconds * 1000) << " ms) in " << crash::describe (mix.stalledTag.text[0] ? &mix.stalledTag : nullptr)
                  << ": multi-core switched off" << std::endl;
        send (obj ({ { "type", "mix.stalled" }, { "channel", stalled },
                     { "slotId", crash::slotOf (mix.stalledTag.text[0] ? &mix.stalledTag : nullptr) },
                     { "plugin", crash::nameOf (mix.stalledTag.text[0] ? &mix.stalledTag : nullptr) } }));
    }
    int xruns = 0;
    if (auto* d = devices.getCurrentAudioDevice())
        if (const int total = d->getXRunCount(); total >= 0)
        {
            xruns = perfLastXruns >= 0 ? juce::jmax (0, total - perfLastXruns) : 0;
            perfLastXruns = total;
        }
    const bool playing = mix.isTransportRunning();
    if (playing || overruns || disk || xruns)
        std::cout << "[perf] load " << juce::roundToInt (avg * 100) << "% avg, " << juce::roundToInt (peak * 100) << "% peak; "
                  << overruns << " late block(s), " << disk << " disk miss(es), " << xruns << " device dropout(s)"
                  << ", " << mix.getThreads() << " thread(s)" << (playing ? " (playing)" : "") << std::endl;
    // one audio block that hasn't returned for over a second: the audio is stuck (in a plugin, most likely)
    const double busySince = audioBusySinceMs.load();
    const double stuckMs = busySince > 0 ? juce::Time::getMillisecondCounterHiRes() - busySince : 0;
    auto perf = obj ({ { "type", "perf" }, { "load", round3 (avg) }, { "peak", round3 (peak) }, { "late", overruns },
                       { "disk", disk }, { "xruns", xruns }, { "playing", playing }, { "threads", mix.getThreads() },
                       { "stalledOff", mix.parallelSwitchedOff() } });
    // a device that is open but asked for no audio at all in the last second (nothing plays, the playhead stays put)
    auto* dev = devices.getCurrentAudioDevice();
    if (blocks == 0 && dev != nullptr && stuckMs <= 1000)
    {
        perf.getDynamicObject()->setProperty ("noBlocks", true);
        if (! noBlocksLogged)
            std::cout << "[audio] " << dev->getName() << " asked for no audio in the last second (device "
                      << (dev->isPlaying() ? "says it is running" : "not running") << ")" << std::endl;
        noBlocksLogged = true;
    }
    else if (blocks > 0 && noBlocksLogged)
    {
        std::cout << "[audio] " << (dev ? dev->getName() : juce::String ("device")) << " is delivering audio again" << std::endl;
        noBlocksLogged = false;
    }
    // which plugins cost the most (share of one core over the last second), and the critical path:
    // the heaviest chain that has to run in order (channel -> buses -> Main LR). More cores can
    // only bring the load down to that chain's share: over 100% no number of cores is enough.
    const auto costs = plugins.takeCosts (1.0);
    {
        juce::Array<juce::var> top;
        for (size_t i = 0; i < std::min<size_t> (8, costs.size()); ++i)
            top.add (arr ({ costs[i].name, costs[i].strip, std::round (costs[i].share * 1000.0) / 1000.0 }));
        perf.getDynamicObject()->setProperty ("top", top);
    }
    const auto path = criticalPath (lastPlan, costs);
    perf.getDynamicObject()->setProperty ("path", path);
    if ((playing || avg > 1.0) && ! costs.empty() && ++topLogTick >= 5)
    {
        topLogTick = 0;
        juce::String line = "[cpu] heaviest plugins (one core = 100%):";
        for (size_t i = 0; i < std::min<size_t> (8, costs.size()); ++i)
            line << " " << costs[i].name << " on " << costs[i].strip << " " << juce::roundToInt (costs[i].share * 100) << "%;";
        std::cout << line << std::endl;
        juce::String pl = "[cpu] critical path " + juce::String (juce::roundToInt ((double) path["share"] * 100)) + "% of one core:";
        if (auto* st = path["strips"].getArray())
            for (auto& r : *st) pl << " " << r[0].toString() << " " << juce::roundToInt ((double) r[1] * 100) << "%";
        std::cout << pl << std::endl;
    }
    // delay compensation: the show needs more plugin delay than the mixer can line up
    const int pdcWanted = mix.pdcWanted.load(), pdcCap = mix.getPdcCap();
    perf.getDynamicObject()->setProperty ("pdc", pdcWanted);
    perf.getDynamicObject()->setProperty ("pdcCap", pdcCap);
    if (pdcWanted > pdcCap && pdcWanted != pdcOverLogged)
    {
        pdcOverLogged = pdcWanted;
        juce::String line = "[pdc] the show needs " + juce::String (pdcWanted) + " samples of delay compensation, over the "
                            + juce::String (pdcCap) + "-sample limit: paths through these plugins are out of time:";
        for (auto& l : plugins.latencies (2048)) line << " " << l.name << " on " << l.strip << " " << l.samples << ";";
        std::cout << line << std::endl;
    }
    else if (pdcWanted <= pdcCap) pdcOverLogged = 0;
    {
        juce::Array<juce::var> slow;
        for (auto& l : plugins.latencies (2048)) if (slow.size() < 6) slow.add (arr ({ l.name, l.strip, l.samples }));
        perf.getDynamicObject()->setProperty ("latent", slow);
    }
    if (stuckMs > 1000)
    {
        perf.getDynamicObject()->setProperty ("stuckMs", juce::roundToInt (stuckMs));
        perf.getDynamicObject()->setProperty ("stuckIn", crash::nameOf (crash::audioThreadTag()));
    }
    if (soak.active())
    {
        soakSecond (avg, peak, blocks, overruns, xruns, disk, (bool) perf["noBlocks"], stuckMs > 1000 ? juce::roundToInt (stuckMs) : 0, (double) path["share"], playing);
        if (pdcWanted > pdcCap && ! soakPdcOver) soak.addEvent ("warning", "pdc", "Delay compensation over the limit: " + juce::String (pdcWanted) + " samples wanted, " + juce::String (pdcCap) + " possible");
        soakPdcOver = pdcWanted > pdcCap;
        perf.getDynamicObject()->setProperty ("soak", soak.status());
    }
    send (perf);
}

void Engine::changeListenerCallback (juce::ChangeBroadcaster*)
{
    if (auto xml = devices.createStateXml())
    {
        // a master clock's aggregate is private and gone next launch: save the two real devices
        if (clockAggregate.isNotEmpty())
        {
            xml->setAttribute ("audioInputDeviceName", clockIn);
            xml->setAttribute ("audioOutputDeviceName", clockOut);
        }
        xml->writeTo (settingsFile);
    }
    if (devices.getCurrentAudioDevice() == nullptr) startVirtual();
    // plugin instances were prepared for the old rate/block: rebuild them from the last plan
    send (deviceInfo());
}

juce::StringArray Engine::splitIntoChunks (const juce::String& text, int id)
{
    juce::StringArray out;
    const int len = text.length();
    const int n = (len + kMaxPieceChars - 1) / kMaxPieceChars;
    for (int i = 0; i < n; ++i)
        out.add (juce::JSON::toString (obj ({ { "type", "chunk" }, { "id", id }, { "i", i }, { "n", n },
                                              { "data", text.substring (i * kMaxPieceChars, (i + 1) * kMaxPieceChars) } }), true));
    return out;
}

void Engine::send (const juce::var& msg, int clientId)
{
    if (extraSink) extraSink (msg);
    if (soak.active())
    {
        // failures other parts of the engine report to the console go into the soak log too
        const auto type = msg["type"].toString();
        if (type == "insert.error") soak.addEvent ("error", "plugin-error", "Plugin " + msg["slotId"].toString() + ": " + msg["message"].toString());
        else if (type == "mix.stalled") soak.addEvent ("error", "stall", "Plugin " + msg["plugin"].toString() + " stalled a mixer thread (strip " + msg["channel"].toString() + "): multi-core switched off");
        else if (type == "record.done" && (bool) msg["overrun"]) soak.addEvent ("error", "record-error", "Recording finished with dropped audio (disk overrun)");
        else if (type == "error") soak.addEvent ("error", "engine-error", msg["message"].toString());
    }
    const auto text = juce::JSON::toString (msg, true);
    auto deliver = [this, clientId] (const juce::String& t) {
        if (clientId) ws.sendTo (clientId, t);
        else ws.broadcast (t);
    };
    if (text.length() <= kMaxPieceChars) { deliver (text); return; }
    // big: small pieces, queued and sent a few per tick (see timerCallback)
    for (auto& piece : splitIntoChunks (text, ++chunkSeq)) outgoingPieces.emplace_back (clientId, piece);
    sendQueuedPieces();
}

void Engine::applyPlan (juce::var planJson)
{
    lastPlan = planJson;
    std::vector<InsertSpec> specs;
    const double sr = mix.getSampleRate();
    parsePlan (planJson, sr, nullptr, &specs);   // collect insert specs
    static size_t lastSlotCount = (size_t) -1;
    if (specs.size() != lastSlotCount)
        std::cout << "[plan] " << specs.size() << " plugin slot(s)" << std::endl;
    lastSlotCount = specs.size();
    plugins.syncInserts (specs);                 // create / remove plugin instances
    auto resolve = [this] (const juce::String& id) { return plugins.find (id); };
    auto plan = parsePlan (planJson, sr, resolve, nullptr);
    // playback clips: open their files here (message thread); the audio thread only reads buffered data
    prerollClips.clear();
    for (auto& c : plan->channels)
        for (auto& clip : c.clips)
        {
            clip.src = multitrack.open (clip.file);
            if (clip.src == nullptr) std::cout << "[playback] can't read " << clip.file << std::endl;
            else prerollClips.push_back ({ clip.src, clip.start, clip.offset, clip.duration });
        }
    mix.setPlan (std::move (plan));
}

void Engine::handleMessage (int clientId, const juce::String& text)
{
    const auto msg = juce::JSON::parse (text);
    const auto type = msg["type"].toString();
    if (type != "chunk")
    {
        const juce::SpinLock::ScopedLockType sl (lastMessageLock);
        lastMessage = type + (msg["slotId"].isString() ? " " + msg["slotId"].toString() : juce::String());
    }
    if (type == "chunk")
    {
        // a big message from the console, sent in pieces: reassemble, then handle it
        const auto key = juce::String (clientId) + ":" + msg["id"].toString();
        const int n = (int) msg["n"], i = (int) msg["i"];
        if (n <= 0 || n > 2000 || i < 0 || i >= n) return;
        auto& parts = incomingChunks[key];
        if (parts.size() != n) { parts.clear(); for (int k = 0; k < n; ++k) parts.add ({}); }
        parts.set (i, msg["data"].toString());
        if (i == n - 1) // pieces arrive in order on one connection
        {
            const auto whole = parts.joinIntoString ({});
            incomingChunks.erase (key);
            handleMessage (clientId, whole);
        }
        return;
    }
    // trace: what the console asks for (not the high-rate messages), plus console errors
    if (type == "ui.log") { std::cout << "[ui] " << msg["text"].toString() << std::endl; return; }
    if (type == "midi.out") { midi.out (msg["port"].toString(), msg["msgs"]); return; } // high rate: no trace
    if (type == "remote.state" || type == "remote.meters") { remote.fromConsole (type, text); return; } // high rate: no trace
    if (type != "plan" && type != "dock.bounds" && type != "insert.param" && type != "ping" && type != "show.autosave")
        std::cout << "[msg] " << type << (msg["slotId"].isString() ? " " + msg["slotId"].toString() : juce::String()) << std::endl;
    if (type == "plan") applyPlan (msg["plan"]);
    else if (type == "insert.param") plugins.setParam (msg["slotId"], msg["id"], (float) (double) msg["value"]);
    else if (type == "insert.setState") plugins.setState (msg["slotId"], msg["state"]);
    else if (type == "insert.editor") (bool) msg["open"] ? plugins.openEditor (msg["slotId"]) : plugins.closeEditor (msg["slotId"]);
    else if (type == "plugins.scan") plugins.startScan ((bool) msg["rescan"]);
    else if (type == "plugins.addFile") plugins.scanFileAsync (msg["path"]);
    else if (type == "plugins.skip") plugins.skipCurrentScan();
    else if (type == "plugins.list") send (obj ({ { "type", "plugins" }, { "list", plugins.describePlugins() }, { "scanning", plugins.isScanning() } }), clientId);
    else if (type == "device.list") send (deviceInfo(), clientId);
    else if (type == "midi.list") { send (midi.describe(), clientId); send (netMidi.describe(), clientId); }
    else if (type == "netmidi.set") netMidi.setEnabled ((bool) msg["enabled"], msg["name"].toString());
    else if (type == "netmidi.connect") netMidi.connect (msg["host"].toString(), (int) msg["port"]);
    else if (type == "netmidi.disconnect") netMidi.disconnect (msg["address"].toString());
    else if (type == "midi.use")
    {
        auto strings = [] (const juce::var& v) {
            juce::StringArray a;
            if (auto* arr = v.getArray()) for (const auto& x : *arr) a.add (x.toString());
            return a;
        };
        midi.use (strings (msg["inputs"]), strings (msg["outputs"]));
    }
    else if (type == "device.set") { restoreUntilMs = 0; setDevice (msg); }
    else if (type == "loudness.reset") mix.loudness.reset();
    else if (type == "osc.config")
    {
        engineSettings().setValue ("oscEnabled", (bool) msg["enabled"]);
        if (const int p = (int) msg["port"]; p > 0 && p < 65536) engineSettings().setValue ("oscPort", p);
        engineSettings().saveIfNeeded();
        send (applyOsc(), clientId);
    }
    else if (type == "osc.get") send (applyOsc(), clientId);
    else if (type == "remote.config")
    {
        engineSettings().setValue ("remoteEnabled", (bool) msg["enabled"]);
        if (const int p = (int) msg["port"]; p > 1023 && p < 65536) engineSettings().setValue ("remotePort", p);
        if (msg.hasProperty ("pin")) engineSettings().setValue ("remotePin", msg["pin"].toString().retainCharacters ("0123456789").substring (0, 8));
        engineSettings().saveIfNeeded();
        applyRemoteSettings(); // (its status goes to every console window)
    }
    else if (type == "remote.get") send (remote.status(), clientId);
    else if (type.startsWith ("soak.")) handleSoakMessage (clientId, type, msg);
    else if (type.startsWith ("show.") || type == "logic.open" || type == "media.import" || type == "media.check" || type == "media.relink" || type == "diag.save" || type == "intel.save" || type == "intel.open") handleShowMessage (clientId, type, msg); // file dialogs
    else if (type == "transport") handleTransport (clientId, msg);
    else if (type == "media.peaks")
    {
        // waveform overview for the timeline, worked out off the message thread
        const auto file = msg["file"].toString();
        const int perSecond = 20;
        std::weak_ptr<bool> ok = alive;
        jobs.addJob ([this, file, perSecond, ok, clientId] {
            auto data = multitrack.peaks (juce::File (file), perSecond);
            juce::MessageManager::callAsync ([this, file, perSecond, ok, clientId, data = std::move (data)] {
                if (ok.expired()) return;
                send (obj ({ { "type", "media.peaks" }, { "file", file }, { "perSecond", perSecond },
                             { "peaks", juce::Base64::toBase64 (data.data(), data.size()) } }), clientId);
            });
        });
    }
    else if (type == "insert.dock")
    {
        if (! plugins.dock (msg["slotId"]))
            send (obj ({ { "type", "insert.docked" }, { "slotId", juce::var() }, { "error", "The plugin GUI can only be docked inside the Merge app window" } }), clientId);
    }
    else if (type == "insert.undock") plugins.undock();
    else if (type == "dock.bounds")
    {
        if (onDockBounds)
            onDockBounds ({ (int) msg["x"], (int) msg["y"], (int) msg["w"], (int) msg["h"] }, (bool) msg["visible"]);
    }
    else if (type == "ping") send (obj ({ { "type", "pong" }, { "t", msg["t"] } }), clientId);
}

/** Transport from the console: run / stop, jump, and start / stop a recording of the armed
    channels (each to its own file, raw input before gain) and, optionally, the programme. */
void Engine::handleTransport (int clientId, const juce::var& msg)
{
    const double sr = mix.getSampleRate();
    const bool recordOn = (bool) msg["recording"];
    const bool run = (bool) msg["playing"] || recordOn;
    const auto seekVar = msg["seek"];
    const juce::int64 seek = seekVar.isDouble() || seekVar.isInt() || seekVar.isInt64() ? (juce::int64) std::llround (juce::jmax (0.0, (double) seekVar) * sr) : -1;
    if (! recordOn && mix.isRecording()) finishRecording (clientId);
    if (recordOn && ! mix.isRecording())
    {
        std::vector<Multitrack::Track> tracks;
        if (auto* armed = msg["armed"].getArray())
            for (auto& a : *armed)
            {
                const auto id = a["id"].toString();
                if (! id.startsWith ("ch")) continue;
                tracks.push_back ({ id.substring (2).getIntValue() - 1, a["name"].toString(), (bool) a["stereo"] ? 2 : 1 });
            }
        const auto show = msg["show"].toString().isNotEmpty() ? msg["show"].toString() : juce::String ("Merge");
        const auto folder = juce::File::getSpecialLocation (juce::File::userMusicDirectory).getChildFile ("Merge Recordings")
                                .getChildFile (juce::File::createLegalFileName (show + " " + juce::Time::getCurrentTime().formatted ("%Y-%m-%d %H-%M-%S")));
        auto session = multitrack.createSession (folder, tracks, (bool) msg["program"], sr, kNumChannels);
        if (session == nullptr || (tracks.empty() && ! session->program))
            send (obj ({ { "type", "record.done" }, { "error", session ? "Nothing to record: arm a channel or Record PGM" : "Can't create " + folder.getFullPathName() } }), clientId);
        else
        {
            std::cout << "[record] " << tracks.size() << " track(s) to " << folder.getFullPathName() << std::endl;
            recordingShow = folder.getFullPathName();
            mix.startRecording (std::move (session));
        }
    }
    const auto loop = msg["loop"];
    if (loop.isObject())
        mix.setLoop ((bool) loop["on"], (juce::int64) std::llround ((double) loop["start"] * sr), (juce::int64) std::llround ((double) loop["end"] * sr));
    // starting playback: wait (briefly) until every clip under the playhead has its first audio
    // read from disk, so the first second doesn't play gaps
    if (run && ! mix.isTransportRunning() && ! recordOn)
        prerollFrom (seek >= 0 ? seek : mix.transportPosition());
    mix.setTransport (run, seek);
}

void Engine::prerollFrom (juce::int64 sample)
{
    const double sr = mix.getSampleRate();
    if (sr <= 0 || prerollClips.empty()) return;
    const double t = (double) sample / sr;
    const auto t0 = juce::Time::getMillisecondCounterHiRes();
    juce::AudioBuffer<float> tmp (2, 8192);
    int primed = 0, late = 0;
    for (const auto& c : prerollClips)
    {
        // clips playing at the playhead or starting in the next 2 s
        if (c.src == nullptr || c.src->reader == nullptr || c.start > t + 2.0 || c.start + c.duration <= t) continue;
        const double into = juce::jmax (0.0, t - c.start) + c.offset;
        const auto pos = (juce::int64) (into * c.src->sampleRate);
        auto* buffered = dynamic_cast<juce::BufferingAudioReader*> (c.src->reader.get());
        const double left = 1500.0 - (juce::Time::getMillisecondCounterHiRes() - t0); // at most 1.5 s in all
        if (buffered != nullptr) buffered->setReadTimeout (juce::jmax (0, (int) left));
        float* d[2] = { tmp.getWritePointer (0), tmp.getWritePointer (1) };
        const bool ok = c.src->reader->read (d, juce::jlimit (1, 2, c.src->numChannels), pos, tmp.getNumSamples());
        if (buffered != nullptr) buffered->setReadTimeout (0);
        ok ? ++primed : ++late;
    }
    const auto ms = juce::Time::getMillisecondCounterHiRes() - t0;
    if (primed + late > 0)
        std::cout << "[playback] pre-roll: " << primed << " clip(s) ready in " << juce::roundToInt (ms) << " ms"
                  << (late ? ", " + juce::String (late) + " not ready in time" : juce::String()) << std::endl;
    if (late > 0) soak.addEvent ("warning", "disk", juce::String (late) + " clip(s) not read from disk in time when playback started");
}

void Engine::finishRecording (int clientId)
{
    auto s = mix.stopRecording();
    if (s == nullptr) return;
    const double sr = mix.getSampleRate();
    const double start = (double) juce::jmax ((juce::int64) 0, s->startSample.load()) / sr;
    const double duration = (double) s->samplesWritten.load() / sr;
    juce::Array<juce::var> takes;
    for (size_t c = 0; c < s->channel.size(); ++c)
        if (s->channel[c])
            takes.add (obj ({ { "trackId", "ch" + juce::String ((int) c + 1) }, { "file", s->channelFile[c] }, { "channels", s->channelWidth[c] },
                              { "start", start }, { "duration", duration } }));
    if (s->program)
        takes.add (obj ({ { "trackId", "pgm" }, { "file", s->programFile }, { "channels", 2 }, { "start", start }, { "duration", duration } }));
    const bool overrun = s->overrun.load();
    s.reset(); // finishes the files (the writers flush what's left in their buffers)
    std::cout << "[record] done: " << takes.size() << " file(s), " << duration << " s" << (overrun ? " (disk overrun)" : "") << std::endl;
    send (obj ({ { "type", "record.done" }, { "folder", recordingShow }, { "takes", takes }, { "overrun", overrun } }), clientId);
}

void Engine::filesDropped (const juce::StringArray& paths, double x, double y)
{
    juce::Array<juce::File> list;
    for (const auto& p : paths)
    {
        const juce::File f (p);
        if (f.isDirectory())
        {
            auto inside = f.findChildFiles (juce::File::findFiles, false);
            inside.sort();
            list.addArray (inside);
        }
        else list.add (f);
    }
    juce::Array<juce::var> files;
    for (const auto& f : list)
        if (auto info = multitrack.describe (f)) // audio files only: anything else is skipped
            files.add (obj ({ { "file", info->path }, { "name", info->name }, { "duration", info->duration },
                              { "channels", info->channels }, { "sampleRate", info->sampleRate } }));
    std::cout << "[drop] " << paths.size() << " item(s), " << files.size() << " audio file(s)" << std::endl;
    send (obj ({ { "type", "media.dropped" }, { "files", files }, { "x", x }, { "y", y },
                 { "skipped", list.size() - files.size() } }));
}

juce::File Engine::showFolder() const
{
    auto dir = juce::File::getSpecialLocation (juce::File::userDocumentsDirectory).getChildFile ("Merge Shows");
    dir.createDirectory();
    return dir;
}

bool Engine::writeDiagnostics (const juce::File& zip, const juce::File& appData, const juce::StringPairArray& extra)
{
    juce::ZipFile::Builder b;
    // text added from memory: kept alive until the zip is written
    std::vector<std::unique_ptr<juce::MemoryBlock>> keep;
    auto addText = [&] (const juce::String& name, const juce::String& text) {
        auto& mb = keep.emplace_back (std::make_unique<juce::MemoryBlock> (text.toRawUTF8(), text.getNumBytesAsUTF8()));
        b.addEntry (new juce::MemoryInputStream (*mb, false), 9, name, juce::Time::getCurrentTime());
    };
    for (const auto& key : extra.getAllKeys()) addText (key, extra[key]);
    for (const auto* name : { "merge.log", "merge.previous.log", "crash-plugin.txt", "current-show.merge.json", "surfaces.json", "osc.json" })
        if (const auto f = appData.getChildFile (name); f.existsAsFile() && f.getSize() < 50 * 1024 * 1024)
            b.addFile (f, 9, name);
    // the latest soak-test run, if there is one
    if (const auto soakDir = SoakRecorder::lastFolder (appData.getChildFile ("Soak")); soakDir.isDirectory())
        for (const auto& f : soakDir.findChildFiles (juce::File::findFiles, false))
            if (f.getSize() < 50 * 1024 * 1024) b.addFile (f, 9, "soak/" + f.getFileName());
   #if JUCE_MAC
    // macOS crash reports for Merge from the last week (newest 5)
    auto reports = juce::File ("~/Library/Logs/DiagnosticReports").findChildFiles (juce::File::findFiles, false, "Merge*");
    std::sort (reports.begin(), reports.end(), [] (const juce::File& x, const juce::File& y) { return x.getLastModificationTime() > y.getLastModificationTime(); });
    const auto weekAgo = juce::Time::getCurrentTime() - juce::RelativeTime::days (7);
    for (int i = 0, added = 0; i < reports.size() && added < 5; ++i)
        if (reports[i].getLastModificationTime() > weekAgo) { b.addFile (reports[i], 9, "crash-reports/" + reports[i].getFileName()); ++added; }
   #endif
    zip.deleteFile();
    juce::FileOutputStream out (zip);
    if (! out.openedOk()) return false;
    const bool ok = b.writeToStream (out, nullptr);
    out.flush();
    return ok && ! out.getStatus().failed();
}

juce::var Engine::findMedia (const juce::StringArray& files, const juce::Array<juce::File>& dirs, int depth)
{
    auto* moved = new juce::DynamicObject();
    juce::Array<juce::var> missing;
    // names still wanted -> their old paths (several clips can share one file)
    std::map<juce::String, juce::StringArray> wanted;
    for (const auto& path : files)
    {
        if (path.isEmpty() || moved->hasProperty (path)) continue;
        const juce::File f (juce::File::isAbsolutePath (path) ? path : juce::String());
        if (f.existsAsFile()) continue;
        wanted[f.getFileName().isNotEmpty() ? f.getFileName().toLowerCase() : path.fromLastOccurrenceOf ("/", false, false).toLowerCase()].addIfNotAlreadyThere (path);
    }
    // a folder's own files before its subfolders; at most 20000 folders
    int visited = 0;
    std::function<void (const juce::File&, int)> walk = [&] (const juce::File& dir, int left) {
        if (wanted.empty() || ++visited > 20000) return;
        juce::Array<juce::File> subdirs;
        for (const auto& entry : juce::RangedDirectoryIterator (dir, false, "*", juce::File::findFilesAndDirectories | juce::File::ignoreHiddenFiles))
        {
            const auto& f = entry.getFile();
            if (entry.isDirectory()) { subdirs.add (f); continue; }
            if (auto it = wanted.find (f.getFileName().toLowerCase()); it != wanted.end())
            {
                for (const auto& old : it->second) moved->setProperty (old, f.getFullPathName());
                wanted.erase (it);
            }
        }
        if (left > 0)
            for (const auto& d : subdirs) walk (d, left - 1);
    };
    for (const auto& d : dirs)
        if (d.isDirectory()) walk (d, depth);
    for (const auto& [name, olds] : wanted)
        for (const auto& old : olds) missing.add (old);
    return obj ({ { "moved", juce::var (moved) }, { "missing", missing } });
}

bool Engine::writeAtomically (const juce::File& f, const juce::String& text)
{
    juce::TemporaryFile tmp (f);
    return tmp.getFile().replaceWithText (text) && tmp.overwriteTargetFileWithTemporary();
}

juce::File Engine::writeBackup (const juce::File& dir, const juce::String& showName, const juce::String& text, int keepDays)
{
    dir.createDirectory();
    const auto now = juce::Time::getCurrentTime();
    const auto base = juce::File::createLegalFileName (showName.isNotEmpty() ? showName : juce::String ("Untitled show"));
    auto f = dir.getChildFile (base + " " + now.formatted ("%Y-%m-%d %H-%M-%S") + ".merge.json");
    if (! writeAtomically (f, text)) return {};
    const auto cutoff = now - juce::RelativeTime::days (keepDays);
    for (const auto& old : dir.findChildFiles (juce::File::findFiles, false, "*.merge.json"))
        if (old.getLastModificationTime() < cutoff) old.deleteFile();
    return f;
}

/** Show files on disk: autosave (reopen into the last show) and native Save As / Open dialogs,
    which the embedded web view can't do itself. */
void Engine::handleShowMessage (int clientId, const juce::String& type, const juce::var& msg)
{
    const auto appData = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile (MERGE_DATA_FOLDER);
    appData.createDirectory();
    const auto autosave = appData.getChildFile ("current-show.merge.json");

    if (type == "show.presets.load")
    {
        // channel strip presets: one library file for every show
        const auto f = appData.getChildFile ("strip-presets.json");
        send (obj ({ { "type", "presets" }, { "text", f.existsAsFile() ? juce::var (f.loadFileAsString()) : juce::var() } }), clientId);
        return;
    }
    if (type == "show.surfaces.load")
    {
        // control surface setup belongs to this computer (its MIDI ports), not to a show
        const auto f = appData.getChildFile ("surfaces.json");
        send (obj ({ { "type", "surfaces" }, { "text", f.existsAsFile() ? juce::var (f.loadFileAsString()) : juce::var() } }), clientId);
        return;
    }
    if (type == "show.surfaces.save")
    {
        writeAtomically (appData.getChildFile ("surfaces.json"), msg["text"].toString());
        return;
    }
    if (type == "show.presets.save")
    {
        writeAtomically (appData.getChildFile ("strip-presets.json"), msg["text"].toString());
        return;
    }
    const auto backups = appData.getChildFile ("Backups");
    if (type == "show.autosave")
    {
        // atomic: write a temp file then swap, so a crash mid-write never corrupts the show
        const auto text = msg["text"].toString();
        writeAtomically (autosave, text);
        // and every 5 minutes (if it changed) a dated backup, kept for a week
        const auto now = juce::Time::currentTimeMillis();
        const auto hash = text.hashCode64();
        if (now - lastBackupMs >= 5 * 60 * 1000 && hash != lastBackupHash)
        {
            lastBackupMs = now;
            lastBackupHash = hash;
            writeBackup (backups, msg["name"].toString(), text);
        }
    }
    else if (type == "show.backups.list")
    {
        juce::Array<juce::var> list;
        auto files = backups.findChildFiles (juce::File::findFiles, false, "*.merge.json");
        std::sort (files.begin(), files.end(), [] (const juce::File& a, const juce::File& b) { return a.getLastModificationTime() > b.getLastModificationTime(); });
        for (const auto& f : files)
            list.add (obj ({ { "file", f.getFileName() }, { "time", (double) f.getLastModificationTime().toMilliseconds() }, { "size", (double) f.getSize() } }));
        send (obj ({ { "type", "show.backups" }, { "list", list } }), clientId);
    }
    else if (type == "show.backups.open")
    {
        // only a file in the backups folder, by name
        const auto f = backups.getChildFile (juce::File::createLegalFileName (msg["file"].toString()));
        if (f.existsAsFile() && f.isAChildOf (backups))
            send (obj ({ { "type", "show.opened" }, { "text", f.loadFileAsString() }, { "path", juce::var() }, { "backup", f.getFileName() } }), clientId);
    }
    else if (type == "show.save")
    {
        // Save: straight to the show's own file (the console sends Save As when it has none)
        const juce::File f (msg["path"].toString());
        const bool ok = juce::File::isAbsolutePath (msg["path"].toString()) && f.getParentDirectory().isDirectory()
                        && writeAtomically (f, msg["text"].toString());
        if (ok) addRecentShow (f);
        send (obj ({ { "type", "show.saved" }, { "ok", ok }, { "path", f.getFullPathName() } }), clientId);
    }
    else if (type == "show.loadAutosave")
    {
        send (obj ({ { "type", "show.autosave" }, { "text", autosave.existsAsFile() ? juce::var (autosave.loadFileAsString()) : juce::var() } }), clientId);
    }
    else if (type == "show.saveAs")
    {
        const auto text = msg["text"].toString();
        const auto name = msg["name"].toString().isNotEmpty() ? msg["name"].toString() : juce::String ("Show");
        chooser = std::make_unique<juce::FileChooser> ("Save show", showFolder().getChildFile (juce::File::createLegalFileName (name) + ".merge.json"), "*.json");
        chooser->launchAsync (juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles | juce::FileBrowserComponent::warnAboutOverwriting,
                              [this, text, clientId] (const juce::FileChooser& fc) {
                                  auto f = fc.getResult();
                                  if (f == juce::File()) return;
                                  if (! f.getFileName().endsWithIgnoreCase (".json")) f = f.withFileExtension (".merge.json");
                                  const bool ok = writeAtomically (f, text);
                                  if (ok) addRecentShow (f);
                                  send (obj ({ { "type", "show.saved" }, { "ok", ok }, { "path", f.getFullPathName() } }), clientId);
                              });
    }
#if MERGE_INTELLIGENCE
    else if (type == "intel.open")
    {
        // Intelligence Beta: a Sound Profile made in the Intelligence Lab (its workspaces live in
        // Documents/Merge Intelligence Lab/<workspace>/profiles/<profile>/profile.json)
        auto dir = juce::File::getSpecialLocation (juce::File::userDocumentsDirectory).getChildFile ("Merge Intelligence Lab");
        chooser = std::make_unique<juce::FileChooser> ("Open a Sound Profile", dir.isDirectory() ? dir : juce::File::getSpecialLocation (juce::File::userDocumentsDirectory), "*.json");
        chooser->launchAsync (juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles,
                              [this, clientId] (const juce::FileChooser& fc) {
                                  const auto f = fc.getResult();
                                  if (f.existsAsFile()) send (obj ({ { "type", "intel.opened" }, { "text", f.loadFileAsString() }, { "name", f.getFileName() } }), clientId);
                              });
    }
    else if (type == "intel.save")
    {
        // Intelligence Beta: save a report the console made (e.g. the plugin list) where the engineer chooses
        const auto text = msg["text"].toString();
        const auto name = msg["name"].toString().isNotEmpty() ? msg["name"].toString() : juce::String ("Merge Intelligence report.json");
        auto dir = juce::File::getSpecialLocation (juce::File::userDocumentsDirectory).getChildFile ("Merge Intelligence");
        dir.createDirectory();
        chooser = std::make_unique<juce::FileChooser> ("Save report", dir.getChildFile (juce::File::createLegalFileName (name)), "*.json");
        chooser->launchAsync (juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles | juce::FileBrowserComponent::warnAboutOverwriting,
                              [this, text, clientId] (const juce::FileChooser& fc) {
                                  auto f = fc.getResult();
                                  if (f == juce::File()) return;
                                  const bool ok = writeAtomically (f, text);
                                  send (obj ({ { "type", "intel.saved" }, { "ok", ok }, { "name", f.getFileName() } }), clientId);
                              });
    }
#endif
    else if (type == "logic.open")
    {
        // a Logic Pro project: the console turns its ProjectData into a show
        chooser = std::make_unique<juce::FileChooser> ("Import Logic Pro project", juce::File::getSpecialLocation (juce::File::userMusicDirectory), "*.logicx");
        chooser->launchAsync (juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles | juce::FileBrowserComponent::canSelectDirectories,
                              [this, clientId] (const juce::FileChooser& fc) {
                                  const auto pkg = fc.getResult();
                                  if (pkg == juce::File()) return;
                                  // the most recently saved alternative's ProjectData (or the file itself)
                                  juce::File data = pkg.existsAsFile() ? pkg : juce::File();
                                  for (const auto& f : pkg.getChildFile ("Alternatives").findChildFiles (juce::File::findDirectories, false))
                                      if (auto pd = f.getChildFile ("ProjectData"); pd.existsAsFile() && (data == juce::File() || pd.getLastModificationTime() > data.getLastModificationTime()))
                                          data = pd;
                                  juce::MemoryBlock mb;
                                  if (data == juce::File() || ! data.loadFileAsData (mb))
                                  {
                                      send (obj ({ { "type", "logic.opened" }, { "error", "No ProjectData in " + pkg.getFileName() } }), clientId);
                                      return;
                                  }
                                  send (obj ({ { "type", "logic.opened" }, { "name", pkg.getFileNameWithoutExtension() },
                                               { "data", juce::Base64::toBase64 (mb.getData(), mb.getSize()) } }), clientId);
                              });
    }
    else if (type == "diag.save")
    {
        // everything needed to look into a problem, in one zip the engineer can send
        juce::StringPairArray extra;
        extra.set ("system.txt", systemReport());
        juce::String list;
        for (const auto& d : plugins.getKnownList().getTypes())
            list << d.pluginFormatName << "\t" << d.manufacturerName << "\t" << d.name << "\t" << d.version << (d.isInstrument ? "\tinstrument" : "") << "\n";
        extra.set ("plugins.txt", list);
        extra.set ("console.txt", msg["text"].toString()); // the console's own notes (perf, notices)
        const auto name = "Merge diagnostics " + juce::Time::getCurrentTime().formatted ("%Y-%m-%d %H-%M") + ".zip";
        chooser = std::make_unique<juce::FileChooser> ("Save diagnostics", juce::File::getSpecialLocation (juce::File::userDesktopDirectory).getChildFile (name), "*.zip");
        chooser->launchAsync (juce::FileBrowserComponent::saveMode | juce::FileBrowserComponent::canSelectFiles | juce::FileBrowserComponent::warnAboutOverwriting,
                              [this, extra, appData, clientId] (const juce::FileChooser& fc) {
                                  auto f = fc.getResult();
                                  if (f == juce::File()) return;
                                  if (! f.hasFileExtension ("zip")) f = f.withFileExtension ("zip");
                                  const bool ok = writeDiagnostics (f, appData, extra);
                                  std::cout << "[diag] " << (ok ? "saved " : "could not save ") << f.getFullPathName() << std::endl;
                                  send (obj ({ { "type", "diag.saved" }, { "ok", ok }, { "path", f.getFullPathName() } }), clientId);
                              });
    }
    else if (type == "media.check" || type == "media.relink")
    {
        // a show's audio files that aren't where it says (moved to another Mac or drive): look for
        // them by name next to the show (check), or in a folder the engineer picks (relink)
        juce::StringArray files;
        if (auto* a = msg["files"].getArray()) for (auto& f : *a) files.add (f.toString());
        auto reply = [this, clientId] (const juce::var& found) { send (obj ({ { "type", "media.checked" }, { "moved", found["moved"] }, { "missing", found["missing"] } }), clientId); };
        if (type == "media.check")
        {
            juce::Array<juce::File> dirs;
            if (const auto sp = msg["showPath"].toString(); juce::File::isAbsolutePath (sp)) dirs.add (juce::File (sp).getParentDirectory());
            reply (findMedia (files, dirs, 3));
        }
        else
        {
            chooser = std::make_unique<juce::FileChooser> ("Find the missing audio files (choose the folder they are in)", juce::File::getSpecialLocation (juce::File::userMusicDirectory));
            chooser->launchAsync (juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectDirectories,
                                  [files, reply] (const juce::FileChooser& fc) {
                                      const auto dir = fc.getResult();
                                      if (! dir.isDirectory()) return;
                                      reply (findMedia (files, { dir }, 6));
                                  });
        }
    }
    else if (type == "media.import")
    {
        // audio files for the timeline (a prerecorded multitrack for virtual soundcheck, or one file)
        const auto track = msg["track"];
        chooser = std::make_unique<juce::FileChooser> ("Import audio", juce::File::getSpecialLocation (juce::File::userMusicDirectory),
                                                       "*.wav;*.aif;*.aiff;*.flac;*.caf;*.mp3;*.m4a");
        const int flags = juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles
                          | ((bool) msg["multiple"] ? juce::FileBrowserComponent::canSelectMultipleItems : 0);
        chooser->launchAsync (flags, [this, clientId, track] (const juce::FileChooser& fc) {
            juce::Array<juce::var> files;
            for (const auto& f : fc.getResults())
                if (auto info = multitrack.describe (f))
                    files.add (obj ({ { "file", info->path }, { "name", info->name }, { "duration", info->duration },
                                      { "channels", info->channels }, { "sampleRate", info->sampleRate } }));
            if (! files.isEmpty()) send (obj ({ { "type", "media.imported" }, { "track", track }, { "files", files } }), clientId);
        });
    }
    else if (type == "show.open")
    {
        chooser = std::make_unique<juce::FileChooser> ("Open show", showFolder(), "*.json");
        chooser->launchAsync (juce::FileBrowserComponent::openMode | juce::FileBrowserComponent::canSelectFiles,
                              [this, clientId] (const juce::FileChooser& fc) {
                                  const auto f = fc.getResult();
                                  if (! f.existsAsFile()) return;
                                  addRecentShow (f);
                                  send (obj ({ { "type", "show.opened" }, { "text", f.loadFileAsString() }, { "path", f.getFullPathName() } }), clientId);
                              });
    }
    else if (type == "show.openPath")
    {
        // a show from the recent list (an existing .json file, by its full path)
        const auto path = msg["path"].toString();
        const juce::File f (juce::File::isAbsolutePath (path) ? path : juce::String());
        if (f.existsAsFile() && f.getFileName().endsWithIgnoreCase (".json"))
        {
            addRecentShow (f);
            send (obj ({ { "type", "show.opened" }, { "text", f.loadFileAsString() }, { "path", f.getFullPathName() } }), clientId);
        }
        else send (obj ({ { "type", "show.openFailed" }, { "path", path } }), clientId);
    }
    else if (type == "show.recent")
    {
        // the loading screen: recent shows, and the last session (the autosave) with its show's name
        juce::var last;
        if (autosave.existsAsFile())
        {
            const auto parsed = juce::JSON::parse (autosave.loadFileAsString());
            last = obj ({ { "time", (double) autosave.getLastModificationTime().toMilliseconds() },
                          { "name", parsed["show"]["showName"].toString() } });
        }
        send (obj ({ { "type", "show.recent" }, { "list", recentShows() }, { "last", last } }), clientId);
    }
}

juce::var Engine::deviceInfo()
{
    juce::Array<juce::var> types;
    for (auto* t : devices.getAvailableDeviceTypes())
    {
        t->scanForDevices();
        juce::Array<juce::var> ins, outs;
        for (auto& n : t->getDeviceNames (true)) if (! n.startsWith ("Merge: ")) ins.add (n);  // not our own aggregate
        for (auto& n : t->getDeviceNames (false)) if (! n.startsWith ("Merge: ")) outs.add (n);
        types.add (obj ({ { "name", t->getTypeName() }, { "inputs", ins }, { "outputs", outs } }));
    }
    auto* o = new juce::DynamicObject();
    o->setProperty ("type", "device");
    o->setProperty ("types", types);
    if (auto* d = devices.getCurrentAudioDevice())
    {
        juce::AudioDeviceManager::AudioDeviceSetup setup;
        devices.getAudioDeviceSetup (setup);
        juce::Array<juce::var> inNames, outNames, rates, sizes;
        for (auto& n : d->getInputChannelNames()) inNames.add (n);
        {
            const auto names = d->getOutputChannelNames();
            for (int i = juce::jmin (clockOutOffset.load(), names.size()); i < names.size(); ++i) outNames.add (names[i]);
        }
        for (auto r : d->getAvailableSampleRates()) rates.add (r);
        for (auto b : d->getAvailableBufferSizes()) sizes.add (b);
        o->setProperty ("virtual", false);
        o->setProperty ("deviceType", d->getTypeName());
        o->setProperty ("inputDevice", clockAggregate.isNotEmpty() ? clockIn : setup.inputDeviceName);
        o->setProperty ("outputDevice", clockAggregate.isNotEmpty() ? clockOut : setup.outputDeviceName);
        o->setProperty ("masterClock", clockMaster);
        o->setProperty ("clockActive", clockAggregate.isNotEmpty());
        o->setProperty ("sampleRate", d->getCurrentSampleRate());
        o->setProperty ("bufferSize", d->getCurrentBufferSizeSamples());
        o->setProperty ("latencyMs", 1000.0 * (d->getInputLatencyInSamples() + d->getOutputLatencyInSamples() + d->getCurrentBufferSizeSamples()) / d->getCurrentSampleRate());
        o->setProperty ("inputs", inNames);
        o->setProperty ("outputs", outNames);
        o->setProperty ("sampleRates", rates);
        o->setProperty ("bufferSizes", sizes);
    }
    else
    {
        o->setProperty ("virtual", true);
        o->setProperty ("sampleRate", mix.getSampleRate());
        o->setProperty ("bufferSize", mix.getMaxBlock());
        o->setProperty ("inputs", juce::Array<juce::var>());
        o->setProperty ("outputs", arr ({ "Virtual L", "Virtual R" }));
    }
    return juce::var (o);
}

void Engine::setDevice (const juce::var& msg)
{
    if (msg["deviceType"].toString().isNotEmpty() && msg["deviceType"].toString() != devices.getCurrentAudioDeviceType())
        devices.setCurrentAudioDeviceType (msg["deviceType"].toString(), true);
    juce::AudioDeviceManager::AudioDeviceSetup setup;
    devices.getAudioDeviceSetup (setup);
    // the real devices (behind the aggregate, if one is open)
    juce::String inName = clockAggregate.isNotEmpty() ? clockIn : setup.inputDeviceName;
    juce::String outName = clockAggregate.isNotEmpty() ? clockOut : setup.outputDeviceName;
    if (msg.hasProperty ("inputDevice")) inName = msg["inputDevice"].toString();
    if (msg.hasProperty ("outputDevice")) outName = msg["outputDevice"].toString();
    if (msg.hasProperty ("masterClock")) clockMaster = msg["masterClock"].toString();
    setup.inputDeviceName = inName;
    setup.outputDeviceName = outName;
    clockIn = inName;
    clockOut = outName;
    clockOutOffset = 0;
    const bool wasAggregate = clockAggregate.isNotEmpty();
    clockAggregate = {};
   #if JUCE_MAC
    if (wasAggregate) devices.closeAudioDevice(); // the old aggregate goes away with the device that used it
    const bool wantClock = devices.getCurrentAudioDeviceType() == "CoreAudio" && inName.isNotEmpty() && outName.isNotEmpty() && inName != outName
                           && (clockMaster == "input" || clockMaster == "output");
    if (wantClock)
    {
        juce::String agg, why;
        int offset = 0;
        if (macCreateClockAggregate (inName, outName, clockMaster == "input", agg, offset, why))
        {
            clockAggregate = agg;
            clockOutOffset = offset;
            setup.inputDeviceName = setup.outputDeviceName = agg;
            // macOS publishes a new aggregate a moment later: opening it before it's listed fails
            if (auto* t = devices.getCurrentDeviceTypeObject())
                for (int tries = 0; tries < 30; ++tries)
                {
                    t->scanForDevices();
                    if (t->getDeviceNames (false).contains (agg)) break;
                    juce::Thread::sleep (100);
                }
            std::cout << "[device] master clock: " << (clockMaster == "input" ? inName : outName) << " (" << agg << ", skipping " << offset << " output(s))" << std::endl;
        }
        else
        {
            std::cout << "[device] master clock: couldn't join " << inName << " and " << outName << ": " << why << std::endl;
            send (obj ({ { "type", "error" }, { "message", "Master clock: couldn't join the two devices (" + why + "). They're bridged without one." } }));
        }
    }
    else if (wasAggregate)
        macDestroyClockAggregate();
   #endif
    engineSettings().setValue ("clockIn", clockIn);
    engineSettings().setValue ("clockOut", clockOut);
    engineSettings().setValue ("clockMaster", clockMaster);
    engineSettings().saveIfNeeded();
    if (msg.hasProperty ("sampleRate")) setup.sampleRate = (double) msg["sampleRate"];
    if (msg.hasProperty ("bufferSize")) setup.bufferSize = (int) msg["bufferSize"];
    setup.useDefaultInputChannels = setup.useDefaultOutputChannels = false;
    setup.inputChannels.clear();
    setup.outputChannels.clear();
    setup.inputChannels.setRange (0, 64, true);
    setup.outputChannels.setRange (0, 64 + clockOutOffset.load(), true);
    const auto err = devices.setAudioDeviceSetup (setup, true);
    if (devices.getCurrentAudioDevice() && ! devices.getCurrentAudioDevice()->isPlaying()) devices.addAudioCallback (this);
    else if (devices.getCurrentAudioDevice()) { devices.removeAudioCallback (this); devices.addAudioCallback (this); }
    if (! lastPlan.isVoid()) applyPlan (lastPlan);
    if (err.isNotEmpty()) send (obj ({ { "type", "error" }, { "message", "Audio device: " + err } }));
    send (deviceInfo());
}

void Engine::sendQueuedPieces()
{
    for (int k = 0; k < kPiecesPerTick && ! outgoingPieces.empty(); ++k)
    {
        const auto [clientId, piece] = outgoingPieces.front();
        outgoingPieces.pop_front();
        if (clientId) ws.sendTo (clientId, piece);
        else ws.broadcast (piece);
    }
}

void Engine::timerCallback()
{
    mainBeatMs.store (juce::Time::getMillisecondCounterHiRes(), std::memory_order_relaxed);
    sendQueuedPieces();
    mix.collectGarbage();
    if (++perfTick >= 30) { perfTick = 0; reportPerformance(); } // the timer runs at 30 Hz
    if (restoreUntilMs > 0)
    {
        const auto now = juce::Time::getMillisecondCounterHiRes();
        if (now > restoreUntilMs) { restoreUntilMs = 0; std::cout << "[device] gave up waiting for the saved devices" << std::endl; }
        else if (now >= nextRestoreMs)
        {
            nextRestoreMs = now + 1000.0;
            if (restoreSavedDevice()) { restoreUntilMs = 0; soak.addEvent ("info", "device", "Saved audio devices opened (they appeared after Merge started)"); }
        }
    }
    if (ws.numClients() == 0 && ! extraSink) return;
    juce::Array<juce::var> chans, buses, inputs, kpow, tone;
    bool anyK = false, anyTone = false;
    // the tone bands go out about 7 times a second (they keep adding up in between)
    mix.tone.analyse();
    const bool toneFrame = (++toneFrameCount % 4) == 0;
    for (int c = 0; c < kNumChannels; ++c)
    {
        // the source before gain, [peak, rms] (linear): line check sets each gain from these
        const auto [ipk, irms] = mix.takeInputStat (c);
        inputs.add (arr ({ round3 (ipk), juce::var (std::round ((double) irms * 1.0e5) / 1.0e5) }));
        // Intelligence: K-weighted mean square after the plugins (-1 = not measured)
        const float kp = mix.takeKPower (c);
        anyK = anyK || kp >= 0;
        kpow.add (kp >= 0 ? juce::var ((double) kp) : juce::var (-1));
        if (toneFrame)
        {
            float tb[ToneMeter::kBands];
            if (mix.tone.take (c, tb))
            {
                juce::Array<juce::var> bands;
                for (float v : tb) bands.add ((double) v);
                tone.add (bands);
                anyTone = true;
            }
            else tone.add (juce::var());
        }
        auto& m = mix.meters[(size_t) c];
        // [left / mono, gain reduction, right] (right differs only on stereo channels)
        chans.add (arr ({ round3 (m.l.exchange (0)), round3 (m.gr.load()), round3 (m.r.exchange (0)) }));
    }
    juce::Array<juce::var> space;
    bool anySpace = false;
    for (int b = 0; b < kNumBuses; ++b)
    {
        // Intelligence: [mid, side] mean squares after the bus fader (-1 = not measured)
        const auto [sm, ss] = mix.takeBusSpace (b);
        anySpace = anySpace || sm >= 0;
        space.add (sm >= 0 ? arr ({ juce::var ((double) sm), juce::var ((double) ss) }) : juce::var (-1));
        auto& m = mix.meters[(size_t) (kNumChannels + b)];
        buses.add (arr ({ round3 (m.l.exchange (0)), round3 (m.r.exchange (0)) }));
    }
    auto& mm = mix.meters[Mixer::kMeterMain];
    auto& mon = mix.meters[Mixer::kMeterMonitor];
    auto lufs = [] (float v) { return std::isfinite (v) ? juce::var (std::round ((double) v * 10.0) / 10.0) : juce::var(); };
    send (obj ({ { "type", "meters" },
                 { "ch", chans },
                 { "in", inputs },
                 { "kp", anyK ? juce::var (kpow) : juce::var() },
                 { "tb", anyTone ? juce::var (tone) : juce::var() },
                 { "bs", anySpace ? juce::var (space) : juce::var() },
                 { "bus", buses },
                 { "main", arr ({ round3 (mm.l.exchange (0)), round3 (mm.r.exchange (0)) }) },
                 { "mon", arr ({ round3 (mon.l.exchange (0)), round3 (mon.r.exchange (0)) }) },
                 { "loud", arr ({ lufs (mix.loudness.momentary), lufs (mix.loudness.shortTerm), lufs (mix.loudness.integrated) }) },
                 { "pdc", mix.pdcSamples.load() },
                 // transport position (s), whether it runs, and recording status
                 { "pos", (double) mix.transportPosition() / mix.getSampleRate() },
                 { "run", mix.isTransportRunning() },
                 { "rec", mix.isRecording() ? juce::var (obj ({ { "s", (double) mix.recordedSamples() / mix.getSampleRate() }, { "overrun", mix.recordOverrun() } })) : juce::var() },
                 // program true peak [L, R] (linear, 4x oversampled), max since last message
                 { "tp", arr ({ round3 (mix.mainTruePeak[0].exchange (0)), round3 (mix.mainTruePeak[1].exchange (0)) }) } }));
}

} // namespace merge

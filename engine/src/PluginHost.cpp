#include "Edition.h"
#include "PluginHost.h"
#include <iostream>
#if ! JUCE_WINDOWS
 #include <sys/resource.h>
#endif

namespace merge
{

/** ", peak memory 1234 MB": with the plugin loading lines, shows whether a big show runs the Mac out
    of memory (macOS then closes the app without a crash report). */
static juce::String peakMemoryText()
{
   #if JUCE_MAC || JUCE_LINUX
    rusage u {};
    if (getrusage (RUSAGE_SELF, &u) != 0) return {};
   #if JUCE_MAC
    const double mb = (double) u.ru_maxrss / (1024.0 * 1024.0); // bytes on macOS
   #else
    const double mb = (double) u.ru_maxrss / 1024.0;            // kilobytes on Linux
   #endif
    return ", peak memory " + juce::String (juce::roundToInt (mb)) + " MB";
   #else
    return {};
   #endif
}

#if JUCE_MAC
bool macAudioUnitIsIntelOnly (const juce::String& codes); // MacSupport.mm
#endif

/** An Audio Unit with no Apple Silicon code: macOS runs it in a helper process (see MacSupport.mm). */
static bool runsUnderRosetta (const juce::PluginDescription& d)
{
   #if JUCE_MAC
    return d.pluginFormatName == "AudioUnit" && macAudioUnitIsIntelOnly (d.fileOrIdentifier.fromLastOccurrenceOf ("/", false, false));
   #else
    juce::ignoreUnused (d);
    return false;
   #endif
}

/** Logs a message-thread step that took long enough to be felt as a freeze (finds UI stalls). */
struct SlowStep
{
    explicit SlowStep (const char* what) : label (what), t0 (juce::Time::getMillisecondCounterHiRes()) {}
    ~SlowStep()
    {
        const auto ms = juce::Time::getMillisecondCounterHiRes() - t0;
        if (ms > 150) std::cout << "[slow] " << label << " took " << juce::roundToInt (ms) << " ms" << std::endl;
    }
    const char* label;
    double t0;
};

// ======================================================================= HostedInsert
HostedInsert::HostedInsert (std::unique_ptr<juce::AudioPluginInstance> inst, int stripCh, double sr, int block)
    : instance (std::move (inst)), stripChannels (stripCh)
{
    // a second input bus is the sidechain (Trackspacer, compressors with an external key...)
    sidechainCapable = instance->getBusCount (true) > 1;
    applyLayout (false);
    prepare (sr, block);

    auto& params = instance->getParameters();
    numParams = params.size();
    paramDirty.reset (new std::atomic<bool>[(size_t) juce::jmax (1, numParams)]);
    for (int i = 0; i < numParams; ++i)
    {
        paramDirty[(size_t) i] = false;
        params[i]->addListener (this);
    }
    instance->addListener (this);
}

/** The strip's own width on the main bus (mono channels, stereo buses), falling back to stereo;
    with the sidechain input on (stereo, else mono) when asked and the plugin takes it. */
bool HostedInsert::applyLayout (bool withSidechain)
{
    auto tryLayout = [this] (const juce::AudioChannelSet& main, const juce::AudioChannelSet& side) {
        juce::AudioProcessor::BusesLayout l;
        l.inputBuses.add (main);
        // a sidechain bus removed earlier (main-only layout) is added back here
        const int ins = juce::jmax (instance->getBusCount (true), side.isDisabled() ? 1 : 2);
        for (int b = 1; b < ins; ++b) l.inputBuses.add (b == 1 ? side : juce::AudioChannelSet::disabled());
        l.outputBuses.add (main);
        for (int b = 1; b < instance->getBusCount (false); ++b) l.outputBuses.add (juce::AudioChannelSet::disabled());
        return instance->setBusesLayout (l);
    };
    bool ok = false, sideOn = false;
    if (withSidechain && sidechainCapable)
    {
        for (const auto& main : stripChannels == 1 ? std::vector<juce::AudioChannelSet> { juce::AudioChannelSet::mono(), juce::AudioChannelSet::stereo() }
                                                   : std::vector<juce::AudioChannelSet> { juce::AudioChannelSet::stereo() })
        {
            for (const auto& side : { juce::AudioChannelSet::stereo(), juce::AudioChannelSet::mono() })
                if (tryLayout (main, side)) { ok = sideOn = true; break; }
            if (ok) break;
        }
    }
    if (! ok)
    {
        // no sidechain key: exactly the set-up every plugin had before sidechain support (proven
        // with the full show): other buses off where the plugin allows, then the strip's width
        instance->disableNonMainBuses();
        auto tryMain = [this] (const juce::AudioChannelSet& set) {
            juce::AudioProcessor::BusesLayout l;
            l.inputBuses.add (set);
            l.outputBuses.add (set);
            return instance->setBusesLayout (l);
        };
        if (! (stripChannels == 1 && tryMain (juce::AudioChannelSet::mono())))
            tryMain (juce::AudioChannelSet::stereo());
        ok = true;
    }
    if (! ok) instance->disableNonMainBuses();
    sidechainOn = sideOn;
    mainChannels = juce::jmax (1, instance->getMainBusNumInputChannels());
    sidechainChannels = sideOn && instance->getBusCount (true) > 1 ? instance->getChannelCountOfBus (true, 1) : 0;
    keyLine.setSize (sideOn ? juce::jmax (1, sidechainChannels) : 0, sideOn ? (int) preparedRate + 1 : 0);
    keyLine.clear();
    keyPos = 0;
    pluginChannels = juce::jmax (1, juce::jmax (instance->getTotalNumInputChannels(), instance->getTotalNumOutputChannels()));
    return sideOn;
}

void HostedInsert::setSidechain (bool on)
{
    if (! sidechainCapable || on == sidechainOn) return;
    {
        const juce::ScopedLock sl (instance->getCallbackLock()); // the audio thread passes audio through meanwhile
        instance->releaseResources();
        applyLayout (on);
    }
    prepare (preparedRate, preparedBlock);
}

HostedInsert::~HostedInsert()
{
    for (auto* p : instance->getParameters()) p->removeListener (this);
    instance->removeListener (this);
    instance->releaseResources();
}

void HostedInsert::prepare (double sr, int block)
{
    const juce::ScopedLock sl (instance->getCallbackLock());
    instance->releaseResources();
    preparedRate = sr;
    preparedBlock = block;
    instance->setRateAndBufferSizeDetails (sr, block);
    instance->prepareToPlay (sr, block);
    scratch.setSize (pluginChannels, block);
    latency = instance->getLatencySamples();
    bypassDelay.setSize (juce::jmax (stripChannels, 2), juce::jmax (1, latency.load()));
    bypassDelay.clear();
    bypassPos = 0;
    dryBuf.setSize (juce::jmax (stripChannels, 2), block);
    dryBuf.clear();
    wetGain = bypass.load() ? 0.0f : 1.0f;
}

void HostedInsert::process (float* const* chans, int numChans, int n, const float* const* key, int keyChannels, float keyGain, int keyDelay) noexcept
{
    const int lat = latency.load();
    const int dryCh = juce::jmin (numChans, dryBuf.getNumChannels());
    if (n > dryBuf.getNumSamples()) return; // not prepared for a block this size: leave the audio as it is
    // the dry signal, delayed by the plugin's latency so it lines up with the plugin's output. It
    // always runs, so switching to it (bypass, or the plugin busy being reconfigured) never plays
    // stale audio, and a crossfade between the two never smears in time.
    const bool line = lat > 0 && bypassDelay.getNumSamples() >= lat;
    for (int c = 0; c < dryCh; ++c)
    {
        float* d = dryBuf.getWritePointer (c);
        if (! line) { juce::FloatVectorOperations::copy (d, chans[c], n); continue; }
        auto* buf = bypassDelay.getWritePointer (c);
        int p = bypassPos;
        for (int i = 0; i < n; ++i)
        {
            d[i] = buf[p];
            buf[p] = chans[c][i];
            if (++p >= lat) p = 0;
        }
    }
    if (line) bypassPos = (bypassPos + n) % lat;

    const bool wetWanted = ! bypass.load();
    auto useDry = [&] { for (int c = 0; c < dryCh; ++c) juce::FloatVectorOperations::copy (chans[c], dryBuf.getReadPointer (c), n); };
    if (! wetWanted && wetGain <= 0.0f) { useDry(); return; } // bypassed: the plugin isn't run at all

    const juce::ScopedTryLock lock (instance->getCallbackLock());
    if (! lock.isLocked() || n > scratch.getNumSamples())
    {
        // plugin busy being reconfigured (new settings, sidechain, sample rate): the dry signal, in
        // time, for these blocks; the plugin fades back in when it returns
        useDry();
        wetGain = 0.0f;
        return;
    }

    // never hand the plugin fewer channels than its layout has (it would write through a bad pointer)
    if (juce::jmax (instance->getTotalNumInputChannels(), instance->getTotalNumOutputChannels()) > juce::jmin (pluginChannels, scratch.getNumChannels()))
    {
        useDry();
        wetGain = 0.0f;
        return;
    }
    // every input channel gets the strip's audio (as before sidechain support); a sidechain input
    // with a key chosen is filled from the key just below
    for (int c = 0; c < pluginChannels; ++c)
        scratch.copyFrom (c, 0, chans[juce::jmin (c, numChans - 1)], n);
    // the sidechain input follows the main input in the buffer: the key, or silence
    for (int c = 0; c < sidechainChannels; ++c)
    {
        const int ch = mainChannels + c;
        if (ch >= scratch.getNumChannels()) break;
        const float* src = key != nullptr && keyChannels > 0 ? key[juce::jmin (c, keyChannels - 1)] : nullptr;
        float* dst = scratch.getWritePointer (ch);
        const int len = keyLine.getNumSamples();
        if (c < keyLine.getNumChannels() && len > 1)
        {
            // through the key line (always running, so a key switched on starts from real audio)
            float* lineBuf = keyLine.getWritePointer (c);
            const int d = juce::jlimit (0, len - 1, keyDelay);
            int p = keyPos;
            for (int i = 0; i < n; ++i)
            {
                lineBuf[p] = src != nullptr ? src[i] * keyGain : 0.0f;
                int rd = p - d;
                if (rd < 0) rd += len;
                dst[i] = lineBuf[rd];
                if (++p >= len) p = 0;
            }
        }
        else if (src != nullptr)
            juce::FloatVectorOperations::copyWithMultiply (dst, src, keyGain, n);
        else
            juce::FloatVectorOperations::clear (dst, n);
    }
    if (sidechainChannels > 0 && keyLine.getNumSamples() > 1) keyPos = (keyPos + n) % keyLine.getNumSamples();
    juce::AudioBuffer<float> view (scratch.getArrayOfWritePointers(), pluginChannels, n);
    midi.clear();
    {
        const crash::Scope blame (&renderTag); // a crash in here names this plugin
        const auto t0 = juce::Time::getHighResolutionTicks();
        instance->processBlock (view, midi);
        const auto dt = juce::Time::getHighResolutionTicks() - t0;
        cpuTicks.fetch_add (dt, std::memory_order_relaxed);
        recentTicks.store (recentTicks.load (std::memory_order_relaxed) * 0.9f + (float) dt * 0.1f, std::memory_order_relaxed);
    }

    if (numChans == 1 && mainChannels > 1)
    {
        // mono strip through a stereo-only plugin: fold back to mono
        juce::FloatVectorOperations::copy (chans[0], scratch.getReadPointer (0), n);
        juce::FloatVectorOperations::add (chans[0], scratch.getReadPointer (1), n);
        juce::FloatVectorOperations::multiply (chans[0], 0.5f, n);
    }
    else
    {
        for (int c = 0; c < numChans; ++c)
            juce::FloatVectorOperations::copy (chans[c], scratch.getReadPointer (juce::jmin (c, mainChannels - 1)), n);
    }
    // bypass switched (or the plugin just came back): a 10 ms crossfade between plugin and dry
    const float target = wetWanted ? 1.0f : 0.0f;
    if (wetGain == target) return;
    const float step = (float) (1.0 / (0.010 * juce::jmax (8000.0, preparedRate)));
    float g = wetGain;
    for (int i = 0; i < n; ++i)
    {
        g = target > g ? juce::jmin (target, g + step) : juce::jmax (target, g - step);
        for (int c = 0; c < dryCh; ++c) chans[c][i] = chans[c][i] * g + dryBuf.getReadPointer (c)[i] * (1.0f - g);
    }
    wetGain = g;
}

void HostedInsert::setCrashName (const juce::String& slotId)
{
    renderTag.set ("render", slotId, instance->getName());
    mainTag.set ("load", slotId, instance->getName());
}

void HostedInsert::parameterValueChanged (int index, float)
{
    // may be called on the audio thread: just flag it, the host timer reports it
    if (index >= 0 && index < numParams) paramDirty[(size_t) index] = true;
    paramsDirty = true;
    stateDirty = true;
}

void HostedInsert::audioProcessorChanged (juce::AudioProcessor* p, const ChangeDetails& d)
{
    if (d.latencyChanged) latency = p->getLatencySamples(); // bypass delay is resized on next prepare
    stateDirty = true;
}

int HostedInsert::findParam (const juce::String& id) const
{
    auto& params = instance->getParameters();
    for (int i = 0; i < params.size(); ++i)
    {
        if (auto* hp = dynamic_cast<juce::HostedAudioProcessorParameter*> (params[i]))
        {
            if (hp->getParameterID() == id) return i;
        }
        else if (juce::String (i) == id)
            return i;
    }
    return -1;
}

juce::var HostedInsert::describeParams (const std::vector<int>* only) const
{
    juce::Array<juce::var> out;
    auto& params = instance->getParameters();
    auto add = [&] (int i) {
        auto* p = params[i];
        auto* o = new juce::DynamicObject();
        juce::String id (i);
        if (auto* hp = dynamic_cast<juce::HostedAudioProcessorParameter*> (p)) id = hp->getParameterID();
        o->setProperty ("id", id);
        o->setProperty ("name", p->getName (64));
        o->setProperty ("value", p->getValue());
        o->setProperty ("text", p->getCurrentValueAsText());
        o->setProperty ("label", p->getLabel());
        o->setProperty ("steps", p->isDiscrete() || p->isBoolean() ? p->getNumSteps() : 0);
        out.add (juce::var (o));
    };
    if (only) for (int i : *only) add (i);
    else for (int i = 0; i < juce::jmin (params.size(), 2048); ++i) add (i); // Pro-Q 4 has more than 512
    return out;
}

// ======================================================================= PluginHost
namespace
{
/** Where each plugin's window was last left (per plugin type, on this computer). */
static juce::PropertiesFile& windowPositions()
{
    static juce::PropertiesFile props ([] {
        juce::PropertiesFile::Options o;
        o.applicationName = "plugin-windows";
        o.folderName = MERGE_DATA_FOLDER;
        o.filenameSuffix = ".settings";
        o.osxLibrarySubFolder = "Application Support";
        return o;
    }());
    return props;
}

/** The plugin's own GUI with a slim Merge bar on top (bypass switch + strip name). */
class EditorContent : public juce::Component, private juce::ComponentListener
{
public:
    static constexpr int barH = 28;
    EditorContent (juce::AudioProcessorEditor* e, const juce::String& stripName, bool bypassed, std::function<void (bool)> onBypass)
        : ed (e), strip (stripName), bypassCb (std::move (onBypass))
    {
        bypass.setClickingTogglesState (true);
        bypass.setToggleState (bypassed, juce::dontSendNotification);
        bypass.setColour (juce::TextButton::buttonColourId, juce::Colour (0xff292d32));
        bypass.setColour (juce::TextButton::buttonOnColourId, juce::Colour (0xffe3a33a));
        bypass.setColour (juce::TextButton::textColourOffId, juce::Colour (0xffe1e6ea));
        bypass.setColour (juce::TextButton::textColourOnId, juce::Colour (0xff111316));
        bypass.onClick = [this] { updateText(); if (bypassCb) bypassCb (bypass.getToggleState()); };
        updateText();
        addAndMakeVisible (bypass);
        addAndMakeVisible (ed.get());
        ed->addComponentListener (this);
        setSize (ed->getWidth(), ed->getHeight() + barH);
    }
    ~EditorContent() override { if (ed) ed->removeComponentListener (this); }
    void setBypassed (bool b) { bypass.setToggleState (b, juce::dontSendNotification); updateText(); repaint(); }
    juce::AudioProcessorEditor* editor() const { return ed.get(); }
    void paint (juce::Graphics& g) override
    {
        g.fillAll (juce::Colour (0xff101214));
        g.setColour (juce::Colour (0xff16191c));
        g.fillRect (0, 0, getWidth(), barH);
        g.setColour (juce::Colour (0xff383e46));
        g.drawHorizontalLine (barH - 1, 0.0f, (float) getWidth());
        g.setColour (juce::Colour (0xff929ba5));
        g.setFont (juce::FontOptions (12.0f));
        g.drawText (strip, 110, 0, getWidth() - 118, barH, juce::Justification::centredRight);
    }
    void resized() override
    {
        bypass.setBounds (6, 4, 96, barH - 8);
        if (ed && ! inLayout)
        {
            const juce::ScopedValueSetter<bool> svs (inLayout, true);
            ed->setBounds (0, barH, getWidth(), juce::jmax (0, getHeight() - barH));
        }
    }

private:
    void updateText() { bypass.setButtonText (bypass.getToggleState() ? "BYPASSED" : juce::String::fromUTF8 ("\xe2\x97\x8f ON")); }
    void componentMovedOrResized (juce::Component&, bool, bool wasResized) override
    {
        // the plugin changed its own size: follow it
        if (wasResized && ed && ! inLayout)
        {
            const juce::ScopedValueSetter<bool> svs (inLayout, true);
            setSize (ed->getWidth(), ed->getHeight() + barH);
        }
    }
    std::unique_ptr<juce::AudioProcessorEditor> ed;
    juce::TextButton bypass;
    juce::String strip;
    std::function<void (bool)> bypassCb;
    bool inLayout = false;
};

class EditorWindow : public juce::DocumentWindow
{
public:
    EditorWindow (const juce::String& title, juce::AudioProcessorEditor* ed, const juce::String& pluginId, const juce::String& stripName,
                  bool bypassed, std::function<void (bool)> onBypass, std::function<void()> onClose)
        : DocumentWindow (title, juce::Colour (0xff181b1f), DocumentWindow::closeButton | DocumentWindow::minimiseButton),
          key ("window " + pluginId), closeCb (std::move (onClose))
    {
        setUsingNativeTitleBar (true);
        content = new EditorContent (ed, stripName, bypassed, std::move (onBypass));
        setContentOwned (content, true);
        setResizable (ed->isResizable(), false);
        setAlwaysOnTop (true); // live use: plugin windows stay above the console
        // reopen where this plugin was left last time (if that spot is still on a connected screen)
        const auto saved = windowPositions().getValue (key);
        bool placed = false;
        if (saved.isNotEmpty())
        {
            const auto w = getWidth(), h = getHeight();
            placed = restoreWindowStateFromString (saved);
            if (placed && ! ed->isResizable()) setSize (w, h); // the plugin decides its size
            placed = placed && juce::Desktop::getInstance().getDisplays().getDisplayForRect (getBounds()) != nullptr;
        }
        if (! placed) centreWithSize (getWidth(), getHeight());
        setVisible (true);
    }
    ~EditorWindow() override
    {
        windowPositions().setValue (key, getWindowStateAsString());
        windowPositions().saveIfNeeded();
    }
    void closeButtonPressed() override { closeCb(); }
    void setBypassed (bool b) { if (content) content->setBypassed (b); }

private:
    juce::String key;
    std::function<void()> closeCb;
    EditorContent* content = nullptr; // owned by the window
};

juce::var obj (std::initializer_list<std::pair<const char*, juce::var>> kv)
{
    auto* o = new juce::DynamicObject();
    for (auto& [k, v] : kv) o->setProperty (k, v);
    return juce::var (o);
}
} // namespace

PluginHost::PluginHost()
{
    formats.addDefaultFormats();
    dataDir = juce::File::getSpecialLocation (juce::File::userApplicationDataDirectory).getChildFile (MERGE_DATA_FOLDER);
    dataDir.createDirectory();
    listFile = dataDir.getChildFile ("plugins.xml");
    if (auto xml = juce::parseXML (listFile)) known.recreateFromXml (*xml);
    startTimerHz (20);
}

PluginHost::~PluginHost()
{
    alive.reset();
    stopTimer();
    if (scanChild) scanChild->kill(); // don't leave a scan helper running after quitting
    send = nullptr; // the engine's socket may already be gone at shutdown
    undock();
    for (auto& [id, s] : slots) s.editor.reset();
    slots.clear();
}

void PluginHost::setAudioConfig (double sr, int block, bool force)
{
    const bool changed = force || sr != sampleRate || block != maxBlock;
    sampleRate = sr;
    maxBlock = block;
    if (changed)
        for (auto& [id, s] : slots)
            if (s.insert) s.insert->prepare (sr, block);
}

juce::String PluginHost::pluginIdFor (const juce::PluginDescription& d)
{
    return d.pluginFormatName.toLowerCase() + ":" + d.createIdentifierString();
}

std::optional<juce::PluginDescription> PluginHost::findDescription (const juce::String& pluginId) const
{
    const auto types = known.getTypes(); // a copy: return by value
    for (const auto& d : types)
        if (pluginIdFor (d) == pluginId) return d;
    // "aucode:type,subtype,manufacturer" (shows imported from Logic): the AU with those codes
    if (pluginId.startsWith ("aucode:"))
    {
        const auto codes = pluginId.fromFirstOccurrenceOf (":", false, false);
        for (const auto& d : types)
            if (d.pluginFormatName == "AudioUnit" && d.fileOrIdentifier.endsWith ("/" + codes)) return d;
    }
    return std::nullopt;
}

void PluginHost::startScanIn (const juce::FileSearchPath& folders, bool rescanAll)
{
    scanFolders = folders;
    startScan (rescanAll);
}

void PluginHost::startScan (bool rescanAll)
{
    if (scanActive) return;
    if (rescanAll) known.clearBlacklistedFiles();
    scanQueue.clear();
    scanIndex = 0;
    scanProblems.clear();
    // list the plugin files of every format (fast: nothing is loaded here)
    const SlowStep slow ("scan: list plugin files");
    for (auto* f : formats.getFormats())
    {
        if (! f->canScanForPlugins()) continue;
        // scanning chosen folders: skip formats that aren't folder-based (Audio Units are
        // system-registered components, so a folder means nothing to them)
        if (scanFolders && f->getDefaultLocationsToSearch().getNumPaths() == 0) continue;
        const auto paths = scanFolders ? *scanFolders : f->getDefaultLocationsToSearch();
        for (auto& id : f->searchPathsForPlugins (paths, true, true))
        {
            if (known.getBlacklistedFiles().contains (id)) continue;
            if (! rescanAll && known.isListingUpToDate (id, *f)) continue;
            scanQueue.push_back ({ f->getName(), id });
        }
    }
    scanFolders.reset();
    scanActive = true;
    std::cout << "[scan] " << scanQueue.size() << " plugin file(s) to scan" << std::endl;
    startNextScanJob();
}

void PluginHost::scanFileAsync (const juce::String& path)
{
    for (auto* f : formats.getFormats())
        if (f->fileMightContainThisPluginType (path))
        {
            scanQueue.push_back ({ f->getName(), path });
            if (! scanActive) { scanActive = true; scanProblems.clear(); startNextScanJob(); }
            return;
        }
    send (obj ({ { "type", "error" }, { "message", "Not a plugin file Merge can load: " + path } }));
}

void PluginHost::skipCurrentScan()
{
    if (scanChild) scanSkipRequested = true;
}

void PluginHost::startNextScanJob()
{
    if (scanIndex >= scanQueue.size())
    {
        scanActive = false;
        scanQueue.clear();
        scanIndex = 0;
        const SlowStep slow ("scan: finish (save + send list)");
        saveList();
        std::cout << "[scan] finished: " << known.getNumTypes() << " plugin(s) known"
                  << (scanProblems.isEmpty() ? juce::String() : ", skipped: " + scanProblems.joinIntoString (", ")) << std::endl;
        // a small 'finished' message first, so the console knows even if the full list can't arrive
        send (obj ({ { "type", "plugins.scanDone" }, { "count", known.getNumTypes() }, { "skipped", scanProblems.size() } }));
        sendPluginList();
        // the show's plugins that weren't known before the scan load now
        if (onInstancesChanged) onInstancesChanged();
        return;
    }
    const auto& job = scanQueue[scanIndex];
    const SlowStep slow ("scan: start helper");
    scanOut = juce::File::createTempFile (".xml");
    juce::StringArray args { juce::File::getSpecialLocation (juce::File::currentExecutableFile).getFullPathName(),
                             "--scan-one", job.format, job.id, scanOut.getFullPathName() };
    scanChild = std::make_unique<juce::ChildProcess>();
    scanStartedMs = scanLastReportMs = juce::Time::getMillisecondCounter();
    scanSkipRequested = false;
    std::cout << "[scan] " << job.format << ": " << job.id << std::endl;
    if (! scanChild->start (args, 0))
    {
        std::cout << "[scan] couldn't start the scanner helper" << std::endl;
        scanChild.reset();
        finishScanJob (false);
        return;
    }
    send (obj ({ { "type", "plugins.scan" }, { "progress", (double) scanIndex / (double) juce::jmax ((size_t) 1, scanQueue.size()) }, { "index", (int) scanIndex + 1 }, { "total", (int) scanQueue.size() },
                 { "file", job.id }, { "format", job.format }, { "seconds", 0 } }));
}

/** Called when the helper exits (or is stopped): collect what it found and move on. */
void PluginHost::finishScanJob (bool timedOut)
{
    const SlowStep slow ("scan: collect helper result");
    const auto job = scanQueue[scanIndex];
    const auto name = juce::File::createFileWithoutCheckingPath (job.id).getFileName().isNotEmpty()
                          ? juce::File::createFileWithoutCheckingPath (job.id).getFileName() : job.id;
    int found = 0;
    const int exitCode = scanChild && ! timedOut ? (int) scanChild->getExitCode() : -1;
    if (! timedOut)
        if (auto xml = juce::parseXML (scanOut))
            for (auto* e : xml->getChildIterator())
            {
                juce::PluginDescription d;
                if (d.loadFromXml (*e)) { known.addType (d); ++found; }
            }
    scanOut.deleteFile();
    scanChild.reset();
    if (timedOut || (found == 0 && exitCode != 0 && exitCode != 2))
    {
        const auto why = scanSkipRequested ? "skipped" : timedOut ? "didn't finish loading" : "crashed while loading";
        known.addToBlacklist (job.id);
        scanProblems.add (name + " (" + why + ")");
        std::cout << "[scan] " << name << ": " << why << ", skipped" << std::endl;
    }
    ++scanIndex;
    // show what's been found so far, every 10 plugin files
    if (scanIndex % 10 == 0 && scanIndex < scanQueue.size()) sendPluginList();
    startNextScanJob();
}

void PluginHost::scanStep()
{
    if (! scanActive || ! scanChild) return;
    const auto now = juce::Time::getMillisecondCounter();
    if (! scanChild->isRunning()) { finishScanJob (false); return; }
    if (scanSkipRequested || now - scanStartedMs > (juce::uint32) scanTimeoutMs())
    {
        { const SlowStep slow ("scan: stop helper"); scanChild->kill(); }
        finishScanJob (true);
        return;
    }
    if (now - scanLastReportMs >= 1000)
    {
        scanLastReportMs = now;
        const auto& job = scanQueue[scanIndex];
        send (obj ({ { "type", "plugins.scan" }, { "progress", (double) scanIndex / (double) juce::jmax ((size_t) 1, scanQueue.size()) }, { "index", (int) scanIndex + 1 }, { "total", (int) scanQueue.size() },
                     { "file", job.id }, { "format", job.format }, { "seconds", (int) ((now - scanStartedMs) / 1000) } }));
    }
}

int PluginHost::scanTimeoutMs()
{
    const auto env = juce::SystemStats::getEnvironmentVariable ("MERGE_SCAN_TIMEOUT_MS", {}).getIntValue(); // tests
    return env > 0 ? env : 120000;
}

int PluginHost::scanOneToFile (const juce::String& formatName, const juce::String& fileOrId, const juce::File& out)
{
    juce::AudioPluginFormatManager fm;
    fm.addDefaultFormats();
    juce::OwnedArray<juce::PluginDescription> found;
    for (auto* f : fm.getFormats())
        if (f->getName() == formatName)
            f->findAllTypesForFile (found, fileOrId);
    juce::XmlElement root ("PLUGINS");
    for (auto* d : found) root.addChildElement (d->createXml().release());
    out.replaceWithText (root.toString());
    return found.size();
}

bool PluginHost::scanFile (const juce::String& path)
{
    juce::OwnedArray<juce::PluginDescription> found;
    for (auto* f : formats.getFormats())
        if (f->fileMightContainThisPluginType (path))
            known.scanAndAddFile (path, true, found, *f);
    saveList();
    sendPluginList();
    return ! found.isEmpty();
}

void PluginHost::saveList()
{
    if (auto xml = known.createXml()) xml->writeTo (listFile);
}

juce::var PluginHost::describePlugins() const
{
    juce::Array<juce::var> list;
    for (auto& d : known.getTypes())
    {
        if (d.isInstrument) continue;
        list.add (obj ({ { "id", pluginIdFor (d) },
                         { "name", d.name },
                         { "vendor", d.manufacturerName },
                         { "format", d.pluginFormatName.toLowerCase() },
                         { "category", d.category.isNotEmpty() ? d.category : juce::String ("Effect") },
                         { "version", d.version },
                         { "file", d.fileOrIdentifier } }));
    }
    return list;
}

void PluginHost::sendPluginList()
{
    juce::Array<juce::var> blacklisted;
    for (auto& f : known.getBlacklistedFiles()) blacklisted.add (f);
    send (obj ({ { "type", "plugins" }, { "list", describePlugins() }, { "scanning", isScanning() }, { "blacklisted", blacklisted } }));
}

bool PluginHost::syncInserts (const std::vector<InsertSpec>& specs)
{
    bool changed = false;
    std::map<juce::String, const InsertSpec*> wanted;
    for (auto& s : specs) wanted[s.slotId] = &s;

    for (auto it = slots.begin(); it != slots.end();)
    {
        auto w = wanted.find (it->first);
        // a channel switched mono <-> stereo: reload the plugin at the new width (the console restores its state)
        if (w == wanted.end() || w->second->pluginId != it->second.pluginId || w->second->strip != it->second.strip
            || w->second->channels != it->second.channels)
        {
            // unloading (safe mode, switched off, removed): keep its latest settings in the show first
            if (it->second.insert && it->second.insert->stateDirty.exchange (false))
                send (obj ({ { "type", "insert.state" }, { "slotId", it->first }, { "state", getState (it->first) } }));
            if (it->first == dockedSlot) undock();
            it->second.editor.reset(); // editor must go before the instance (instance lives on in old plans briefly)
            if (w == wanted.end()) pendingStates.erase (it->first);
            it = slots.erase (it);
            changed = true;
        }
        else
            ++it;
    }

    for (auto& s : specs)
    {
        auto existing = slots.find (s.slotId);
        // a plugin that wasn't found before (not scanned yet: a first launch, or installed since)
        // and is known now: try it again instead of leaving the slot empty for good
        if (existing != slots.end() && ! existing->second.insert && ! existing->second.loading
            && ! s.pluginId.startsWith ("builtin.") && findDescription (s.pluginId))
        {
            std::cout << "[insert] found now, loading " << s.pluginId << " (" << s.slotId << ")" << std::endl;
            slots.erase (existing);
            existing = slots.end();
        }
        if (existing != slots.end())
        {
            existing->second.bypass = s.bypass;
            if (existing->second.insert) existing->second.insert->bypass = s.bypass;
            if (existing->second.sidechain != s.sidechain)
            {
                existing->second.sidechain = s.sidechain;
                if (auto& ins = existing->second.insert; ins && ins->hasSidechainInput())
                {
                    ins->setSidechain (s.sidechain);
                    std::cout << "[insert] sidechain " << (ins->sidechainEnabled() ? "on" : "off") << " for " << ins->plugin().getName() << " (" << s.slotId << ")" << std::endl;
                    changed = true; // the plan is rebuilt with the plugin's new latency
                }
            }
            if (auto* w = dynamic_cast<EditorWindow*> (existing->second.editor.get())) w->setBypassed (s.bypass);
            continue;
        }
        changed = true;
        Slot slot;
        slot.pluginId = s.pluginId;
        slot.strip = s.strip;
        slot.channels = s.channels;
        slot.bypass = s.bypass;
        slot.sidechain = s.sidechain;
        slot.generation = nextGeneration++;
        const auto desc = findDescription (s.pluginId);
        if (! desc)
        {
            std::cout << "[insert] not found " << s.pluginId << std::endl;
            // built-in browser plugins and plugins missing on this machine land here
            send (obj ({ { "type", "insert.error" }, { "slotId", s.slotId }, { "pluginId", s.pluginId },
                         { "missing", ! s.pluginId.startsWith ("builtin.") }, // the console's "not on this computer" list
                         { "message", s.pluginId.startsWith ("builtin.") ? "Built-in effect not available in the native engine yet" : "Plugin not installed / not scanned on this machine" } }));
            slots[s.slotId] = std::move (slot);
            continue;
        }
        // Queued, then loaded one at a time (pumpLoadQueue): licence checks (iLok/PACE, Waves,
        // Softube...) and activation dialogs run without piling up, and each plugin gets its saved
        // settings before it ever processes audio.
        slot.loading = true;
        std::cout << "[insert] queued " << desc->name << " (" << s.slotId << ")" << std::endl;
        send (obj ({ { "type", "insert.loading" }, { "slotId", s.slotId }, { "pluginId", s.pluginId } }));
        slots[s.slotId] = std::move (slot);
        loadQueue.push_back (s.slotId);
        ++loadTotal;
    }
    // Main LR first, then the buses, then the channels: the mix chain is in place before sources
    std::stable_sort (loadQueue.begin(), loadQueue.end(), [this] (const juce::String& a, const juce::String& b) {
        auto rank = [this] (const juce::String& id) {
            auto it = slots.find (id);
            const auto strip = it == slots.end() ? juce::String() : it->second.strip;
            return strip == "main" ? 0 : strip.startsWith ("bus") ? 1 : 2;
        };
        return rank (a) < rank (b);
    });
    pumpLoadQueue();
    return changed;
}

void PluginHost::pumpLoadQueue()
{
    if (loadingNow.isNotEmpty()) return;
    while (! loadQueue.empty())
    {
        const auto slotId = loadQueue.front();
        loadQueue.pop_front();
        auto it = slots.find (slotId);
        if (it == slots.end() || ! it->second.loading || it->second.insert) continue; // removed meanwhile
        const auto desc = findDescription (it->second.pluginId);
        if (! desc) { it->second.loading = false; continue; }
        loadingNow = slotId;
        const auto pluginId = it->second.pluginId, strip = it->second.strip;
        const int stripChannels = it->second.channels;
        const auto gen = it->second.generation;
        std::cout << "[insert] loading " << desc->name << " (" << slotId << ") " << (loadDone + 1) << "/" << loadTotal << peakMemoryText() << std::endl;
        send (obj ({ { "type", "plugins.progress" }, { "done", loadDone }, { "total", loadTotal }, { "name", desc->name }, { "strip", strip } }));
        // until it's ready, a crash on the message thread is blamed on this plugin
        loadTag.set ("load", slotId, desc->name);
        crash::enter (&loadTag);
        formats.createPluginInstanceAsync (*desc, sampleRate, maxBlock,
            [this, slotId, pluginId, stripChannels, gen] (std::unique_ptr<juce::AudioPluginInstance> inst, const juce::String& err) {
                auto it = slots.find (slotId);
                if (it == slots.end() || it->second.generation != gen)
                {
                    finishLoad(); // slot removed / replaced meanwhile: carry on with the next one
                    return;
                }
                auto& sl = it->second;
                sl.loading = false;
                if (! inst)
                {
                    std::cout << "[insert] failed " << pluginId << ": " << err << std::endl;
                    send (obj ({ { "type", "insert.error" }, { "slotId", slotId }, { "pluginId", pluginId },
                                 { "message", err.isNotEmpty() ? err : juce::String ("Plugin failed to load (check its licence / authorisation)") } }));
                    finishLoad();
                    return;
                }
                auto ins = std::make_shared<HostedInsert> (std::move (inst), stripChannels, sampleRate, maxBlock);
                ins->setCrashName (slotId);
                ins->bypass = sl.bypass;
                if (sl.sidechain && ins->hasSidechainInput()) ins->setSidechain (true);
                // its saved settings first, while nothing is rendering it yet
                bool stateApplied = false;
                if (auto ps = pendingStates.find (slotId); ps != pendingStates.end())
                {
                    juce::MemoryBlock mb;
                    if (decodeState (ps->second, mb))
                    {
                        ins->plugin().setStateInformation (mb.getData(), (int) mb.getSize());
                        stateApplied = true;
                    }
                    pendingStates.erase (ps);
                }
                sl.insert = ins;
                auto& p = ins->plugin();
                const auto desc = p.getPluginDescription(); // vendor / version / format: which plugin map applies
                const bool intelOnly = runsUnderRosetta (desc);
                if (intelOnly) std::cout << "[insert] " << p.getName() << " has no Apple Silicon code: macOS runs it in a helper process (Rosetta)" << std::endl;
                std::cout << "[insert] ready " << p.getName() << " (" << slotId << ")" << (stateApplied ? " with its settings" : "") << std::endl;
                send (obj ({ { "type", "insert.ready" }, { "slotId", slotId }, { "pluginId", pluginId }, { "name", p.getName() },
                             { "latency", ins->getLatency() }, { "hasEditor", p.hasEditor() }, { "channels", ins->getPluginChannels() },
                             { "stateApplied", stateApplied }, { "params", ins->describeParams() },
                             { "vendor", desc.manufacturerName }, { "version", desc.version }, { "format", desc.pluginFormatName },
                             { "intelOnly", intelOnly }, { "sidechain", ins->hasSidechainInput() } }));
                if (onInstancesChanged) onInstancesChanged(); // now it joins the audio path
                finishLoad();
            });
        return;
    }
}

void PluginHost::finishLoad()
{
    if (crash::current() == &loadTag) crash::enter (nullptr);
    loadingNow = {};
    ++loadDone;
    if (loadQueue.empty())
    {
        send (obj ({ { "type", "plugins.progress" }, { "done", loadDone }, { "total", loadTotal }, { "finished", true } }));
        loadDone = loadTotal = 0;
    }
    // next one from the message loop, so UI messages and the plan get handled in between
    std::weak_ptr<bool> ok = alive;
    juce::MessageManager::callAsync ([this, ok] { if (! ok.expired()) pumpLoadQueue(); });
}

bool PluginHost::decodeState (const juce::String& base64, juce::MemoryBlock& mb)
{
    if (base64.startsWith ("b64:"))
    {
        // standard base64 (e.g. an Audio Unit's ClassInfo plist imported from a Logic project)
        juce::MemoryOutputStream out (mb, false);
        return juce::Base64::convertFromBase64 (out, base64.substring (4));
    }
    return mb.fromBase64Encoding (base64);
}

int PluginHost::numLoading() const
{
    int n = 0;
    for (auto& [id, s] : slots) n += s.loading ? 1 : 0;
    return n;
}

std::vector<PluginHost::Latency> PluginHost::latencies (int minSamples) const
{
    std::vector<Latency> out;
    for (auto& [id, s] : slots)
        if (s.insert && ! s.bypass && s.insert->getLatency() >= minSamples)
            out.push_back ({ s.insert->plugin().getName(), s.strip, s.insert->getLatency() });
    std::sort (out.begin(), out.end(), [] (const Latency& a, const Latency& b) { return a.samples > b.samples; });
    return out;
}

std::vector<PluginHost::Cost> PluginHost::takeCosts (double seconds)
{
    std::vector<Cost> all;
    for (auto& [id, s] : slots)
        if (s.insert)
        {
            const double t = juce::Time::highResolutionTicksToSeconds (s.insert->cpuTicks.exchange (0));
            if (t > 0) all.push_back ({ s.insert->plugin().getName(), s.strip, t / juce::jmax (0.001, seconds) });
        }
    std::sort (all.begin(), all.end(), [] (const Cost& a, const Cost& b) { return a.share > b.share; });
    return all;
}

std::shared_ptr<HostedInsert> PluginHost::find (const juce::String& slotId) const
{
    auto it = slots.find (slotId);
    return it == slots.end() ? nullptr : it->second.insert;
}

bool PluginHost::setParam (const juce::String& slotId, const juce::String& paramId, float v)
{
    auto ins = find (slotId);
    if (! ins) return false;
    const int idx = ins->findParam (paramId);
    if (idx < 0) return false;
    auto* p = ins->plugin().getParameters()[idx];
    p->setValue (juce::jlimit (0.0f, 1.0f, v)); // setValue doesn't notify listeners (no feedback loop)
    ins->stateDirty = true;
    // echo the plugin's own display text for the new value (e.g. "+6.0 dB")
    const std::vector<int> one { idx };
    send (obj ({ { "type", "insert.params" }, { "slotId", slotId }, { "params", ins->describeParams (&one) } }));
    return true;
}

bool PluginHost::setState (const juce::String& slotId, const juce::String& base64)
{
    auto ins = find (slotId);
    if (! ins)
    {
        // not loaded yet: kept and applied when it loads, before it processes any audio
        auto it = slots.find (slotId);
        if (it == slots.end() || ! it->second.loading) return false;
        pendingStates[slotId] = base64;
        return true;
    }
    juce::MemoryBlock mb;
    if (! decodeState (base64, mb)) return false;
    {
        // never change a plugin's state while the audio thread is inside it: some plugins
        // (Softube, seen crashing in render) rebuild their internals in setStateInformation.
        // The audio thread only try-locks this, so the strip passes audio through meanwhile.
        const juce::ScopedLock sl (ins->plugin().getCallbackLock());
        const crash::Scope blame (&ins->mainTag);
        ins->plugin().setStateInformation (mb.getData(), (int) mb.getSize());
    }
    // report all values back so the UI's generic editor matches the restored state
    send (obj ({ { "type", "insert.params" }, { "slotId", slotId }, { "params", ins->describeParams() } }));
    return true;
}

juce::String PluginHost::getState (const juce::String& slotId) const
{
    auto ins = find (slotId);
    if (! ins) return {};
    juce::MemoryBlock mb;
    ins->plugin().getStateInformation (mb);
    return mb.toBase64Encoding();
}

void PluginHost::openEditor (const juce::String& slotId)
{
    auto it = slots.find (slotId);
    if (it == slots.end() || ! it->second.insert)
    {
        // nothing to open: say why rather than doing nothing
        const bool loading = it != slots.end() && it->second.loading;
        send (obj ({ { "type", "error" }, { "message", loading ? "That plugin is still loading: its window opens once it's ready"
                                                                : "That plugin isn't loaded: it isn't in this app's plugin list yet (Setup › Plugins › Scan), or it isn't installed on this computer" } }));
        return;
    }
    auto& slot = it->second;
    if (slotId == dockedSlot) undock(); // pop out: the docked GUI moves to its own window
    if (slot.editor) { slot.editor->toFront (true); return; }
    if (juce::Desktop::getInstance().getDisplays().getPrimaryDisplay() == nullptr)
    {
        // e.g. a headless machine or a lost display connection: never crash the audio engine over a window
        send (obj ({ { "type", "error" }, { "message", "No display available to show the plugin window on the engine computer" } }));
        return;
    }
    auto& p = slot.insert->plugin();
    const crash::Scope blame (&slot.insert->mainTag);
    auto* ed = p.hasEditor() ? p.createEditorIfNeeded() : nullptr;
    if (! ed) ed = new juce::GenericAudioProcessorEditor (p);
    slot.editor = std::make_unique<EditorWindow> (p.getName() + " — " + slot.strip, ed, slot.pluginId, slot.strip, slot.bypass,
        [this, slotId] (bool b) {
            // bypass from the plugin window: apply now, and tell the console (it owns the show)
            auto i = slots.find (slotId);
            if (i == slots.end()) return;
            i->second.bypass = b;
            if (i->second.insert) i->second.insert->bypass = b;
            send (obj ({ { "type", "insert.bypass" }, { "slotId", slotId }, { "bypass", b } }));
        },
        [this, slotId] { closeEditor (slotId); });
    send (obj ({ { "type", "insert.editor" }, { "slotId", slotId }, { "open", true } }));
}

bool PluginHost::dock (const juce::String& slotId)
{
    auto* holder = getDockHolder ? getDockHolder() : nullptr;
    auto it = slots.find (slotId);
    if (holder == nullptr || it == slots.end() || ! it->second.insert)
    {
        std::cout << "[dock] refused " << slotId << ": " << (holder == nullptr ? "no dock layer" : it == slots.end() ? "unknown slot" : "plugin not loaded") << std::endl;
        return false;
    }
    if (dockedSlot == slotId && dockedEditor) return true;
    undock();
    it->second.editor.reset(); // close its floating window, if open (frees the active editor)
    auto& p = it->second.insert->plugin();
    const crash::Scope blame (&it->second.insert->mainTag);
    auto* ed = p.hasEditor() ? p.createEditorIfNeeded() : nullptr;
    if (! ed) ed = new juce::GenericAudioProcessorEditor (p);
    dockedEditor.reset (ed);
    dockedSlot = slotId;
    holder->addAndMakeVisible (ed);
    ed->setTopLeftPosition (0, 0);
    lastDockSize = ed->getLocalBounds();
    std::cout << "[dock] " << p.getName() << " " << ed->getWidth() << "x" << ed->getHeight() << std::endl;
    send (obj ({ { "type", "insert.docked" }, { "slotId", slotId }, { "name", p.getName() }, { "width", ed->getWidth() }, { "height", ed->getHeight() } }));
    return true;
}

void PluginHost::undock()
{
    if (! dockedEditor && dockedSlot.isEmpty()) return;
    dockedEditor.reset();
    const auto was = dockedSlot;
    dockedSlot.clear();
    if (send) send (obj ({ { "type", "insert.docked" }, { "slotId", juce::var() }, { "was", was } }));
}

void PluginHost::closeEditor (const juce::String& slotId)
{
    auto it = slots.find (slotId);
    if (it == slots.end() || ! it->second.editor) return;
    // defer: we may be inside the window's own close callback
    // (the window leaves the slot now, so a quick re-open makes a fresh one)
    auto* window = it->second.editor.release();
    juce::MessageManager::callAsync ([window] { delete window; });
    // closing the window: save what was changed in it straight away
    if (it->second.insert)
    {
        it->second.insert->stateDirty = false;
        it->second.lastStateSent = ticks;
        send (obj ({ { "type", "insert.state" }, { "slotId", slotId }, { "state", getState (slotId) } }));
    }
    send (obj ({ { "type", "insert.editor" }, { "slotId", slotId }, { "open", false } }));
}

void PluginHost::timerCallback()
{
    // plugins can resize their own GUI: tell the console so the dock fits it
    if (dockedEditor && dockedEditor->getLocalBounds() != lastDockSize)
    {
        lastDockSize = dockedEditor->getLocalBounds();
        send (obj ({ { "type", "insert.docked" }, { "slotId", dockedSlot }, { "name", dockedEditor->getAudioProcessor()->getName() },
                     { "width", lastDockSize.getWidth() }, { "height", lastDockSize.getHeight() } }));
    }
    if (scanActive) { const SlowStep slow ("scan: step"); scanStep(); }
    ++ticks;
    for (auto& [id, slot] : slots)
    {
        auto& ins = slot.insert;
        if (! ins) continue;
        // parameter echoes at most 5 a second per plugin (plugins that move their own parameters,
        // e.g. meters or analysers, would otherwise flood the console with 166 plugins loaded)
        if (ticks - slot.lastParamsSent >= 4 && ins->paramsDirty.exchange (false))
        {
            slot.lastParamsSent = ticks;
            std::vector<int> changed;
            for (int i = 0; i < ins->numParams; ++i)
                if (ins->paramDirty[(size_t) i].exchange (false)) changed.push_back (i);
            if (! changed.empty())
                send (obj ({ { "type", "insert.params" }, { "slotId", id }, { "params", ins->describeParams (&changed) } }));
        }
        // persist plugin state (for show files) at most every 5 s per plugin while it changes
        if (ticks - slot.lastStateSent >= 100 && ins->stateDirty.exchange (false))
        {
            slot.lastStateSent = ticks;
            send (obj ({ { "type", "insert.state" }, { "slotId", id }, { "state", getState (id) } }));
        }
    }
}

} // namespace merge

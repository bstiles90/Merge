#pragma once
#include <juce_audio_devices/juce_audio_devices.h>
#include "Edition.h"
#include "Mixer.h"
#include <map>
#include <deque>
#include "PluginHost.h"
#include "MidiPorts.h"
#include "WebSocketServer.h"
#include "BoothRemote.h"
#include "Osc.h"
#include "Soak.h"

namespace merge
{

/** Drives the mixer with silence when no audio device is available (CI, setup without an interface). */
class VirtualDevice : public juce::Thread
{
public:
    VirtualDevice (Mixer& m) : Thread ("virtual-device"), mixer (m) {}
    ~VirtualDevice() override { stopThread (1000); }
    void run() override;
    double sampleRate = 48000;
    int block = 256;

private:
    Mixer& mixer;
};

class Engine : private juce::AudioIODeviceCallback,
               private juce::Timer,
               private juce::ChangeListener
{
public:
    struct Options
    {
        int port = MERGE_DEFAULT_PORT;
        bool virtualDevice = false;
    };

    Engine();
    ~Engine() override;

    bool start (const Options&);
    juce::String statusText() const;
    WebSocketServer& server() { return ws; }
    BoothRemote& boothRemote() { return remote; }
    PluginHost& host() { return plugins; }
    Mixer& mixer() { return mix; }

    /** Messages bigger than this are sent in pieces: the Mac's web view (WebKit) drops the
        connection on any single WebSocket message over about 1 MB (e.g. a big plugin list). */
    static constexpr int kMaxPieceChars = 8000;
    /** Pieces are sent at a steady pace (per 30 Hz tick), never as one big burst. */
    static constexpr int kPiecesPerTick = 8;
    /** Splits a long message into 'chunk' messages the console reassembles (public for tests). */
    static juce::StringArray splitIntoChunks (const juce::String& text, int id);

    /** Entry point for UI messages (also used by the self-test without a socket). */
    void handleMessage (int clientId, const juce::String& text);
    std::function<void (const juce::var&)> extraSink; // tests can observe outgoing messages
    /** Set by the app window: where (window coordinates) the console's plugin dock is, and whether it's shown. */
    std::function<void (juce::Rectangle<int>, bool)> onDockBounds;
    /** Files dropped on the app window (macOS: from Finder), at a point in the console's coordinates.
        Folders are opened one level deep; the console decides where the audio goes. */
    void filesDropped (const juce::StringArray& paths, double x, double y);

    /** The heaviest chain of strips that must run in order (channel -> buses -> Main LR) for a
        plan and measured plugin costs: {share, strips: [[id, share], ...]} (public for the self-test). */
    static juce::var criticalPath (const juce::var& plan, const std::vector<PluginHost::Cost>& costs);
    /** Start the hang watchdog (start() does this; public for the self-test). */
    void startWatchdog();

private:
    void audioDeviceIOCallbackWithContext (const float* const* in, int numIn, float* const* out, int numOut, int n,
                                           const juce::AudioIODeviceCallbackContext&) override;
    void audioDeviceAboutToStart (juce::AudioIODevice*) override;
    void audioDeviceStopped() override;
    void audioDeviceError (const juce::String& message) override;
    void timerCallback() override;
    void changeListenerCallback (juce::ChangeBroadcaster*) override;

    void applyPlan (juce::var planJson); // by value: callers pass lastPlan itself, and var self-assignment frees it
    void send (const juce::var& msg, int clientId = 0);
    void sendQueuedPieces();
    juce::var deviceInfo();
    void setDevice (const juce::var& msg);
    bool restoreSavedDevice();
    double restoreUntilMs = 0, nextRestoreMs = 0; // startup: keep trying the saved devices (they can appear late)
    unsigned toneFrameCount = 0; // Intelligence: tone bands go out every 4th meter frame
    void startVirtual();
    void handleShowMessage (int clientId, const juce::String& type, const juce::var& msg);
    juce::File showFolder() const;
    /** timed show backups (every 5 minutes while the show changes, kept 7 days) */
    juce::int64 lastBackupMs = 0;
    juce::int64 lastBackupHash = 0;
public:
    /** Write `text` to `f` through a temporary file, so a crash mid-write never leaves half a show. */
    static bool writeAtomically (const juce::File& f, const juce::String& text);
    /** Look for missing audio files by name under `dirs` (down to `depth` folders).
        Returns { moved: { oldPath: newPath }, missing: [oldPath...] }. */
    /** A support bundle: logs, crash notes, system and audio setup, plugin list and the open show
        (no audio) zipped into `zip`. `extra` holds named text files to add (e.g. system.txt). */
    /** Version, computer, audio device and engine settings, as text for a support bundle. */
    juce::String systemReport();
    static bool writeDiagnostics (const juce::File& zip, const juce::File& appData, const juce::StringPairArray& extra);
    static juce::var findMedia (const juce::StringArray& files, const juce::Array<juce::File>& dirs, int depth);
    /** Keep a backup of `text` in `dir` (named after the show and the time) and delete backups older
        than `keepDays`. Returns the backup file. */
    static juce::File writeBackup (const juce::File& dir, const juce::String& showName, const juce::String& text, int keepDays = 7);
private:
    void handleTransport (int clientId, const juce::var& msg);
    void finishRecording (int clientId);

    juce::AudioDeviceManager devices;
    // master clock (macOS): different input and output devices opened as one private aggregate,
    // clocked by the chosen one. The real devices, the choice ("input" / "output" / ""), the
    // aggregate's name while it's open, and how many of its outputs (the input device's) to skip.
    juce::String clockIn, clockOut, clockMaster, clockAggregate;
    std::atomic<int> clockOutOffset { 0 };
    Multitrack multitrack; // before mix: plans hold its open files, so mix must go first
    Mixer mix;
    PluginHost plugins;
    WebSocketServer ws;
    BoothRemote remote; // the booth remote: a network page that watches (and with a PIN, rides) the console
    void applyRemoteSettings();
    NetworkMidi netMidi; // RTP-MIDI / Bonjour surfaces
    MidiPorts midi;      // control surfaces
    std::unique_ptr<VirtualDevice> virtualDevice;
    juce::var lastPlan;
    int chunkSeq = 0;
    std::deque<std::pair<int, juce::String>> outgoingPieces; // (client, piece) waiting to be sent
    std::map<juce::String, juce::StringArray> incomingChunks; // "client:id" -> pieces so far
    juce::File settingsFile;
    int meterTick = 0;
    std::unique_ptr<juce::FileChooser> chooser;
    juce::String recordingShow;
    juce::File runMarker;
    bool crashedLastRun = false;
    juce::var crashedPlugin; // {kind, slotId, name} of the plugin blamed for the last crash
    // audio performance, measured in the audio callback and reported once a second (engine menu, log)
    std::atomic<double> perfLoadSum { 0 }, perfLoadPeak { 0 };
    std::atomic<int> perfBlocks { 0 }, perfOverruns { 0 };
    double perfSampleRate = 48000;
    int perfTick = 0, perfLastXruns = -1;
    bool noBlocksLogged = false;
    int topLogTick = 0, pdcOverLogged = 0;
    void reportPerformance();
    // hang watchdog: a thread that logs when the audio callback or the message thread stops coming back,
    // naming the plugin each is inside and the last console message (the log is the only witness)
    std::atomic<double> audioBusySinceMs { 0 }, mainBeatMs { 0 };
    juce::SpinLock lastMessageLock;
    juce::String lastMessage;
    std::unique_ptr<juce::Thread> watchdog;
    friend class HangWatchdog;
    juce::ThreadPool jobs { 2 };                       // waveform overviews
    OscControl osc;                                    // OSC control (Companion, TouchOSC), off by default
    // soak-test reporting: per-block load histogram (audio thread: one atomic add) and the recorder
    LoadHistogram loadHist;
    SoakRecorder soak;
    juce::File soakParent() const;
    void soakSecond (double avg, double peak, int blocks, int late, int xruns, int disk, bool noAudio, int stuckMs, double pathShare, bool playing);
    void handleSoakMessage (int clientId, const juce::String& type, const juce::var& msg);
    /** Playback clips of the current plan (their files stay open while the plan uses them), so
        starting playback can wait for each file's first audio to be read from disk (pre-roll). */
    struct PrerollClip
    {
        std::shared_ptr<PlaybackFile> src;
        double start = 0, offset = 0, duration = 0;
    };
    std::vector<PrerollClip> prerollClips;
    void prerollFrom (juce::int64 sample);
    bool soakWasNoAudio = false, soakWasStuck = false, soakWasRecOverrun = false, soakPdcOver = false, quitting = false;
    /** Apply the saved OSC setting; returns the status for the console. */
    juce::var applyOsc();
    std::shared_ptr<bool> alive = std::make_shared<bool> (true);
};

} // namespace merge

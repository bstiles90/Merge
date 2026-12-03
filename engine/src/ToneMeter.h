#pragma once
// Merge Intelligence: each channel's tone after its plugins, measured the way the Lab measures a
// reference stem (mi/analysis.py band_frames): the mono sum of its sides, 4096-point STFT frames
// (periodic Hann, hop 2048), power summed in 9 octave bands (edges 44.2 Hz x 2^k, centres 63 Hz to
// 16 kHz, each band [lo, hi)). The audio thread only copies samples into a ring per channel; the
// FFTs run on the message thread (analyse(), called with the meters), so the strips pay almost
// nothing. take() gives the mean band power per frame since the last take.

#include "Plan.h"
#include <juce_dsp/juce_dsp.h>
#include <array>
#include <atomic>
#include <cmath>
#include <vector>

namespace merge
{
class ToneMeter
{
public:
    static constexpr int kBands = 9, kOrder = 12, kN = 1 << kOrder, kHop = kN / 2, kRing = 1 << 15;

    void prepare (double sampleRate)
    {
        sr = sampleRate;
        for (auto& r : rings) { r.data.assign ((size_t) kRing, 0.0f); r.written.store (0); r.read = 0; r.fill = 0; r.frame.assign ((size_t) kN, 0.0f); }
        window.resize ((size_t) kN);
        for (int i = 0; i < kN; ++i) window[(size_t) i] = 0.5f - 0.5f * std::cos (2.0f * juce::MathConstants<float>::pi * (float) i / (float) kN);
        fftBuf.assign ((size_t) kN * 2, 0.0f);
        for (int b = 0; b < kBands; ++b)
        {
            const double lo = 44.2 * std::pow (2.0, b), hi = lo * 2;
            binLo[(size_t) b] = (int) std::ceil (lo * kN / sr);
            binHi[(size_t) b] = juce::jmin (kN / 2 + 1, (int) std::ceil (hi * kN / sr)); // bins with f < hi
        }
        for (auto& a : acc) { a.sum.fill (0); a.frames = 0; }
    }

    /** Audio thread: a channel's signal after its plugins (r null for a mono channel). */
    void push (int c, const float* l, const float* r, int n) noexcept
    {
        auto& rg = rings[(size_t) c];
        if (rg.data.empty()) return;
        uint64_t w = rg.written.load (std::memory_order_relaxed);
        for (int i = 0; i < n; ++i, ++w)
            rg.data[(size_t) (w & (kRing - 1))] = r ? 0.5f * (l[i] + r[i]) : l[i];
        rg.written.store (w, std::memory_order_release);
    }

    /** Message thread: turn the samples gathered since the last call into band powers. */
    void analyse()
    {
        for (int c = 0; c < kNumChannels; ++c)
        {
            auto& rg = rings[(size_t) c];
            if (rg.data.empty()) continue;
            const uint64_t w = rg.written.load (std::memory_order_acquire);
            if (w - rg.read > (uint64_t) (kRing - 4096)) { rg.read = w; rg.fill = 0; continue; } // fell behind: start over
            while (rg.read < w)
            {
                rg.frame[(size_t) rg.fill++] = rg.data[(size_t) (rg.read++ & (kRing - 1))];
                if (rg.fill == kN)
                {
                    frameBands (c, rg.frame.data());
                    std::copy (rg.frame.begin() + kHop, rg.frame.end(), rg.frame.begin());
                    rg.fill = kN - kHop;
                }
            }
        }
    }

    /** Message thread: mean band power per frame since the last take; false when none. */
    bool take (int c, float* out)
    {
        auto& a = acc[(size_t) c];
        if (a.frames == 0) return false;
        for (int b = 0; b < kBands; ++b) out[b] = (float) (a.sum[(size_t) b] / a.frames);
        a.sum.fill (0);
        a.frames = 0;
        return true;
    }

    /** Message thread: forget what has been gathered (Intelligence switched off). */
    void reset()
    {
        for (auto& rg : rings) { rg.read = rg.written.load(); rg.fill = 0; }
        for (auto& a : acc) { a.sum.fill (0); a.frames = 0; }
    }

private:
    void frameBands (int c, const float* x)
    {
        for (int i = 0; i < kN; ++i) fftBuf[(size_t) i] = x[i] * window[(size_t) i];
        std::fill (fftBuf.begin() + kN, fftBuf.end(), 0.0f);
        fft.performFrequencyOnlyForwardTransform (fftBuf.data(), true); // magnitudes, bins 0..N/2
        auto& a = acc[(size_t) c];
        // a silent frame still counts (the Lab's mean includes it); the console only uses active time
        for (int b = 0; b < kBands; ++b)
        {
            double s = 0;
            for (int k = binLo[(size_t) b]; k < binHi[(size_t) b]; ++k) s += (double) fftBuf[(size_t) k] * fftBuf[(size_t) k];
            a.sum[(size_t) b] += s / ((double) kN * kN);
        }
        ++a.frames;
    }

    struct Ring { std::vector<float> data; std::atomic<uint64_t> written { 0 }; uint64_t read = 0; int fill = 0; std::vector<float> frame; };
    struct Acc { std::array<double, kBands> sum {}; int frames = 0; };
    std::array<Ring, kNumChannels> rings;
    std::array<Acc, kNumChannels> acc;
    std::array<int, kBands> binLo {}, binHi {};
    std::vector<float> window, fftBuf;
    juce::dsp::FFT fft { kOrder };
    double sr = 48000;
};
} // namespace merge

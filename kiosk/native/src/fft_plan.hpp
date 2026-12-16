// FFTW planning policy for every MEASURE-quality plan in the helper.
//
// FFTW_MEASURE times candidate algorithms at plan time. On x86 that takes a moment; on the Pi 4
// (no cycle counter FFTW can use) it took ~50 s per helper start, past the backend's 10 s ready
// watchdog. Measured on the Pi, MEASURE plans still run the 6144-point FFT ~1.7x faster than
// ESTIMATE plans, so they are worth keeping, just not at startup.
//
// Default (no wisdom file): plan with FFTW_MEASURE inline, as always.
// With a wisdom file (--fftw-wisdom PATH): import it, then
//   - a size the wisdom covers gets its MEASURE plan at once;
//   - a size it doesn't starts on an ESTIMATE plan. fft_spawn_learner() then runs a separate,
//     lowest-priority copy of the helper (--fftw-learn) that measures those sizes and saves the
//     file, so the next start (or respawn) gets the fast plans instantly. A separate process shares
//     no FFTW state with the DSP, so the helper never waits on it, even to exit.
#pragma once
#include <fftw3.h>

#include <functional>
#include <string>

namespace kc {
using FftLog = std::function<void(const std::string&)>;

// Turn on wisdom mode. Call once, before any plan. Returns true if PATH held wisdom FFTW accepted
// (false for a missing, empty or foreign file: those sizes are planned cold and saved again).
bool fft_use_wisdom(const std::string& path);

// fftwf_plan_dft_1d with the policy above. in == out plans in place.
fftwf_plan fft_plan_1d(int n, fftwf_complex* in, fftwf_complex* out, int sign);

// Sizes planned cold since fft_use_wisdom, as a --fftw-learn spec: comma-separated N, then f
// (forward) or b (backward), then i if in place. E.g. "6144f,128b". Empty when there are none.
std::string fft_cold_spec();

// Parse a --fftw-learn spec. False (and err set) if malformed.
bool fft_check_spec(const std::string& spec, std::string& err);

// Measure every size in SPEC and save it into the wisdom file at PATH, merged with what is
// already there (temp file + rename, so a reader never sees half a file). Blocking.
// Returns false if the spec is malformed or the file couldn't be written.
bool fft_learn(const std::string& path, const std::string& spec, const FftLog& log);

// In wisdom mode with cold sizes: start `exe --fftw-wisdom PATH --fftw-learn SPEC` at nice 19,
// detached, with stdout on /dev/null (it must never write the parent's event stream) and no other
// inherited descriptors. Returns its pid, 0 if there was nothing to learn, -1 if it didn't start.
long fft_spawn_learner(const std::string& exe);

// Tests only: leave wisdom mode and forget all wisdom.
void fft_reset_for_test();
}  // namespace kc

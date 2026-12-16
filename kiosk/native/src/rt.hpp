// Real-time thread setup for the DSP thread.
#pragma once
#if defined(__x86_64__) || defined(__i386__)
#include <pmmintrin.h>
#include <xmmintrin.h>
#elif defined(__aarch64__)
#include <cstdint>
#else
#error "dsp_thread_init: add flush-to-zero for this CPU"
#endif

namespace kc {
// Flush-to-zero + denormals-are-zero: IIR tails (de-emphasis, AM carrier) decay into subnormals
// on silence, and Haswell pays ~100x per subnormal op. Call once at the top of the DSP thread.
// On AArch64 (the Pi 4) the FPCR.FZ bit (24) does both: subnormal inputs and results become zero.
inline void dsp_thread_init() {
#if defined(__x86_64__) || defined(__i386__)
  _MM_SET_FLUSH_ZERO_MODE(_MM_FLUSH_ZERO_ON);
  _MM_SET_DENORMALS_ZERO_MODE(_MM_DENORMALS_ZERO_ON);
#elif defined(__aarch64__)
  std::uint64_t fpcr;
  __asm__ __volatile__("mrs %0, fpcr" : "=r"(fpcr));
  fpcr |= (std::uint64_t{1} << 24);
  __asm__ __volatile__("msr fpcr, %0" : : "r"(fpcr));
#endif
}
}  // namespace kc

#include <cfloat>
#include <thread>

#include "check.hpp"
#include "rt.hpp"

namespace {
// Halving FLT_MIN gives a subnormal unless flush-to-zero is on. volatile keeps
// the compiler from folding it at build time, so the CPU's mode decides.
float halve_min() {
  volatile float m = FLT_MIN;
  volatile float h = m * 0.5f;
  return h;
}
}  // namespace

// Run each side on its own thread: the FP mode is per thread, and the test
// runner's thread must keep the default for every other test.
TEST(rt_default_thread_keeps_subnormals) {
  float r = 1.0f;
  std::thread([&] { r = halve_min(); }).join();
  CHECK(r > 0.0f);
}

TEST(rt_dsp_thread_init_flushes_subnormals_to_zero) {
  float r = 1.0f;
  std::thread([&] {
    kc::dsp_thread_init();
    r = halve_min();
  }).join();
  CHECK(r == 0.0f);
}

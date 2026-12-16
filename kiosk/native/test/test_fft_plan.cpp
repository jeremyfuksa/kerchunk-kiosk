#include <fftw3.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#include <cmath>
#include <cstdio>
#include <fstream>
#include <string>
#include <vector>

#include "check.hpp"
#include "fft_plan.hpp"

namespace {
// Small sizes keep MEASURE quick even on a Pi without a cycle counter.
constexpr int N = 64;

std::string temp_dir() {
  char t[] = "/tmp/kc-fftw-XXXXXX";
  const char* d = ::mkdtemp(t);
  return d ? d : "";
}
bool exists(const std::string& p) {
  struct stat st;
  return ::stat(p.c_str(), &st) == 0;
}
// Plans a forward FFT of an impulse and checks the result is flat: whichever path made the plan,
// it must be a correct one.
bool plan_runs_correctly(int n, bool in_place) {
  fftwf_complex* a = fftwf_alloc_complex(n);
  fftwf_complex* b = in_place ? a : fftwf_alloc_complex(n);
  fftwf_plan p = kc::fft_plan_1d(n, a, b, FFTW_FORWARD);
  bool ok = p != nullptr;
  if (ok) {
    for (int i = 0; i < n; i++) a[i][0] = a[i][1] = 0;
    a[0][0] = 1;
    fftwf_execute(p);
    for (int i = 0; i < n; i++) ok = ok && std::fabs(b[i][0] - 1) < 1e-5 && std::fabs(b[i][1]) < 1e-5;
    fftwf_destroy_plan(p);
  }
  if (b != a) fftwf_free(b);
  fftwf_free(a);
  return ok;
}
}  // namespace

TEST(fft_plan_without_wisdom_plans_inline_and_learns_nothing) {
  kc::fft_reset_for_test();
  CHECK(plan_runs_correctly(N, false));
  CHECK(kc::fft_cold_spec().empty());
  CHECK(kc::fft_spawn_learner("/bin/false") == 0);   // nothing to learn: nothing started
}

TEST(fft_plan_cold_sizes_are_planned_quickly_then_learned_and_reused) {
  kc::fft_reset_for_test();
  const std::string dir = temp_dir();
  CHECK(!dir.empty());
  const std::string path = dir + "/fftw-wisdom";
  CHECK(!kc::fft_use_wisdom(path));   // no file yet
  CHECK(plan_runs_correctly(N, false));
  CHECK(plan_runs_correctly(N, false));   // the same size twice is one size to learn
  CHECK(plan_runs_correctly(N, true));    // in place is a different problem to FFTW
  const std::string spec = kc::fft_cold_spec();
  CHECK(spec == "64f,64fi");

  // What the learner process does, in-process here.
  kc::fft_reset_for_test();
  std::vector<std::string> said;
  CHECK(kc::fft_learn(path, spec, [&](const std::string& m) { said.push_back(m); }));
  CHECK(exists(path));
  CHECK(!exists(path + ".tmp." + std::to_string(::getpid())));
  CHECK(said.size() == 3);   // two measured, one saved

  // A fresh start with that file: both sizes come straight from wisdom.
  kc::fft_reset_for_test();
  CHECK(kc::fft_use_wisdom(path));
  CHECK(plan_runs_correctly(N, false));
  CHECK(plan_runs_correctly(N, true));
  CHECK(kc::fft_cold_spec().empty());
  // A size it never saw is still cold.
  CHECK(plan_runs_correctly(2 * N, false));
  CHECK(kc::fft_cold_spec() == "128f");
  kc::fft_reset_for_test();
  std::remove(path.c_str());
  ::rmdir(dir.c_str());
}

TEST(fft_plan_learning_merges_with_saved_sizes) {
  kc::fft_reset_for_test();
  const std::string dir = temp_dir();
  const std::string path = dir + "/fftw-wisdom";
  CHECK(kc::fft_learn(path, "64f", {}));
  kc::fft_reset_for_test();
  CHECK(kc::fft_learn(path, "32b", {}));   // a second learner (say, the weather helper's)
  kc::fft_reset_for_test();
  CHECK(kc::fft_use_wisdom(path));
  CHECK(plan_runs_correctly(N, false));
  fftwf_complex* a = fftwf_alloc_complex(32);
  fftwf_complex* b = fftwf_alloc_complex(32);
  fftwf_plan p = kc::fft_plan_1d(32, a, b, FFTW_BACKWARD);
  CHECK(p != nullptr);
  fftwf_destroy_plan(p);
  fftwf_free(a);
  fftwf_free(b);
  CHECK(kc::fft_cold_spec().empty());   // both survived
  kc::fft_reset_for_test();
  std::remove(path.c_str());
  ::rmdir(dir.c_str());
}

TEST(fft_plan_unreadable_wisdom_is_ignored_and_replaced) {
  kc::fft_reset_for_test();
  const std::string dir = temp_dir();
  const std::string path = dir + "/fftw-wisdom";
  { std::ofstream(path) << "not wisdom\n"; }
  CHECK(!kc::fft_use_wisdom(path));
  CHECK(plan_runs_correctly(N, false));
  CHECK(kc::fft_cold_spec() == "64f");
  kc::fft_reset_for_test();
  CHECK(kc::fft_learn(path, "64f", {}));
  kc::fft_reset_for_test();
  CHECK(kc::fft_use_wisdom(path));   // replaced with real wisdom
  kc::fft_reset_for_test();
  std::remove(path.c_str());
  ::rmdir(dir.c_str());
}

TEST(fft_plan_learn_reports_a_bad_spec_and_a_failed_save) {
  kc::fft_reset_for_test();
  std::string last;
  CHECK(!kc::fft_learn("/tmp/unused", "64x", [&](const std::string& m) { last = m; }));
  CHECK(last.find("bad size") != std::string::npos);
  CHECK(!kc::fft_learn("/nonexistent-kc-dir/fftw-wisdom", "16f", [&](const std::string& m) { last = m; }));
  CHECK(last.find("could not save") != std::string::npos);
  kc::fft_reset_for_test();
}

TEST(fft_plan_spawned_learner_is_the_real_helper_and_saves_the_file) {
  kc::fft_reset_for_test();
  const std::string dir = temp_dir();
  const std::string path = dir + "/fftw-wisdom";
  CHECK(!kc::fft_use_wisdom(path));
  CHECK(plan_runs_correctly(N, false));
  const long pid = kc::fft_spawn_learner(KC_DSP_BIN);
  CHECK(pid > 0);
  int status = -1;
  if (pid > 0) CHECK(::waitpid((pid_t)pid, &status, 0) == (pid_t)pid);
  CHECK(WIFEXITED(status) && WEXITSTATUS(status) == 0);
  kc::fft_reset_for_test();
  CHECK(kc::fft_use_wisdom(path));
  CHECK(plan_runs_correctly(N, false));
  CHECK(kc::fft_cold_spec().empty());
  kc::fft_reset_for_test();
  std::remove(path.c_str());
  ::rmdir(dir.c_str());
}

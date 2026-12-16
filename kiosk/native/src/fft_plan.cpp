#include "fft_plan.hpp"

#include <fcntl.h>
#include <spawn.h>
#include <unistd.h>

#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <sstream>
#include <tuple>
#include <vector>

extern char** environ;

namespace kc {
namespace {
struct Need {
  int n;
  int sign;
  bool in_place;
  bool operator==(const Need& o) const { return std::tie(n, sign, in_place) == std::tie(o.n, o.sign, o.in_place); }
};

// Planning only happens on the helper's init path, on one thread: no locking needed.
std::string g_path;         // empty = wisdom mode off
std::vector<Need> g_cold;   // sizes planned cold, to measure and save

bool parse_spec(const std::string& spec, std::vector<Need>& out, std::string& err) {
  out.clear();
  if (spec.empty() || spec.back() == ',') { err = "--fftw-learn: no sizes, or an empty one"; return false; }
  std::stringstream ss(spec);
  std::string item;
  while (std::getline(ss, item, ',')) {
    size_t i = 0;
    while (i < item.size() && item[i] >= '0' && item[i] <= '9') i++;
    const std::string digits = item.substr(0, i), rest = item.substr(i);
    const long n = digits.empty() || digits.size() > 7 ? 0 : std::strtol(digits.c_str(), nullptr, 10);
    if (n < 2 || (rest != "f" && rest != "b" && rest != "fi" && rest != "bi")) {
      err = "--fftw-learn: bad size '" + item + "' (want e.g. 6144f or 128bi)";
      return false;
    }
    out.push_back({(int)n, rest[0] == 'f' ? FFTW_FORWARD : FFTW_BACKWARD, rest.size() == 2});
  }
  if (out.empty()) { err = "--fftw-learn: no sizes"; return false; }
  return true;
}

bool save_wisdom(const std::string& path) {
  // Another learner may have saved sizes of its own since we started: merge them before writing.
  fftwf_import_wisdom_from_filename(path.c_str());
  const std::string tmp = path + ".tmp." + std::to_string(::getpid());
  if (!fftwf_export_wisdom_to_filename(tmp.c_str())) { std::remove(tmp.c_str()); return false; }
  if (std::rename(tmp.c_str(), path.c_str()) != 0) { std::remove(tmp.c_str()); return false; }
  return true;
}
}  // namespace

bool fft_use_wisdom(const std::string& path) {
  g_path = path;
  g_cold.clear();
  return fftwf_import_wisdom_from_filename(path.c_str()) != 0;
}

fftwf_plan fft_plan_1d(int n, fftwf_complex* in, fftwf_complex* out, int sign) {
  if (g_path.empty()) return fftwf_plan_dft_1d(n, in, out, sign, FFTW_MEASURE);
  if (fftwf_plan p = fftwf_plan_dft_1d(n, in, out, sign, FFTW_MEASURE | FFTW_WISDOM_ONLY)) return p;
  const Need need{n, sign, in == out};
  bool seen = false;
  for (const Need& c : g_cold) seen = seen || c == need;
  if (!seen) g_cold.push_back(need);
  return fftwf_plan_dft_1d(n, in, out, sign, FFTW_ESTIMATE);
}

std::string fft_cold_spec() {
  std::string s;
  for (const Need& c : g_cold) {
    if (!s.empty()) s += ',';
    s += std::to_string(c.n) + (c.sign == FFTW_FORWARD ? "f" : "b") + (c.in_place ? "i" : "");
  }
  return s;
}

bool fft_check_spec(const std::string& spec, std::string& err) {
  std::vector<Need> needs;
  return parse_spec(spec, needs, err);
}

bool fft_learn(const std::string& path, const std::string& spec, const FftLog& log) {
  std::vector<Need> needs;
  std::string err;
  if (!parse_spec(spec, needs, err)) { if (log) log(err); return false; }
  fftwf_import_wisdom_from_filename(path.c_str());   // don't re-measure what is already saved
  for (const Need& c : needs) {
    const auto t0 = std::chrono::steady_clock::now();
    fftwf_complex* a = fftwf_alloc_complex(c.n);
    fftwf_complex* b = c.in_place ? a : fftwf_alloc_complex(c.n);
    fftwf_plan p = fftwf_plan_dft_1d(c.n, a, b, c.sign, FFTW_MEASURE);
    if (p) fftwf_destroy_plan(p);
    if (b != a) fftwf_free(b);
    fftwf_free(a);
    const double s = std::chrono::duration<double>(std::chrono::steady_clock::now() - t0).count();
    if (log) {
      char m[128];
      std::snprintf(m, sizeof m, "fftw: measured the %d-point %s plan in %.1f s", c.n,
                    c.sign == FFTW_FORWARD ? "forward" : "backward", s);
      log(m);
    }
  }
  const bool ok = save_wisdom(path);
  if (log) log(ok ? "fftw: wisdom saved to " + path + "; the next start uses it" : "fftw: could not save wisdom to " + path);
  return ok;
}

long fft_spawn_learner(const std::string& exe) {
  const std::string spec = fft_cold_spec();
  if (g_path.empty() || spec.empty()) return 0;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 0, "/dev/null", O_RDONLY, 0);
  posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
  // stderr stays: the learner's lines land in the backend's log next to the helper's.
  // Nothing else: an inherited audio-tee pipe or device fd would outlive the helper.
  posix_spawn_file_actions_addclosefrom_np(&fa, 3);
  const char* argv[] = {"nice", "-n", "19", exe.c_str(), "--fftw-wisdom", g_path.c_str(), "--fftw-learn", spec.c_str(), nullptr};
  pid_t pid = -1;
  const int rc = ::posix_spawnp(&pid, "nice", &fa, nullptr, const_cast<char* const*>(argv), environ);
  posix_spawn_file_actions_destroy(&fa);
  return rc == 0 ? (long)pid : -1;
}

void fft_reset_for_test() {
  g_path.clear();
  g_cold.clear();
  fftwf_forget_wisdom();
}
}  // namespace kc

// kerchunk-dsp — live SDR helper (RTL-SDR or SpyServer in; ALSA / fd-3 tee / multimon-ng / JSON events out),
// plus the replay mode (--iq-file) used by benches and tests.
#include <csignal>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>

#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <variant>
#include <vector>

#include "cli.hpp"
#include "engine.hpp"
#include "fft_plan.hpp"
#include "live.hpp"
#include "multimon.hpp"
#include "outputs.hpp"
#include "rt.hpp"
#include "rtl_source.hpp"
#include "spyserver_source.hpp"

static double cpu_seconds() {
  rusage u{};
  getrusage(RUSAGE_SELF, &u);
  return u.ru_utime.tv_sec + u.ru_utime.tv_usec / 1e6 + u.ru_stime.tv_sec + u.ru_stime.tv_usec / 1e6;
}

static int run_replay(const kc::Cli& c) {
  const kc::EngineOptions& o = c.eng;
  std::optional<kc::TuneCmd> tune;
  if (!c.tune_json.empty()) {
    std::string err;
    auto cmd = kc::parse_command(c.tune_json, err);
    if (!cmd) { std::fprintf(stderr, "kerchunk-dsp: bad --tune: %s\n", err.c_str()); return 2; }
    if (!std::holds_alternative<kc::TuneCmd>(*cmd)) { std::fprintf(stderr, "kerchunk-dsp: --tune must be a tune command\n"); return 2; }
    tune = std::get<kc::TuneCmd>(*cmd);
  }
  kc::dsp_thread_init();
  std::ofstream aout, sout;
  if (!c.audio_out.empty()) {
    aout.open(c.audio_out, std::ios::binary);
    if (!aout) { std::fprintf(stderr, "kerchunk-dsp: cannot open --audio-out %s\n", c.audio_out.c_str()); return 2; }
  }
  if (!c.same_out.empty()) {
    sout.open(c.same_out, std::ios::binary);
    if (!sout) { std::fprintf(stderr, "kerchunk-dsp: cannot open --same-out %s\n", c.same_out.c_str()); return 2; }
  }
  kc::Engine* ep = nullptr;
  auto emit = [&](const nlohmann::json& j) {
    nlohmann::json e = j;
    if (ep) e["t"] = std::round(ep->now() * 1000.0) / 1000.0;
    std::fputs(kc::to_line(e).c_str(), stdout);
  };
  auto speaker = aout.is_open() ? kc::Engine::Pcm([&](const int16_t* p, int n) { aout.write((const char*)p, n * 2); }) : kc::Engine::Pcm();
  auto same = sout.is_open() ? kc::Engine::Pcm([&](const int16_t* p, int n) { sout.write((const char*)p, n * 2); }) : kc::Engine::Pcm();
  std::unique_ptr<kc::Engine> engp;
  try {
    engp = std::make_unique<kc::Engine>(o, emit, speaker, kc::Engine::Pcm(), same);
  } catch (const std::exception& ex) {
    std::fprintf(stderr, "kerchunk-dsp: engine init failed: %s\n", ex.what());
    return 2;
  }
  kc::Engine& eng = *engp;
  ep = &eng;
  std::fputs(kc::to_line({{"ev", "ready"}}).c_str(), stdout);
  if (tune) eng.command(kc::Command{*tune});
  FILE* f = std::fopen(c.iq_file.c_str(), "rb");
  if (!f) { std::perror(c.iq_file.c_str()); return 1; }
  std::vector<uint8_t> buf((size_t)o.rate / 100 * 2);
  long long total = 0;
  const auto wall0 = std::chrono::steady_clock::now();
  const double c0 = cpu_seconds();
  size_t carry = 0;   // an odd trailing byte (half an I/Q pair) waits for the next read
  size_t got;
  while (!eng.quit() && (got = std::fread(buf.data() + carry, 1, buf.size() - carry, f)) > 0) {
    const size_t have = carry + got, pairs = have / 2;
    if (pairs) eng.push_u8(buf.data(), pairs);
    carry = have % 2;
    if (carry) buf[0] = buf[have - 1];
    total += (long long)pairs;
    if (c.realtime) std::this_thread::sleep_until(wall0 + std::chrono::duration<double>((double)total / o.rate));
  }
  std::fclose(f);
  const double cpu = cpu_seconds() - c0, iq_s = (double)total / o.rate;
  std::fflush(stdout);
  std::fprintf(stderr, "REPLAY iq_s=%.2f cpu_s=%.3f core_pct=%.1f realtime=%d\n", iq_s, cpu, iq_s > 0 ? 100 * cpu / iq_s : 0.0, c.realtime ? 1 : 0);
  return 0;
}

static std::atomic<bool> g_stop{false};
static void on_signal(int) { g_stop = true; }
// Set by the stdin reader on a `speaker` command; the main loop hands it to the AlsaSink. A global
// for the same reason as g_stop: the detached reader can outlive run_live's locals.
static std::atomic<bool> g_speaker_released{false};

static int run_live(const kc::Cli& c) {
  // SIGPIPE is ignored process-wide in main(); only the shutdown signals are handled here.
  std::signal(SIGTERM, on_signal);
  std::signal(SIGINT, on_signal);
  // `events` and `cmds` are touched by the detached stdin reader, which can outlive this function
  // (it is parked in getline until the parent closes stdin). Deliberately leaked so a late line or
  // EOF after shutdown never touches a destroyed object; the process exits right after we return.
  // Early returns during init (failure, or g_stop) rely on the locals' destructors: the source and
  // AlsaSink close their devices; events was never started, so nothing reached stdout.
  auto* events_p = new kc::EventOut(stdout);
  auto* cmds_p = new kc::SpscQueue<kc::Command>(kc::CMD_QUEUE);
  kc::EventOut& events = *events_p;
  kc::SpscQueue<kc::Command>& cmds = *cmds_p;
  kc::LogFn log = [&events](const std::string& m) { events.log(m); };
  std::unique_ptr<kc::AlsaSink> alsa;
  std::unique_ptr<kc::FdPump> tee;
  std::unique_ptr<kc::Multimon> mm;
  // Engine first: all FFTW planning happens here, before any other thread exists.
  // With --fftw-wisdom, sizes the file doesn't cover start on quick plans and are measured after
  // `ready` by a separate low-priority learner (fft_plan.hpp): a cold Pi 4 took ~50 s inline.
  if (!c.fftw_wisdom.empty() && !kc::fft_use_wisdom(c.fftw_wisdom))
    log("fftw: no usable wisdom in " + c.fftw_wisdom + "; planning quickly and measuring in the background");
  std::unique_ptr<kc::Engine> eng;
  try {
    eng = std::make_unique<kc::Engine>(
        c.eng, [&events](const nlohmann::json& j) { events.emit(j); },
        [&alsa](const int16_t* p, int n) { if (alsa) alsa->write(p, (size_t)n); },
        [&tee](const int16_t* p, int n) { if (tee) tee->write(p, (size_t)n); },
        [&mm](const int16_t* p, int n) { if (mm) mm->write(p, (size_t)n); });
  } catch (const std::exception& ex) {
    std::fprintf(stderr, "kerchunk-dsp: engine init failed: %s\n", ex.what());
    return 2;
  }
  kc::dsp_thread_init();
  // stdin reader starts now (after FFTW planning) so a quit/EOF during the rest of init -- notably
  // the source's open, with its retry or lookup -- is honoured promptly via g_stop, like SIGTERM/SIGINT.
  std::thread in([events_p, cmds_p] {
    std::string line;
    while (std::getline(std::cin, line)) {
      if (line.find_first_not_of(" \t\r") == std::string::npos) continue;
      std::string perr;
      auto cmd = kc::parse_command(line, perr);
      if (!cmd) { events_p->log("bad command line: " + line.substr(0, 120)); continue; }
      // quit also raises g_stop directly: it can never be lost to a full queue or to init not
      // having reached the loop yet.
      if (std::holds_alternative<kc::QuitCmd>(*cmd)) g_stop = true;
      // The card is the main loop's business, not the DSP engine's: never queued.
      if (auto* sp = std::get_if<kc::SpeakerCmd>(&*cmd)) { g_speaker_released = !sp->on; continue; }
      if (!cmds_p->try_push(*cmd)) events_p->log("command queue full; dropped a command");
    }
    g_stop = true;   // EOF = parent went away (a flag, not a queued quit: can't be dropped)
  });
  in.detach();   // blocked in getline; process exit ends it
  std::unique_ptr<kc::DeviceSource> srcp;
  if (!c.spyserver_host.empty())
    srcp = std::make_unique<kc::SpyServerSource>(
        kc::SpyServerSource::Options{c.spyserver_host, c.spyserver_port, c.spyserver_gain, c.spyserver_digital_gain}, log);
  else
    srcp = std::make_unique<kc::RtlSource>(kc::RtlSource::Options{c.rtl_serial, c.rtl_index, c.eng.rate, c.gain, c.ppm}, log);
  kc::DeviceSource& src = *srcp;
  std::string err;
  if (!src.open(err, [] { return g_stop.load(); })) {
    if (g_stop) return 0;   // asked to stop while waiting for the radio: a clean exit, not an error
    std::fprintf(stderr, "kerchunk-dsp: %s\n", err.c_str());
    return 1;
  }
  if (g_stop) return 0;
  if (c.speaker_released) g_speaker_released = true;
  if (c.sink != "none") {
    alsa = std::make_unique<kc::AlsaSink>(c.sink, log, c.audio_buffer_ms);
    // Released (by --speaker-released, or a `speaker` command that beat us here): another player
    // has the card, so don't wait on it. The writer opens it once it's handed back.
    const bool released = g_speaker_released.load();
    alsa->set_released(released);
    alsa->on_change([&events](bool on) { events.emit({{"ev", "speaker"}, {"on", on}}); });
    if (!released && !alsa->open(err, [] { return g_stop.load(); })) {
      if (g_stop) return 0;   // asked to stop while waiting for a busy card: clean exit
      std::fprintf(stderr, "kerchunk-dsp: %s\n", err.c_str());
      return 1;
    }
  }
  if (g_stop) return 0;
  events.start();
  if (c.audio_fd >= 0) {
    tee = std::make_unique<kc::FdPump>(kc::TEE_RING, log, "audio tee");
    tee->set_fd(c.audio_fd, /*owned=*/false);   // fd 3 belongs to the parent's spawn, not the pump
    tee->start();
  }
  if (c.eng.same) {
    mm = std::make_unique<kc::Multimon>(std::vector<std::string>{"multimon-ng", "-t", "raw", "-a", "EAS", "-"},
                                        [&events](const nlohmann::json& j) { events.emit(j); }, log);
    if (!mm->start(err)) { events.log("multimon-ng not started: SAME decoding disabled (" + err + ")"); mm.reset(); }
  }
  if (alsa) alsa->start();
  src.start();
  events.emit({{"ev", "ready"}});   // device open, threads up: Node sends its first tune now
  // After ready, so measuring never delays the first tune.
  long learner = 0;
  if (const std::string spec = kc::fft_cold_spec(); !spec.empty()) {
    char exe[4096];
    const ssize_t len = ::readlink("/proc/self/exe", exe, sizeof exe - 1);
    learner = len > 0 ? (exe[len] = '\0', kc::fft_spawn_learner(exe)) : -1;
    log(learner > 0 ? "fftw: measuring " + spec + " in the background (pid " + std::to_string(learner) + ")"
                    : "fftw: could not start the background measure; plans stay quick this run");
  }
  auto reap_at = std::chrono::steady_clock::now();
  kc::LiveLoop loop(*eng, src, cmds, c.eng.rate);
  int rc = 0;
  auto stats_at = std::chrono::steady_clock::now();
  while (!g_stop && !loop.quit()) {
    if (alsa) alsa->set_released(g_speaker_released.load(std::memory_order_relaxed));
    // Reap the learner when it finishes, so it doesn't linger as a zombie for the helper's life.
    if (learner > 0 && std::chrono::steady_clock::now() - reap_at >= std::chrono::seconds(1)) {
      reap_at = std::chrono::steady_clock::now();
      if (::waitpid((pid_t)learner, nullptr, WNOHANG) != 0) learner = 0;
    }
    if (alsa && std::chrono::steady_clock::now() - stats_at >= std::chrono::duration<double>(kc::AUDIO_STATS_EVERY_S)) {
      stats_at = std::chrono::steady_clock::now();
      const std::string line = kc::AlsaSink::format_stats(alsa->take_stats(), kc::AUDIO_STATS_EVERY_S);
      if (!line.empty()) events.log(line);
    }
    if (!loop.step()) {
      if (loop.failed()) {
        std::fprintf(stderr, "kerchunk-dsp: SDR retune failed\n");   // the source logged why
        rc = 3;
        break;
      }
      if (src.seconds_since_rx() > src.stall_limit_s()) {
        std::fprintf(stderr, "kerchunk-dsp: SDR stalled (no samples for %.1f s)\n", src.stall_limit_s());
        rc = 3;
        break;
      }
      std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
  }
  // Bound the teardown: the stops below run sequentially and a sick SDR/sound card can wedge any
  // of them (src.stop's cancel loop, the ALSA writer's join) -- precisely on the stall/exit-3 path.
  // Past SHUTDOWN_DEADLINE_MS the watchdog leaves with exit 4. It uses ::write for its message and
  // deliberately skips fflush(stdout): a wedged event thread (or a parent not draining the pipe)
  // could hold stdout's lock, and blocking there would defeat the watchdog. EventOut already
  // flushes after every line, so nothing buffered is lost.
  std::thread([] {
    std::this_thread::sleep_for(std::chrono::milliseconds(kc::SHUTDOWN_DEADLINE_MS));
    static const char msg[] = "kerchunk-dsp: shutdown deadline exceeded\n";
    [[maybe_unused]] const ssize_t w = ::write(2, msg, sizeof msg - 1);
    std::_Exit(4);
  }).detach();
  src.stop();
  if (mm) mm->stop();
  if (tee) tee->stop();
  if (alsa) alsa->stop();
  events.stop();
  return rc;
}

int main(int argc, char** argv) {
  // Process-wide: a reader that goes away (fd-3 tee, multimon-ng's stdin) must surface as EPIPE on
  // the writing thread, never kill the helper. Installed once, here, rather than per-FdPump::start
  // so it isn't repeatedly re-armed across start/stop cycles.
  std::signal(SIGPIPE, SIG_IGN);
  kc::Cli c;
  std::string err;
  if (!kc::parse_cli(argc, const_cast<const char* const*>(argv), c, err)) {
    std::fprintf(stderr, "kerchunk-dsp: %s\n", err.c_str());
    return 2;
  }
  if (!c.fftw_learn.empty()) {
    if (c.fftw_wisdom.empty()) { std::fprintf(stderr, "kerchunk-dsp: --fftw-learn needs --fftw-wisdom\n"); return 2; }
    const bool ok = kc::fft_learn(c.fftw_wisdom, c.fftw_learn,
                                  [](const std::string& m) { std::fprintf(stderr, "kerchunk-dsp: %s\n", m.c_str()); });
    return ok ? 0 : 1;
  }
  if (!c.iq_file.empty()) return run_replay(c);
  const int rc = run_live(c);   // every live teardown (devices, pumps, events) has run by now
  // Never return through exit() from the live path: the detached stdin reader is parked inside a
  // blocking std::getline(std::cin) holding stdin's stream lock, and exit()'s stdio flush/cleanup
  // waits on that lock -- so a SIGTERM'd helper lingered until the parent closed stdin (measured
  // live 2026-09-26: 24 987 ms). Flush what we own and leave immediately.
  std::fflush(stdout);
  std::fflush(stderr);
  std::_Exit(rc);
}

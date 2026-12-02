#include <fcntl.h>
#include <unistd.h>

#include <chrono>
#include <cstdio>
#include <string>
#include <thread>
#include <vector>

#include "check.hpp"
#include "constants.hpp"
#include "outputs.hpp"

TEST(jitter_policy_trims_only_above_max) {
  CHECK(kc::JitterPolicy::drop_for(0) == 0);
  CHECK(kc::JitterPolicy::drop_for(kc::AUDIO_MAX_LAT) == 0);
  CHECK(kc::JitterPolicy::drop_for(kc::AUDIO_MAX_LAT + 1) == (size_t)(kc::AUDIO_MAX_LAT + 1 - kc::AUDIO_TARGET_LAT));
}

TEST(event_out_writes_one_flushed_line_per_event) {
  char path[] = "/tmp/kc-evout-XXXXXX";
  int fd = mkstemp(path);
  FILE* f = fdopen(fd, "w");
  {
    kc::EventOut out(f);
    out.start();
    out.emit({{"ev", "ready"}});
    std::thread other([&] { out.log("hello"); });
    other.join();
    out.stop();
  }
  std::fclose(f);
  FILE* r = std::fopen(path, "r");
  char line[256];
  std::vector<std::string> lines;
  while (std::fgets(line, sizeof line, r)) lines.push_back(line);
  std::fclose(r);
  unlink(path);
  CHECK(lines.size() == 2);
  CHECK(lines.size() == 2 && lines[0] == "{\"ev\":\"ready\"}\n" && lines[1] == "{\"ev\":\"log\",\"msg\":\"hello\"}\n");
}

TEST(fd_pump_delivers_and_drops_instead_of_blocking) {
  int p[2];
  CHECK(pipe(p) == 0);
  kc::FdPump pump(1 << 16, [](const std::string&) {}, "test");
  pump.set_fd(p[1]);
  pump.start();
  std::vector<int16_t> x(4000);
  for (int i = 0; i < 4000; i++) x[i] = (int16_t)i;
  pump.write(x.data(), x.size());
  std::this_thread::sleep_for(std::chrono::milliseconds(50));
  std::vector<int16_t> got(4000);
  size_t bytes = 0;
  while (bytes < 8000) { ssize_t k = read(p[0], (char*)got.data() + bytes, 8000 - bytes); if (k <= 0) break; bytes += (size_t)k; }
  CHECK(bytes == 8000 && got[3999] == 3999);
  // Nobody reads now: the pipe fills (64 KiB) and the pump must drop, not block the producer.
  std::vector<int16_t> big(200000, 1);
  auto t0 = std::chrono::steady_clock::now();
  for (int k = 0; k < 20; k++) pump.write(big.data(), big.size());
  auto ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
  CHECK(ms < 50);
  std::this_thread::sleep_for(std::chrono::milliseconds(100));
  pump.stop();   // pump owns p[1] (set_fd's default owned=true) and closes it here
  CHECK(pump.dropped() > 0);
  close(p[0]);
}

TEST(fd_pump_handoff_switches_fd_and_closes_previous) {
  int a[2], b[2];
  CHECK(pipe(a) == 0);
  CHECK(pipe(b) == 0);
  kc::FdPump pump(1 << 16, [](const std::string&) {}, "test");
  pump.set_fd(a[1]);
  pump.start();
  std::vector<int16_t> x1{1, 2, 3, 4};
  pump.write(x1.data(), x1.size());
  std::this_thread::sleep_for(std::chrono::milliseconds(50));
  pump.set_fd(b[1]);   // handoff: the pump must close a[1] itself, never mid-write, and never here
  std::vector<int16_t> x2{5, 6, 7, 8};
  pump.write(x2.data(), x2.size());
  std::this_thread::sleep_for(std::chrono::milliseconds(50));
  pump.stop();   // pump owns b[1] now and closes it here

  std::vector<int16_t> got_a(4);
  size_t bytes = 0;
  while (bytes < 8) { ssize_t k = read(a[0], (char*)got_a.data() + bytes, 8 - bytes); if (k <= 0) break; bytes += (size_t)k; }
  CHECK(bytes == 8 && got_a[0] == 1 && got_a[3] == 4);
  char extra;
  CHECK(read(a[0], &extra, 1) == 0);   // EOF: the pump, not the test, closed a[1] on handoff

  std::vector<int16_t> got_b(4);
  bytes = 0;
  while (bytes < 8) { ssize_t k = read(b[0], (char*)got_b.data() + bytes, 8 - bytes); if (k <= 0) break; bytes += (size_t)k; }
  CHECK(bytes == 8 && got_b[0] == 5 && got_b[3] == 8);

  close(a[0]);
  close(b[0]);
}

TEST(fd_pump_set_fd_closes_unabsorbed_pending_fd) {
  int a[2], b[2];
  CHECK(pipe(a) == 0);
  CHECK(pipe(b) == 0);
  kc::FdPump pump(1 << 16, [](const std::string&) {}, "test");
  pump.set_fd(a[1]);   // pending; the pump is never started, so this is never adopted
  pump.set_fd(b[1]);   // must close a[1] itself before overwriting the still-pending slot
  char extra;
  CHECK(read(a[0], &extra, 1) == 0);   // EOF: a[1] was closed by set_fd, not leaked
  close(a[0]);
  pump.stop();          // never started; must still not leak the still-pending, owned b[1]
  char extra_b;
  CHECK(read(b[0], &extra_b, 1) == 0);   // EOF: b[1] closed by stop()
  close(b[0]);
}

TEST(alsa_policy_reads_when_a_full_period_is_queued) {
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD, false, 0) == kc::AlsaPolicy::Action::Read);
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD + 37, false, 0) == kc::AlsaPolicy::Action::Read);
}

TEST(alsa_policy_empty_ring_while_flowing_gets_wait_grace_then_underrun) {
  // A producer that happens to drain the ring to exactly 0 between ticks gets the same ~5ms
  // grace as a partial period before this is treated as an underrun.
  CHECK(kc::AlsaPolicy::decide(0, false, 0) == kc::AlsaPolicy::Action::Wait);
  CHECK(kc::AlsaPolicy::decide(0, false, 4.9) == kc::AlsaPolicy::Action::Wait);
  CHECK(kc::AlsaPolicy::decide(0, false, 5.0) == kc::AlsaPolicy::Action::Silence);
}

TEST(alsa_policy_partial_waits_then_declares_underrun) {
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD / 2, false, 0) == kc::AlsaPolicy::Action::Wait);
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD / 2, false, 4.9) == kc::AlsaPolicy::Action::Wait);
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD / 2, false, 5.0) == kc::AlsaPolicy::Action::Silence);
}

TEST(alsa_policy_underrun_waits_for_prebuffer_then_resumes) {
  CHECK(kc::AlsaPolicy::decide(0, true, 0) == kc::AlsaPolicy::Action::Silence);
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD, true, 0) == kc::AlsaPolicy::Action::Silence);
  CHECK(kc::AlsaPolicy::decide(2 * kc::ALSA_PERIOD - 1, true, 0) == kc::AlsaPolicy::Action::Silence);
  CHECK(kc::AlsaPolicy::decide(2 * kc::ALSA_PERIOD, true, 0) == kc::AlsaPolicy::Action::Read);
}

TEST(alsa_sink_counts_ring_overflow_without_a_device) {
  kc::AlsaSink sink("null", [](const std::string&) {});   // never opened: write() only fills the ring
  std::vector<int16_t> x(kc::AUDIO_RING + 1000, 1);
  CHECK(sink.write(x.data(), x.size()) < x.size());
  const auto st = sink.take_stats();
  CHECK(st.overflow > 0 && st.overflow <= 1000 + 1);   // SpscRing may keep one slot free
  CHECK(sink.take_stats().overflow == 0);             // take_stats resets
}

TEST(alsa_sink_stats_line_silent_when_clean_and_in_ms_otherwise) {
  CHECK(kc::AlsaSink::format_stats({}, 60).empty());
  kc::AlsaSink::Stats s;
  s.drift = 4800;      // 100 ms
  s.underrun = 480;    // 10 ms
  s.xruns = 2;
  CHECK(kc::AlsaSink::format_stats(s, 60) ==
        "speaker output, last 60 s: 0 ms overflowed, 100 ms drift-trimmed, 10 ms underrun silence, 2 ALSA xruns");
}

TEST(jitter_buffer_zero_matches_todays_limits) {
  const auto b = kc::AudioBuffer::for_ms(0);
  CHECK(b.target == (size_t)kc::AUDIO_TARGET_LAT);
  CHECK(b.trim_above == (size_t)kc::AUDIO_MAX_LAT);
  CHECK(b.resume_at == (size_t)(2 * kc::ALSA_PERIOD));
  CHECK(b.ring == (size_t)kc::AUDIO_RING);
}

TEST(jitter_buffer_trims_only_above_target_plus_one_second) {
  const auto b = kc::AudioBuffer::for_ms(500);
  CHECK(b.target == 24000);
  CHECK(b.trim_above == 24000 + 48000);
  CHECK(kc::JitterPolicy::drop_for(b.trim_above, b) == 0);
  CHECK(kc::JitterPolicy::drop_for(b.trim_above + 1, b) == b.trim_above + 1 - b.target);
  CHECK(b.ring > b.trim_above);   // the ring must be able to reach the trim point, or it overflows first
}

TEST(alsa_policy_resumes_only_at_target_after_underrun) {
  const auto b = kc::AudioBuffer::for_ms(500);
  CHECK(b.resume_at == 24000);
  CHECK(kc::AlsaPolicy::decide(23999, true, 0, b.resume_at) == kc::AlsaPolicy::Action::Silence);
  CHECK(kc::AlsaPolicy::decide(24000, true, 0, b.resume_at) == kc::AlsaPolicy::Action::Read);
  CHECK(kc::AlsaPolicy::decide(kc::ALSA_PERIOD, false, 0, b.resume_at) == kc::AlsaPolicy::Action::Read);   // flowing is unaffected
}

TEST(speaker_gate_releases_and_reclaims_the_card) {
  using A = kc::SpeakerGate::Action;
  CHECK(kc::SpeakerGate::decide(false, true) == A::Play);
  CHECK(kc::SpeakerGate::decide(true, true) == A::Close);      // AirPlay asked: let go
  CHECK(kc::SpeakerGate::decide(true, false) == A::Discard);   // released: drop audio, hold nothing
  CHECK(kc::SpeakerGate::decide(false, false) == A::Reopen);   // handed back: take it again
}

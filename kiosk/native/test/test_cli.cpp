#include "check.hpp"
#include "cli.hpp"

namespace {
bool parse(std::vector<const char*> a, kc::Cli& c, std::string& err) {
  a.insert(a.begin(), "kerchunk-dsp");
  return kc::parse_cli((int)a.size(), a.data(), c, err);
}
}  // namespace

TEST(cli_accepts_node_spawn_surface) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--sink", "plughw:CARD=PCH,DEV=0", "--hang-ms", "2000", "--rtl-serial", "KIOSK01", "--open-db", "9",
               "--rate", "2400000", "--detect-via", "lane", "--close-call", "--audio-fd", "3", "--same-enable",
               "--gain", "auto", "--quiet-db", "-6", "--lanes", "12", "--lane-modes", "bbbbfffffffb"}, c, err));
  CHECK(c.sink == "plughw:CARD=PCH,DEV=0" && c.rtl_serial == "KIOSK01" && c.audio_fd == 3);
  CHECK(c.eng.close_call && c.eng.same);
  CHECK_NEAR(c.eng.squelch.hang_ms, 2000, 0);
  CHECK_NEAR(c.eng.squelch.quiet_db, -6, 0);
  CHECK(c.eng.rate == 2400000);
  CHECK(c.eng.lanes == 12);
}

TEST(cli_spyserver_sets_rate_and_excludes_rtl) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--spyserver", "airspy.local:5555", "--spyserver-gain", "3", "--spyserver-digital-gain", "4"}, c, err));
  CHECK(c.spyserver_host == "airspy.local" && c.spyserver_port == 5555);
  CHECK(c.spyserver_gain == 3 && c.spyserver_digital_gain == 4);
  CHECK(c.eng.rate == 750000);
  kc::Cli d;
  CHECK(parse({"--rate", "2400000", "--spyserver", "h:1"}, d, err));
  CHECK(d.eng.rate == 750000);
  kc::Cli e;
  CHECK(!parse({"--spyserver", "h:5555", "--rtl-serial", "KIOSK01"}, e, err));
  kc::Cli g;
  CHECK(!parse({"--spyserver", "no-port"}, g, err));
  kc::Cli h;
  CHECK(!parse({"--spyserver", "h:70000"}, h, err));
  kc::Cli i;
  CHECK(!parse({"--spyserver", "h:5555", "--spyserver-gain", "99"}, i, err));
  kc::Cli j;
  CHECK(parse({"--rtl-serial", "KIOSK01"}, j, err) && j.spyserver_host.empty() && j.spyserver_gain == -1 && j.spyserver_digital_gain == kc::SPY_DIGITAL_GAIN_DEFAULT);
}

TEST(cli_rejects_bad_values_and_unknown) {
  kc::Cli c;
  std::string err;
  CHECK(!parse({"--bogus"}, c, err));
  CHECK(!parse({"--rate", "2048000"}, c, err));
  CHECK(!parse({"--rate", "abc"}, c, err));
  CHECK(!parse({"--audio-lpf-hz", "999"}, c, err));
  CHECK(!parse({"--audio-hpf-hz", "20"}, c, err));
  CHECK(!parse({"--audio-hpf-hz", "1001"}, c, err));
  CHECK(!parse({"--am-gain-db", "25"}, c, err));
  CHECK(!parse({"--am-gain-db", "abc"}, c, err));
  CHECK(!parse({"--audio-fd", "x"}, c, err));
  CHECK(!parse({"--sink"}, c, err));          // missing value
  CHECK(!err.empty());
}

TEST(cli_replay_flags) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--iq-file", "/tmp/x.cu8", "--tune", "{}", "--realtime", "--audio-out", "/tmp/a"}, c, err));
  CHECK(c.iq_file == "/tmp/x.cu8" && c.realtime && c.audio_out == "/tmp/a");
}

TEST(cli_rtl_index_gain_and_numeric_ranges) {
  {
    kc::Cli c;
    std::string err;
    CHECK(parse({"--rtl-index", "1", "--gain", "38.6", "--audio-lpf-hz", "3500", "--rate", "250000"}, c, err));
    CHECK(c.rtl_index == 1 && c.gain == "38.6" && c.eng.rate == 250000);
    CHECK_NEAR(c.eng.speaker_lpf_hz, 3500, 0);
    kc::Cli c2;
    CHECK(parse({"--am-gain-db", "-6"}, c2, err));
    CHECK_NEAR(c2.eng.am_gain_db, -6, 0);
    kc::Cli c3;
    CHECK_NEAR(c3.eng.am_audio_lpf_hz, 0, 0);
    CHECK(parse({"--am-audio-lpf-hz", "4500"}, c3, err));
    CHECK_NEAR(c3.eng.am_audio_lpf_hz, 4500, 0);
    kc::Cli c4;
    CHECK(!parse({"--am-audio-lpf-hz", "500"}, c4, err));
  }
  const std::vector<std::vector<const char*>> bad = {
      {"--rtl-index", "-1"},
      {"--rtl-index", "99999999999"},   // long -> int overflow
      {"--rate", "4294967296"},         // overflow
      {"--audio-fd", "3000000000"},     // overflow
      {"--gain", "abc"},
      {"--gain", "nan"},
      {"--gain", "inf"},
      {"--gain"},
  };
  for (const auto& a : bad) {
    kc::Cli c;
    std::string err;
    CHECK(!parse(a, c, err));
    CHECK(!err.empty());
  }
}

TEST(cli_speaker_agc_and_limiter_knobs) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--agc-target-db", "-20", "--agc-max-gain-db", "12", "--agc-min-gain-db", "-10", "--agc-attack-ms", "5",
               "--agc-release-ms", "800", "--agc-hold-below-db", "-60", "--limiter-ceiling", "0.6",
               "--limiter-release-ms", "80"}, c, err));
  CHECK_NEAR(c.eng.agc.target_db, -20, 0);
  CHECK_NEAR(c.eng.agc.max_gain_db, 12, 0);
  CHECK_NEAR(c.eng.agc.min_gain_db, -10, 0);
  CHECK_NEAR(c.eng.agc.attack_ms, 5, 0);
  CHECK_NEAR(c.eng.agc.release_ms, 800, 0);
  CHECK_NEAR(c.eng.agc.hold_below_db, -60, 0);
  CHECK_NEAR(c.eng.limiter_ceiling, 0.6, 0);
  CHECK_NEAR(c.eng.limiter_release_ms, 80, 0);
  kc::Cli d;   // defaults when omitted
  CHECK(parse({}, d, err));
  CHECK_NEAR(d.eng.agc.target_db, kc::AGC_TARGET_DB, 0);
  CHECK_NEAR(d.eng.limiter_ceiling, kc::LIMITER_CEILING, 0);
  const std::vector<std::vector<const char*>> bad = {
      {"--agc-target-db", "-2"},        {"--agc-target-db", "-41"},     {"--agc-max-gain-db", "31"},
      {"--agc-max-gain-db", "-1"},      {"--agc-min-gain-db", "1"},     {"--agc-min-gain-db", "-41"},
      {"--agc-attack-ms", "0.5"},       {"--agc-attack-ms", "201"},     {"--agc-release-ms", "19"},
      {"--agc-release-ms", "5001"},     {"--agc-hold-below-db", "-19"}, {"--agc-hold-below-db", "-91"},
      {"--limiter-ceiling", "0"},       {"--limiter-ceiling", "0.81"},  {"--limiter-release-ms", "4"},
      {"--limiter-release-ms", "1001"}, {"--agc-target-db", "abc"},     {"--limiter-ceiling"},
  };
  for (const auto& a : bad) {
    kc::Cli e;
    std::string m;
    CHECK(!parse(a, e, m));
    CHECK(m.find(a[0]) != std::string::npos);
  }
}

TEST(cli_lanes_range) {
  {
    kc::Cli c;
    std::string err;
    CHECK(c.eng.lanes == kc::DEFAULT_LANES);   // omitted = today's 12
    CHECK(parse({"--lanes", "1"}, c, err) && c.eng.lanes == 1);
    kc::Cli c2;
    CHECK(parse({"--lanes", "64"}, c2, err) && c2.eng.lanes == 64);
  }
  for (const char* v : {"0", "65", "-1", "abc", "12.5", ""}) {
    kc::Cli c;
    std::string err;
    CHECK(!parse({"--lanes", v}, c, err));
    CHECK(err.find("--lanes") != std::string::npos);
  }
}

TEST(cli_ssb_gain_db_range) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--ssb-gain-db", "-6"}, c, err));
  CHECK_NEAR(c.eng.ssb_gain_db, -6, 0);
  CHECK(!parse({"--ssb-gain-db", "25"}, c, err));
  CHECK(!parse({"--ssb-gain-db", "x"}, c, err));
}

TEST(cli_ppm_integer_range) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--ppm", "-12"}, c, err));
  CHECK(c.ppm == -12);
  CHECK(!parse({"--ppm", "201"}, c, err));
  CHECK(!parse({"--ppm", "1.5"}, c, err));
  CHECK(!parse({"--ppm"}, c, err));
}

TEST(cli_audio_buffer_ms_range) {
  kc::Cli c;
  std::string err;
  CHECK(c.audio_buffer_ms == 0);
  CHECK(parse({"--audio-buffer-ms", "3000"}, c, err) && c.audio_buffer_ms == 3000);
  kc::Cli d;
  CHECK(!parse({"--audio-buffer-ms", "3001"}, d, err));
  kc::Cli e;
  CHECK(!parse({"--audio-buffer-ms", "-1"}, e, err));
}

TEST(cli_speaker_released_flag) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--sink", "plughw:CARD=PCH,DEV=0"}, c, err));
  CHECK(!c.speaker_released);
  kc::Cli r;
  CHECK(parse({"--sink", "plughw:CARD=PCH,DEV=0", "--speaker-released"}, r, err));
  CHECK(r.speaker_released);
}

TEST(cli_fftw_wisdom_path) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--lanes", "2"}, c, err));
  CHECK(c.fftw_wisdom.empty());
  kc::Cli w;
  CHECK(parse({"--fftw-wisdom", "/var/lib/kerchunk-kiosk/fftw-wisdom"}, w, err));
  CHECK(w.fftw_wisdom == "/var/lib/kerchunk-kiosk/fftw-wisdom");
  kc::Cli e;
  CHECK(!parse({"--fftw-wisdom", ""}, e, err));
  kc::Cli m;
  CHECK(!parse({"--fftw-wisdom"}, m, err));
}

TEST(cli_fftw_learn_spec) {
  kc::Cli c;
  std::string err;
  CHECK(parse({"--fftw-wisdom", "/tmp/w", "--fftw-learn", "6144f,128b,2048fi"}, c, err));
  CHECK(c.fftw_learn == "6144f,128b,2048fi");
  for (const char* bad : {"", "6144", "f", "6144x", "1f", "6144f,", "12345678f"}) {
    kc::Cli b;
    CHECK(!parse({"--fftw-learn", bad}, b, err));
  }
}

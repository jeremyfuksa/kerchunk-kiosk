// Squelch + speaker arbitration: port of wideband_helper.py poll()/tune()/skip()/alert_unmute(),
// decided every POLL_MS on the DSP thread. Emits protocol events through `emit`.
#pragma once
#include <functional>
#include <nlohmann/json.hpp>
#include <optional>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

#include "constants.hpp"
#include "demod.hpp"
#include "protocol.hpp"

namespace kc {
struct LaneReading {
  float fast_db = -200, slow_db = -200, quiet_db = 200;
  bool quiet_ready = false;
  std::optional<float> tone;     // CtcssDetector::tone() -- only fed on lanes Scanner::wants_tone()
  std::optional<DcsCode> dcs;    // DcsDetector::code() (canonical form) -- same lanes
  float disc_mean = 0;           // mean discriminator output over this poll's chunk (offset / FM_MAX_DEV_HZ)
};

struct LaneState {
  std::string id;  // empty = parked
  double freq_hz = 0;
  bool priority = false, allow_audio = true, audible_cfg = true, background = false;
  Demod demod = Demod::Fm;
  std::optional<double> open_db, hang_ms;
  bool carrier_hold = false;        // weak AM never quiets steadily: once open, ignore quieting
  // Sub-audible squelch (never set on AM / background lanes; at most one of the two): CTCSS tone,
  // or DCS code (stored canonical, so an inverted code matches its on-air identical normal code).
  std::optional<double> ctcss_hz;
  std::optional<DcsCode> dcs;
  double tone_seen = -1;            // last poll the configured tone/code matched (-1 = not this episode)
  bool tone_ok = true;              // tone/code present within its loss time (always true when unsquelched)
  bool tone_reported = false;       // "tone" event already emitted for this open
  bool sub_gated() const { return ctcss_hz.has_value() || dcs.has_value(); }
  double alert_until = -1;
  std::optional<double> floor_db;
  bool open = false, carrier = false, quiet = false;
  double carrier_seen = -1;         // LSB: last poll the energy gate was really above threshold
  int above = 0;
  int warmup_polls = 0;   // GR-style integer poll countdown, not a wall-clock timer
  double below_since = -1, skip_until = 0;
  std::vector<float> rf;
  bool parked() const { return id.empty(); }
};

// Squelch-calibration stats for one "carrier episode" on a lane: from the poll where power first
// exceeds floor+open_db until it drops below the close threshold (floor+open_db-CLOSE_HYST_DB), or
// the lane is skipped / retuned / parked. Instrumentation only -- never feeds a squelch decision.
// Sample buffers are reserved once (TX_MAX_SAMPLES) when the Scanner is built and reused via
// clear(), so the per-poll path never allocates.
struct TxEpisode {
  bool active = false;
  bool opened = false;   // the lane was open at some point during the episode
  int polls = 0;
  std::vector<float> quiet;   // quiet_db, only on quiet_ready polls
  std::vector<float> above;   // slow power minus the shared floor, every poll
  double disc_sum = 0;        // disc_mean over the episode's open, quieted polls (FM/AM) -> txstat offsetHz
  int disc_n = 0;
};

class Scanner {
 public:
  struct Params {
    double open_db = 9.0;
    double quiet_db = QUIET_DB_DEFAULT;
    double hang_ms = 2000.0;
  };
  using Emit = std::function<void(const nlohmann::json&)>;
  // lanes: slot count, 1..MAX_LANES (throws std::invalid_argument otherwise).
  Scanner(Params p, Emit emit, int lanes = DEFAULT_LANES);

  void tune(double center_hz, std::vector<ChannelCmd> channels, bool monitor);
  void poll(double now, const std::vector<LaneReading>& r);
  long long skip(double holdoff_s, double now);
  void alert_unmute(const std::string& id, double hold_s, double now);
  int assign_cc(long long freq_hz);
  void set_cc_audible(std::optional<std::vector<std::pair<double, double>>> r) { cc_audible_ = std::move(r); }
  // Lane i needs its sub-audible (CTCSS + DCS) detectors fed: an FM, non-background, non-Close-Call
  // lane that is open or has a carrier episode in progress. Everything else leaves them idle (reset).
  bool wants_tone(int i) const;

  int audible() const { return audible_; }
  float gate() const { return gate_; }   // 1 = speaker open, 0 = closed (loudness is the AGC's job)
  bool monitor() const { return monitor_; }
  const LaneState& lane(int i) const { return lanes_[i]; }
  int lanes() const { return (int)lanes_.size(); }
  std::vector<double> assigned_freqs() const;
  nlohmann::json power_levels(const std::vector<LaneReading>& r) const;
  nlohmann::json noise_levels(const std::vector<LaneReading>& r) const;

 private:
  std::optional<std::vector<std::pair<double, double>>> cc_audible_;   // null = every CC hit audible
  void assign(int i, const ChannelCmd& c);
  void park(int i) { end_tx(i); lanes_[i] = LaneState{}; }
  // End lane i's carrier episode (if any) and emit its txstat, BEFORE the lane's id can change.
  // Rejected (never-opened) episodes shorter than OPEN_POLLS are dropped as noise blips.
  void end_tx(int i);
  void set_audible(int i);
  // The lane's configured tone/code is present in this reading (true for an unsquelched lane).
  static bool sub_match(const LaneState& L, const LaneReading& r);
  int next_open() const;
  void flush_rf(LaneState& L);

  Params p_;
  Emit emit_;
  std::vector<LaneState> lanes_;
  // Skip holdoffs by channel id. A lane's skip_until dies with the lane when a hop reassigns the
  // slot, so the admin's "Pause 30 min" lasted one rotation; assign() restores it from here.
  // Cleared only by a helper restart (hardware-scanner temp-lockout semantics).
  std::unordered_map<std::string, double> skip_until_by_id_;
  std::vector<TxEpisode> tx_;   // parallel to lanes_
  int audible_ = -1;
  float gate_ = 0;
  bool monitor_ = false;
};
}  // namespace kc

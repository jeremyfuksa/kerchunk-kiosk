// stdin commands / stdout events between Node (WidebandEngine.ts) and kerchunk-dsp.
// Shapes match wideband_helper.py exactly.
#pragma once
#include <nlohmann/json.hpp>
#include <optional>
#include <string>
#include <utility>
#include <variant>
#include <vector>

#include "constants.hpp"
#include "dcs.hpp"

namespace kc {
struct ChannelCmd {
  std::string id;
  double freq_hz = 0;
  bool priority = false;
  std::string mode = "nfm";
  bool audible = true;
  bool background = false;
  std::optional<double> ctcss_hz;           // CTCSS tone squelch: open only on this tone (FM, non-background)
  std::optional<DcsCode> dcs;               // DCS squelch ("dcs":"023N"): open only on this code; never with ctcss_hz
  std::optional<double> open_db, hang_ms;   // quietDb is parsed and ignored (decision C: GR scale);
                                            // a legacy levelDb is ignored too (speaker AGC replaced it)
  bool carrier_hold = false;                // once open, only the carrier mutes or closes it; opening still needs quieting
};
struct TuneCmd {
  double center_hz = 0;
  std::vector<ChannelCmd> channels;
  bool monitor = false;
  bool close_call = false;
  double close_call_db = CC_DB_DEFAULT;
  std::vector<double> known_hz;
  // Close Call speaker gate (spec 2026-10-13): inclusive [lo, hi] Hz ranges whose CC hits may
  // speak. nullopt (field absent) = every CC hit audible, as before.
  std::optional<std::vector<std::pair<double, double>>> cc_audible_hz;
};
struct KnownCmd { std::vector<double> known_hz; };
struct SkipCmd { double holdoff_s = SKIP_HOLDOFF_S; };
struct AlertUnmuteCmd { std::string id; double hold_s = 30.0; };
struct QuitCmd {};
// Hand the sound card to another player (AirPlay) and take it back: on=false closes the ALSA device,
// on=true reopens it. Demodulation, events and the tee carry on either way; only the card is let go.
struct SpeakerCmd { bool on = true; };
using Command = std::variant<TuneCmd, KnownCmd, SkipCmd, AlertUnmuteCmd, QuitCmd, SpeakerCmd>;

// nullopt + err on malformed JSON, unknown cmd, or wrong field types. Never throws.
std::optional<Command> parse_command(const std::string& line, std::string& err);
nlohmann::json num(double v);
double round1(double v);
std::string to_line(const nlohmann::json& ev);
}  // namespace kc

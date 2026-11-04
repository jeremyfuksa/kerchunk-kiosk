#include "scanner.hpp"

#include <algorithm>
#include <cmath>
#include <iterator>
#include <stdexcept>
#include <string>

namespace kc {
using nlohmann::json;

Scanner::Scanner(Params p, Emit emit, int lanes) : p_(p), emit_(std::move(emit)) {
  if (lanes < 1 || lanes > MAX_LANES)
    throw std::invalid_argument("Scanner: lanes " + std::to_string(lanes) + " outside [1, " + std::to_string(MAX_LANES) + "]");
  lanes_.resize(lanes);
  tx_.resize(lanes);
  for (auto& T : tx_) { T.quiet.reserve(TX_MAX_SAMPLES); T.above.reserve(TX_MAX_SAMPLES); }
}

namespace {
// Nearest-rank quantile of an already-sorted, non-empty buffer.
double quantile(const std::vector<float>& s, double q) {
  return s[(size_t)std::lround(q * (double)(s.size() - 1))];
}
}  // namespace

void Scanner::end_tx(int i) {
  TxEpisode& T = tx_[i];
  if (!T.active) return;
  const LaneState& L = lanes_[i];
  if (!L.parked() && (T.opened || T.polls >= OPEN_POLLS)) {
    json e = {{"ev", "txstat"}, {"id", L.id}, {"mode", demod_name(L.demod)}, {"opened", T.opened}, {"polls", T.polls}};
    if (!T.quiet.empty()) {
      std::sort(T.quiet.begin(), T.quiet.end());
      e["quietP10"] = round1(quantile(T.quiet, 0.1));
      e["quietP50"] = round1(quantile(T.quiet, 0.5));
      e["quietP90"] = round1(quantile(T.quiet, 0.9));
    }
    if (!T.above.empty()) {
      std::sort(T.above.begin(), T.above.end());
      e["aboveFloorP50"] = round1(quantile(T.above, 0.5));
    }
    if (T.disc_n > 0) e["offsetHz"] = round1(T.disc_sum / T.disc_n * FM_MAX_DEV_HZ);
    emit_(e);
  }
  T.active = T.opened = false;
  T.polls = 0;
  T.quiet.clear();   // clear() keeps the reserved capacity
  T.above.clear();
  T.disc_sum = 0;
  T.disc_n = 0;
}

void Scanner::assign(int i, const ChannelCmd& c) {
  LaneState L;
  L.id = c.id;
  L.freq_hz = c.freq_hz;
  L.priority = c.priority;
  L.demod = demod_for(c.mode);
  L.allow_audio = L.audible_cfg = c.audible;
  L.background = c.background;
  L.open_db = c.open_db;
  L.hang_ms = c.hang_ms;
  L.carrier_hold = c.carrier_hold;
  if (L.demod == Demod::Fm && !L.background) {   // sub-audible squelch is an FM thing; SAME never gates
    if (c.dcs) L.dcs = dcs_canonical(*c.dcs);
    else L.ctcss_hz = c.ctcss_hz;
  }
  if (auto it = skip_until_by_id_.find(c.id); it != skip_until_by_id_.end()) L.skip_until = it->second;
  L.warmup_polls = (int)WARMUP_MS / POLL_MS;
  // Only parked slots are (re)assigned, and park() already ended their episode; drop any
  // leftover rather than attribute it to the new id.
  TxEpisode& T = tx_[i];
  T.active = T.opened = false;
  T.polls = 0;
  T.quiet.clear();
  T.above.clear();
  T.disc_sum = 0;
  T.disc_n = 0;
  lanes_[i] = std::move(L);
}

void Scanner::tune(double center_hz, std::vector<ChannelCmd> channels, bool monitor) {
  // Carrier episodes are cut by the retune: emit them now, under their old ids, before any slot is
  // reassigned (Node resolves a txstat id against its whole channel config, not the new group).
  for (int i = 0; i < (int)lanes_.size(); i++) end_tx(i);
  // Close every open lane BEFORE the tuned ack: an open already in flight must not leave a stale
  // id in Node's open set with no close ever following (the scanner would park forever).
  for (auto& L : lanes_)
    if (!L.parked() && L.open) emit_({{"ev", "close"}, {"id", L.id}});
  const int n = (int)lanes_.size();
  // Split before truncating: the background (SAME) channel keeps the last slot even when the
  // group overflows, wherever it sits in the list. Extras beyond the slot count are dropped.
  std::vector<ChannelCmd> bgs, regs;
  for (auto& c : channels) (c.background ? bgs : regs).push_back(c);
  const int reg_slots = bgs.empty() ? n : n - 1;   // the SAME slot is spoken for
  if ((int)regs.size() > reg_slots || bgs.size() > 1) {
    emit_({{"ev", "log"}, {"msg", "group truncated to " + std::to_string(n) + " channels"}});
    if ((int)regs.size() > reg_slots) regs.resize(reg_slots);
  }
  monitor_ = monitor;
  set_audible(-1);
  for (int i = 0; i < n; i++) {
    const ChannelCmd* c = nullptr;
    if (i == n - 1 && !bgs.empty()) c = &bgs[0];
    else if (i < (int)regs.size()) c = &regs[i];
    if (c) assign(i, *c); else park(i);
  }
  emit_({{"ev", "tuned"}, {"centerHz", num(center_hz)}});
  if (monitor) {
    // Weather-only: the operator chose this channel; hold it open and audible with no squelch.
    for (int i = 0; i < n; i++) {
      if (lanes_[i].parked()) continue;
      LaneState& L = lanes_[i];
      L.open = L.carrier = L.quiet = true;
      emit_({{"ev", "open"}, {"id", L.id}, {"db", 0}});
      set_audible(i);
      gate_ = 1.f;
      break;
    }
  }
}

void Scanner::set_audible(int i) {
  if (audible_ == i) return;
  audible_ = i;
  // Gate follows carrier, not just audibility: an open lane riding its hang time must not blast noise.
  gate_ = (i >= 0 && lanes_[i].carrier && lanes_[i].tone_ok) ? 1.f : 0.f;
  if (i >= 0) emit_({{"ev", "audible"}, {"id", lanes_[i].id}});
  else emit_({{"ev", "audible"}, {"id", nullptr}});
}

int Scanner::next_open() const {
  int best = -1;
  for (int i = 0; i < (int)lanes_.size(); i++) {
    const LaneState& L = lanes_[i];
    if (!L.parked() && L.open && L.allow_audio) {
      if (L.priority) return i;
      if (best < 0) best = i;
    }
  }
  return best;
}

void Scanner::flush_rf(LaneState& L) {
  const int n = (int)L.rf.size();
  if (n >= RF_MIN_SAMPLES && L.id.rfind("cc_", 0) != 0) {
    std::vector<float> s = L.rf;
    std::nth_element(s.begin(), s.begin() + n / 2, s.end());
    emit_({{"ev", "rf"}, {"id", L.id}, {"db", round1(s[n / 2])}, {"n", n}});
  }
  L.rf.clear();
}

void Scanner::poll(double now, const std::vector<LaneReading>& r) {
  if (monitor_) return;
  if (r.size() != lanes_.size()) return;   // malformed reading vector: skip this poll, don't crash
  const int n = (int)lanes_.size();
  std::vector<std::optional<double>> rd(n);
  for (int i = 0; i < n; i++) {
    LaneState& L = lanes_[i];
    if (L.parked()) continue;
    const double db = r[i].slow_db;
    if (L.warmup_polls > 0) {
      if (--L.warmup_polls == 0) L.floor_db = db;   // first trusted reading seeds the floor
      continue;
    }
    rd[i] = db;
    if (!L.floor_db) L.floor_db = db;
    else if (!L.open) *L.floor_db += (db > *L.floor_db ? FLOOR_ALPHA_UP : FLOOR_ALPHA_DOWN) * (db - *L.floor_db);
  }
  // Shared floor: the quietest wide lane. An SSB lane meters a ~2.5 kHz sideband (~8 dB under a
  // 16 kHz lane's noise), so it uses only its own floor and stays out of this minimum -- or every
  // AM/FM lane's threshold would drop with it.
  std::optional<double> floor;
  for (const auto& L : lanes_)
    if (!L.parked() && L.floor_db && !is_ssb(L.demod)) floor = floor ? std::min(*floor, *L.floor_db) : *L.floor_db;

  for (int i = 0; i < n; i++) {
    LaneState& L = lanes_[i];
    if (L.parked() || !rd[i] || L.background) continue;
    const bool ssb = is_ssb(L.demod);
    const std::optional<double> base = ssb ? L.floor_db : floor;
    if (!base) continue;
    const double open_db = L.open_db.value_or(p_.open_db);
    const double quiet_db = p_.quiet_db;   // decision C: per-channel (GR-scale) quietDb ignored
    const double hang_s = L.hang_ms.value_or(p_.hang_ms) / 1000.0;
    if (L.alert_until >= 0 && now >= L.alert_until) {
      L.alert_until = -1;
      L.allow_audio = L.audible_cfg;
      if (!L.allow_audio && audible_ == i) {
        gate_ = 0;
        set_audible(next_open());
      }
    }
    const double db = *rd[i];
    if (L.open && (int)L.rf.size() < RF_MAX_SAMPLES) L.rf.push_back((float)db);

    // Squelch-calibration episode tracking (observes only; the decisions below never read tx_).
    {
      TxEpisode& T = tx_[i];
      if (!T.active) {
        if (db > *base + open_db && now >= L.skip_until) { T.active = true; T.opened = L.open; }
      } else if (db < *base + open_db - CLOSE_HYST_DB) {
        end_tx(i);
      }
      if (T.active) {
        T.polls++;
        if ((int)T.above.size() < TX_MAX_SAMPLES) T.above.push_back((float)(db - *base));
        if (r[i].quiet_ready && (int)T.quiet.size() < TX_MAX_SAMPLES) T.quiet.push_back(r[i].quiet_db);
        if (L.open && L.quiet && !ssb) { T.disc_sum += r[i].disc_mean; T.disc_n++; }
      }
    }

    // Sub-audible squelch (CTCSS or DCS): a squelched channel needs its tone/code to open, and mutes
    // (like losing quieting) once it has been gone the loss time. tone_seen only counts within the
    // current episode/open.
    if (!L.open && !tx_[i].active) L.tone_seen = -1;
    if (L.sub_gated()) {
      if (sub_match(L, r[i])) L.tone_seen = now;
      const double loss_ms = L.dcs ? DCS_LOSS_MS : CTCSS_LOSS_MS;
      L.tone_ok = L.tone_seen >= 0 && now - L.tone_seen <= loss_ms / 1000.0;
    }

    const double gate_thresh = *base + open_db - CLOSE_HYST_DB;
    const double fast = r[i].fast_db;
    L.carrier = L.carrier ? fast > gate_thresh - GATE_HYST_DB / 2 : fast > gate_thresh + GATE_HYST_DB / 2;
    // SSB has no carrier to hold the gate through a syllable gap: hold it SSB_GATE_HOLD_MS past the
    // last poll that was really above threshold (the lane's hang still decides the close).
    if (ssb) {
      if (L.carrier) L.carrier_seen = now;
      else if (L.carrier_seen >= 0 && now - L.carrier_seen <= SSB_GATE_HOLD_MS / 1000.0) L.carrier = true;
    }
    if (ssb) L.quiet = true;   // SSB has no carrier to quiet the discriminator: energy-only squelch
    else if (!r[i].quiet_ready) L.quiet = false;
    else L.quiet = L.quiet ? r[i].quiet_db < quiet_db + QUIET_HYST_DB / 2 : r[i].quiet_db < quiet_db - QUIET_HYST_DB / 2;
    const bool quiet_enough = L.quiet || (L.open && L.carrier_hold);
    if (audible_ == i) gate_ = L.carrier && quiet_enough && L.tone_ok ? 1.f : 0.f;

    if (!L.open) {
      if (db > *base + open_db && L.quiet && L.tone_ok && now >= L.skip_until) {
        if (++L.above >= OPEN_POLLS) {
          L.open = true;
          L.below_since = -1;
          L.tone_reported = false;
          tx_[i].opened = true;   // db > floor+open_db here, so the episode is active
          emit_({{"ev", "open"}, {"id", L.id}, {"db", round1(db)}});
          if (!L.allow_audio) {
            // see-only: report, never speak
          } else if (audible_ < 0) {
            set_audible(i);
          } else if (L.priority && !lanes_[audible_].priority) {
            set_audible(i);
          }
        }
      } else {
        L.above = 0;
      }
    } else if (db < *base + open_db - CLOSE_HYST_DB || !quiet_enough) {
      // Close on carrier drop OR lost quieting: a carrier with no quieting (an AM signal on an FM
      // lane, data, a stuck carrier) is not a transmission to hold for -- it parked the scanner
      // until the max-hold cap (txstats, 2026-09-26). A fade shorter than the hang doesn't close.
      if (L.below_since < 0) L.below_since = now;
      else if (now - L.below_since >= hang_s) {
        L.open = false;
        L.above = 0;
        L.below_since = -1;
        flush_rf(L);
        emit_({{"ev", "close"}, {"id", L.id}});
        if (audible_ == i) set_audible(next_open());
        if (L.id.rfind("cc_", 0) == 0) park(i);   // discovery over: free the slot
      }
    } else {
      L.below_since = -1;
    }
    // Tone report: once per open, the first stable CTCSS tone or DCS code an open FM lane hears
    // (squelched or not).
    if (L.open && !L.tone_reported && (r[i].tone || r[i].dcs) && wants_tone(i)) {
      L.tone_reported = true;
      json e = {{"ev", "tone"}, {"id", L.id}};
      if (r[i].tone) e["ctcssHz"] = round1(*r[i].tone);
      if (r[i].dcs) e["dcs"] = dcs_format(*r[i].dcs);
      emit_(e);
    }
  }
}

bool Scanner::sub_match(const LaneState& L, const LaneReading& r) {
  if (L.dcs) return r.dcs && *r.dcs == *L.dcs;   // both canonical
  if (L.ctcss_hz) return r.tone && std::fabs(*r.tone - *L.ctcss_hz) <= CTCSS_MATCH_HZ;
  return true;
}

bool Scanner::wants_tone(int i) const {
  const LaneState& L = lanes_[i];
  return !monitor_ && !L.parked() && L.demod == Demod::Fm && !L.background && L.id.rfind("cc_", 0) != 0 &&
         (L.open || tx_[i].active);
}

long long Scanner::skip(double holdoff_s, double now) {
  const int i = audible_;
  if (i < 0) return 0;
  LaneState& L = lanes_[i];
  const std::string id = L.id;
  end_tx(i);   // the skip ends the episode (and its holdoff keeps a new one from starting)
  L.open = false;
  L.above = 0;
  L.below_since = -1;
  flush_rf(L);
  emit_({{"ev", "close"}, {"id", id}});
  set_audible(next_open());
  if (id.rfind("cc_", 0) == 0) {
    park(i);
    try { return std::stoll(id.substr(3)); } catch (...) { return 0; }
  }
  L.skip_until = now + holdoff_s;
  for (auto it = skip_until_by_id_.begin(); it != skip_until_by_id_.end();)   // drop expired
    it = it->second <= now ? skip_until_by_id_.erase(it) : std::next(it);
  skip_until_by_id_[id] = L.skip_until;
  return 0;
}

void Scanner::alert_unmute(const std::string& id, double hold_s, double now) {
  for (int i = 0; i < (int)lanes_.size(); i++) {
    LaneState& L = lanes_[i];
    if (L.parked() || L.id != id) continue;
    L.allow_audio = true;
    L.alert_until = now + hold_s;
    if (L.open && audible_ != i) set_audible(i);
    break;
  }
}

int Scanner::assign_cc(long long freq_hz) {
  for (int i = 0; i < (int)lanes_.size(); i++) {
    if (!lanes_[i].parked()) continue;
    ChannelCmd c;
    c.id = "cc_" + std::to_string(freq_hz);
    c.freq_hz = (double)freq_hz;
    c.priority = true;   // a live Close Call hit preempts
    // Airband is AM: an FM lane there never quiets, so the hit would be muted yet hold the lane.
    if (freq_hz >= AIRBAND_LO_HZ && freq_hz <= AIRBAND_HI_HZ) c.mode = "am";
    // Silent family (spec 2026-10-13): the hit still opens, logs and parks, but never speaks or
    // pre-empts the audible lanes.
    if (cc_audible_) {
      bool ok = false;
      for (const auto& [lo, hi] : *cc_audible_) if ((double)freq_hz >= lo && (double)freq_hz <= hi) { ok = true; break; }
      if (!ok) { c.audible = false; c.priority = false; }
    }
    assign(i, c);
    return i;
  }
  return -1;
}

std::vector<double> Scanner::assigned_freqs() const {
  std::vector<double> out;
  for (const auto& L : lanes_) if (!L.parked()) out.push_back(L.freq_hz);
  return out;
}

json Scanner::power_levels(const std::vector<LaneReading>& r) const {
  json o = json::object();
  for (int i = 0; i < (int)lanes_.size(); i++) if (!lanes_[i].parked()) o[lanes_[i].id] = round1(r[i].slow_db);
  return o;
}

json Scanner::noise_levels(const std::vector<LaneReading>& r) const {
  json o = json::object();
  for (int i = 0; i < (int)lanes_.size(); i++) if (!lanes_[i].parked()) o[lanes_[i].id] = round1(r[i].quiet_db);
  return o;
}
}  // namespace kc

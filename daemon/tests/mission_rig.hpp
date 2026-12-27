// A test rig for boat::Mission: a fake clock, a fake serial write that records every MAVLink message the core
// sends, optional failure injection, and a SimVehicle (the daemon's own simulated Pixhawk, --sim) on the other end.
// Add a scenario by making a Rig, calling rig.connect(), driving rig.controller(...) / rig.run(ms), and reading
// rig.sent(). Nothing here opens a serial port or touches SDL.
#pragma once
#include <cstdint>
#include <string>
#include <vector>

#include "core/mission.hpp"
#include "platform/sim_vehicle.hpp"

namespace rig {

struct Sent { uint32_t msgid = 0; uint32_t atMs = 0; mavlink_message_t msg{}; };

class Rig {
 public:
  Rig() : sim([this] { return now; }), mission(makeIO()) {}

  uint32_t now = 100000;          // fake monotonic clock, ms
  bool linkUp = false;
  bool failWrites = false;        // make the next writes fail (a dead radio)
  bool simAttached = true;        // route writes to the simulated Pixhawk and its telemetry back
  platform::SimVehicle sim;
  boat::Mission mission;
  std::vector<Sent> log;          // every message written, in order

  // ---- driving -------------------------------------------------------------------------------
  /** Opens the (simulated) port, as the daemon's openLink does. */
  void openLink() { mission.onLinkOpening(); linkUp = true; mission.onLinkOpened("Simulated boat", 57600); }
  /** Advances the clock in 2 ms steps (the daemon's loop period): sim telemetry in, controller in, tick. */
  void run(uint32_t ms) {
    for (uint32_t t = 0; t < ms; t += 2) {
      now += 2;
      if (simAttached && linkUp) { const auto bytes = sim.poll(); if (!bytes.empty()) mission.onBytes(bytes.data(), bytes.size()); }
      mission.onController(pad);
      mission.tick();
    }
  }
  /** Link open and the first heartbeat seen, with the startup chatter (streams, parameter list) cleared from `log`. */
  void connect(uint32_t settleMs = 700) { openLink(); run(settleMs); log.clear(); }
  /**
   * Plugs in a controller with neutral sticks. By default it then lets the safety windows pass (the 1 s in which A is
   * ignored and the 300 ms of rest before output may start) and clears `log`; pass false to look at the first sample.
   */
  void plug(bool settle = true) {
    pad = boat::Controller{}; pad.connected = true; mission.onController(pad);
    if (settle) { run(boat::PAD_WAKE_IGNORE_MS + 500); log.clear(); }
  }
  void unplug() { pad = boat::Controller{}; mission.onController(pad); }
  boat::Controller pad;           // the current controller sample; run() feeds it to the core every step

  /** Feeds raw frames to the core as if the Pixhawk had sent them. */
  void feed(const mavlink_message_t& m) { uint8_t buf[MAVLINK_MAX_PACKET_LEN]; const uint16_t n = mavlink_msg_to_send_buffer(buf, &m); mission.onBytes(buf, n); }

  // ---- inspecting what the ground station sent ------------------------------------------------
  std::vector<Sent> take() { std::vector<Sent> out; out.swap(log); return out; }
  static std::vector<Sent> only(const std::vector<Sent>& v, uint32_t id) { std::vector<Sent> out; for (const Sent& s : v) if (s.msgid == id) out.push_back(s); return out; }
  /** RC override channels 1..8 of one recorded message. */
  static std::vector<int> channels(const Sent& s) {
    mavlink_rc_channels_override_t o; mavlink_msg_rc_channels_override_decode(&s.msg, &o);
    return {o.chan1_raw, o.chan2_raw, o.chan3_raw, o.chan4_raw, o.chan5_raw, o.chan6_raw, o.chan7_raw, o.chan8_raw};
  }
  /** (command, param1) of every COMMAND_LONG. */
  static std::vector<std::pair<int, float>> commands(const std::vector<Sent>& v) {
    std::vector<std::pair<int, float>> out;
    for (const Sent& s : only(v, MAVLINK_MSG_ID_COMMAND_LONG)) { mavlink_command_long_t c; mavlink_msg_command_long_decode(&s.msg, &c); out.push_back({c.command, c.param1}); }
    return out;
  }
  static mavlink_command_long_t commandAt(const std::vector<Sent>& v, size_t i) { mavlink_command_long_t c{}; mavlink_msg_command_long_decode(&only(v, MAVLINK_MSG_ID_COMMAND_LONG).at(i).msg, &c); return c; }
  bool logged(const std::string& needle) const { for (const auto& l : mission.logs()) if (l.text.find(needle) != std::string::npos) return true; return false; }

 private:
  boat::MissionIO makeIO() {
    boat::MissionIO io;
    io.nowMs = [this] { return now; };
    io.clockString = [] { return std::string("12:00:00 PM"); };
    io.linkConnected = [this] { return linkUp; };
    io.write = [this](const uint8_t* data, size_t len) {
      if (!linkUp || failWrites) return false;
      for (size_t i = 0; i < len; i++) {
        if (mavlink_parse_char(MAVLINK_COMM_2, data[i], &rx_, &rxStatus_)) log.push_back({rx_.msgid, now, rx_});
      }
      if (simAttached) sim.onBytes(data, len);
      return true;
    };
    return io;
  }
  mavlink_message_t rx_{};
  mavlink_status_t rxStatus_{};
};

// Pixhawk (system 1, component 1) messages to feed the core.
inline mavlink_message_t heartbeat(bool armed, uint32_t mode = 0) { mavlink_message_t m; mavlink_msg_heartbeat_pack(1, 1, &m, MAV_TYPE_SURFACE_BOAT, MAV_AUTOPILOT_ARDUPILOTMEGA, MAV_MODE_FLAG_CUSTOM_MODE_ENABLED | (armed ? MAV_MODE_FLAG_SAFETY_ARMED : 0), mode, MAV_STATE_ACTIVE); return m; }
inline mavlink_message_t commandAck(uint16_t command, uint8_t result) { mavlink_message_t m; mavlink_msg_command_ack_pack(1, 1, &m, command, result, 0, 0, 0, 0); return m; }

}  // namespace rig

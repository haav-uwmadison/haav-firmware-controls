// Safety rules of the daemon's mission core, driven with a fake serial link, a fake controller and a fake clock.
// No hardware, no network, no threads. Build and run:
//   cmake --build <build-dir> --target mission_safety_test && <build-dir>/mission_safety_test   (or: ctest --test-dir <build-dir>)
#include <cstdio>
#include <cstdlib>
#include <string>
#include <vector>

#include "core/mission.hpp"

using namespace boat;

namespace {

int failures = 0, checks = 0;
#define CHECK(cond) do { checks++; if (!(cond)) { failures++; std::printf("  FAIL %s:%d  %s\n", __FILE__, __LINE__, #cond); } } while (0)

struct Sent { uint32_t id; mavlink_message_t msg; };

struct Rig {
  uint32_t now = 1000;
  bool linkUp = true;
  std::vector<Sent> sent;
  mavlink_message_t rx{};
  mavlink_status_t rxStatus{};
  Mission mission;
  Controller pad;

  Rig() : mission(makeIo()) {
    mission.onLinkOpened("test", 57600);
    heartbeat(false);
    sent.clear();
  }

  MissionIO makeIo() {
    MissionIO io;
    io.write = [this](const uint8_t* data, size_t len) {
      for (size_t i = 0; i < len; i++) if (mavlink_parse_char(MAVLINK_COMM_1, data[i], &rx, &rxStatus)) sent.push_back({rx.msgid, rx});
      return true;
    };
    io.linkConnected = [this] { return linkUp; };
    io.nowMs = [this] { return now; };
    io.clockString = [] { return std::string("0:00:00"); };
    return io;
  }

  void heartbeat(bool armed) {
    mavlink_message_t m; uint8_t buf[MAVLINK_MAX_PACKET_LEN];
    mavlink_msg_heartbeat_pack(1, 1, &m, MAV_TYPE_SURFACE_BOAT, MAV_AUTOPILOT_ARDUPILOTMEGA, armed ? MAV_MODE_FLAG_SAFETY_ARMED : 0, 0, MAV_STATE_ACTIVE);
    mission.onBytes(buf, mavlink_msg_to_send_buffer(buf, &m));
  }
  /** advance the clock, sampling the pad every 2 ms like the daemon's main loop and ticking the mission */
  void run(uint32_t ms) {
    for (uint32_t t = 0; t < ms; t += 2) { now += 2; mission.onController(pad); mission.tick(); }
  }
  void set(const Controller& c) { pad = c; }
  int commands(uint16_t cmd) const { int n = 0; for (const Sent& s : sent) if (s.id == MAVLINK_MSG_ID_COMMAND_LONG && mavlink_msg_command_long_get_command(&s.msg) == cmd) n++; return n; }
  /** the p1 of the last COMMAND_LONG with this command, or -1 */
  float lastParam1(uint16_t cmd) const { float v = -1; for (const Sent& s : sent) if (s.id == MAVLINK_MSG_ID_COMMAND_LONG && mavlink_msg_command_long_get_command(&s.msg) == cmd) v = mavlink_msg_command_long_get_param1(&s.msg); return v; }
  /** RC overrides that carry motor values (not the idle rudder-hold frames) */
  std::vector<mavlink_rc_channels_override_t> overrides() const {
    std::vector<mavlink_rc_channels_override_t> out;
    for (const Sent& s : sent) if (s.id == MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE) { mavlink_rc_channels_override_t o; mavlink_msg_rc_channels_override_decode(&s.msg, &o); if (o.chan1_raw != 0xFFFF) out.push_back(o); }
    return out;
  }
};

Controller connectedPad() { Controller c; c.connected = true; return c; }

/** the pad appears and rests past the wake-up window */
void settle(Rig& r) { r.set(connectedPad()); r.run(1500); r.sent.clear(); }

void testNormalRunIsUnchanged() {
  std::printf("normal run starts from rest and maps the sticks\n");
  Rig r; settle(r);
  r.mission.startOutput();
  CHECK(r.mission.state().sending);
  Controller c = connectedPad(); c.ly = 0.55f; c.rt = 0.5f; r.set(c);
  r.run(1000);
  const auto o = r.overrides();
  CHECK(o.size() >= 19 && o.size() <= 21);
  CHECK(!o.empty() && o.back().chan1_raw == 1625);    // (0.55-0.1)/0.9 = 0.5 of a 250 us span
  CHECK(!o.empty() && o.back().chan6_raw == 1750);
}

void testNeutralGate() {
  std::printf("D9: output cannot start with the sticks held\n");
  Rig r; settle(r);
  Controller c = connectedPad(); c.ly = 1; c.ry = 1; c.rt = 1; r.set(c);
  r.run(2000);
  r.mission.startOutput();
  CHECK(!r.mission.state().sending);
  CHECK(r.overrides().empty());
  CHECK(r.mission.startBlockedReason() != nullptr);

  const char* names[] = {"ly", "ry", "lt", "rt"};
  for (int i = 0; i < 4; i++) {
    r.set(connectedPad()); r.run(400);
    Controller held = connectedPad();
    (i == 0 ? held.ly : i == 1 ? held.ry : i == 2 ? held.lt : held.rt) = 0.2f;
    r.set(held); r.run(10);
    r.mission.startOutput();
    if (r.mission.state().sending) std::printf("  started with %s held\n", names[i]);
    CHECK(!r.mission.state().sending);
  }

  std::printf("D9: 300 ms of rest is required, and the first frame is neutral\n");
  Controller rest = connectedPad(); rest.ly = 0.05f; rest.ry = -0.05f; rest.lt = 0.02f; rest.rt = 0.02f;
  r.set(rest); r.run(280);
  r.mission.startOutput();
  CHECK(!r.mission.state().sending);
  r.run(40);
  CHECK(r.mission.startBlockedReason() == nullptr);
  r.mission.startOutput();
  CHECK(r.mission.state().sending);
  r.run(100);
  const auto o = r.overrides();
  CHECK(!o.empty() && o.front().chan1_raw == 1500 && o.front().chan3_raw == 1500 && o.front().chan6_raw == 1500);
}

void testWakeUpPressNeverArms() {
  std::printf("D10: the wake-up press and a held A never arm\n");
  Rig r;
  Controller c = connectedPad(); c.a = true; r.set(c);
  r.run(5000);                                    // held through the window and long after
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 0 && r.commands(MAV_CMD_DO_SET_MODE) == 0);
  c.a = false; r.set(c); r.run(100);
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
}

void testArmGesture() {
  std::printf("D10: a tap or a short hold never arms; 0.7 s arms once\n");
  Rig r; settle(r);
  Controller a = connectedPad(); a.a = true;
  r.set(a); r.run(60); r.set(connectedPad()); r.run(100);            // tap
  r.set(a); r.run(600); r.set(connectedPad()); r.run(100);          // 600 ms
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
  r.set(a); r.run(720);
  CHECK(r.commands(MAV_CMD_DO_SET_MODE) == 1);
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 1);
  CHECK(r.lastParam1(MAV_CMD_COMPONENT_ARM_DISARM) == 1);
  r.heartbeat(true); r.run(3000);                                    // still holding
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 1);
}

void testWindowRestartsAndDisarm() {
  std::printf("D10: the window restarts when the pad reappears; B is instant inside it and after it\n");
  Rig r; settle(r);
  r.set(Controller{}); r.run(100);                                   // pad unplugged
  Controller back = connectedPad(); back.a = true; r.set(back); r.run(1500);
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 0);

  Rig q;
  q.set(connectedPad()); q.run(200);
  Controller b = connectedPad(); b.b = true; q.set(b); q.run(50); q.set(connectedPad()); q.run(2200);                  // past the window and the 2 s wait for the disarm ACK
  CHECK(q.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 1);                 // B inside the window disarmed at once
  CHECK(q.lastParam1(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
  q.set(b); q.run(10);
  CHECK(q.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 2);                 // and after it
  CHECK(q.lastParam1(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
}

void testBDisarmsOnReconnectWhileArmed() {
  std::printf("D10: pad reconnects while the boat is armed: B disarms at once, A still cannot arm\n");
  Rig r; settle(r);
  r.heartbeat(true);
  r.set(Controller{}); r.run(100);                                       // Bluetooth drop
  Controller a = connectedPad(); a.a = true; r.set(a); r.run(300);       // back, operator still pressing A
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
  Controller b = connectedPad(); b.b = true; r.set(b); r.run(10);
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 1);
  CHECK(r.lastParam1(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
  CHECK(r.commands(MAV_CMD_DO_SET_MODE) == 0);
}

void testControllerLostStillStopsAndDisarms() {
  std::printf("controller lost while sending: neutral then disarm (unchanged)\n");
  Rig r; settle(r);
  r.mission.startOutput();
  r.run(100);
  r.sent.clear();
  r.set(Controller{});
  r.run(100);
  CHECK(!r.mission.state().sending);
  CHECK(!r.overrides().empty() && r.overrides().front().chan1_raw == 1500);
  CHECK(r.commands(MAV_CMD_COMPONENT_ARM_DISARM) == 1 && r.lastParam1(MAV_CMD_COMPONENT_ARM_DISARM) == 0);
}

void testSetServoInterlock() {
  std::printf("D11: set-servo is refused while armed or unknown, allowed when disarmed\n");
  Rig r;
  r.heartbeat(true);
  r.mission.sendCommandLong(MAV_CMD_DO_SET_SERVO, {1, 2000});
  CHECK(r.commands(MAV_CMD_DO_SET_SERVO) == 0);
  r.heartbeat(false);
  r.mission.sendCommandLong(MAV_CMD_DO_SET_SERVO, {1, 2000});
  CHECK(r.commands(MAV_CMD_DO_SET_SERVO) == 1);
  r.mission.sendCommandLong(MAV_CMD_SET_MESSAGE_INTERVAL, {30, 100000});     // everything else passes through unchanged
  CHECK(r.commands(MAV_CMD_SET_MESSAGE_INTERVAL) == 1);

  Rig u;                                                                      // never saw a heartbeat: armed state unknown
  u.mission.onLinkClosed(""); u.mission.onLinkOpened("test", 57600);
  u.mission.sendCommandLong(MAV_CMD_DO_SET_SERVO, {1, 2000});
  CHECK(u.commands(MAV_CMD_DO_SET_SERVO) == 0);
}

}  // namespace

int main() {
  testNormalRunIsUnchanged();
  testNeutralGate();
  testWakeUpPressNeverArms();
  testArmGesture();
  testWindowRestartsAndDisarm();
  testBDisarmsOnReconnectWhileArmed();
  testControllerLostStillStopsAndDisarms();
  testSetServoInterlock();
  std::printf("%d checks, %d failed\n", checks, failures);
  return failures == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}

// Tests for core/mission.cpp: link phases, the 20 Hz control loop, arming with ACK tracking, the failsafe table,
// the controller buttons, telemetry and parameters. The core is driven through its injected I/O with a fake clock
// and the daemon's simulated Pixhawk; these mirror web-control/tests/mission-controller.test.ts because both
// controllers must behave the same.
//
// KNOWN_GAP cases assert the safe behaviour that the engineering review (F8) found missing; F4 and F5 were fixed by PR #14 and are covered by mission_safety_test. They fail
// today by design and do not fail the run; when the fix lands, change KNOWN_GAP to TEST.
#include <cstring>

#include "mission_rig.hpp"
#include "test_util.hpp"

using namespace boat;
using rig::Rig;

namespace {
constexpr int IGNORE = 0xFFFF;
const std::vector<int> NEUTRAL = {1500, IGNORE, 1500, IGNORE, IGNORE, 1500, IGNORE, IGNORE};
bool isMotorFrame(const rig::Sent& s) { return Rig::channels(s)[0] != IGNORE; }
int countMotorFrames(const std::vector<rig::Sent>& v) { int n = 0; for (const auto& s : Rig::only(v, MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE)) if (isMotorFrame(s)) n++; return n; }
}  // namespace

// ---- link phases ----------------------------------------------------------------------------------

TEST("opening the link: connecting, then waiting for a heartbeat") {
  Rig r;
  r.mission.onLinkOpening();
  CHECK(r.mission.state().connecting); CHECK(r.mission.state().linkPhase == LinkPhase::Opening);
  r.linkUp = true; r.mission.onLinkOpened("Simulated boat", 57600);
  CHECK(r.mission.state().connected); CHECK(!r.mission.state().connecting); CHECK(r.mission.state().linkPhase == LinkPhase::Waiting);
  CHECK_EQ(r.mission.state().portLabel, std::string("Simulated boat"));
  r.mission.onLinkFailed("busy");
  CHECK(r.mission.state().linkPhase == LinkPhase::Failed); CHECK(r.logged("Connect failed: busy"));
}

TEST("a silent port becomes NoData after 3 s; bytes without frames become NoFrames") {
  Rig r; r.simAttached = false;
  r.openLink();
  r.run(2000); CHECK(r.mission.state().linkPhase == LinkPhase::Waiting);
  r.run(1500); CHECK(r.mission.state().linkPhase == LinkPhase::NoData);
  const uint8_t junk[] = {1, 2, 3, 4};
  r.mission.onBytes(junk, sizeof junk);
  r.run(600);
  CHECK_EQ(r.mission.state().bytesIn, 4u); CHECK(r.mission.state().linkPhase == LinkPhase::NoFrames);
  CHECK(r.logged("First bytes from the port (4)"));
}

TEST("first heartbeat: telemetry decoded, phase Heartbeat, streams and parameter list requested once") {
  Rig r; r.openLink();
  r.run(700);
  CHECK(r.mission.state().linkPhase == LinkPhase::Heartbeat);
  CHECK_EQ(r.mission.state().telemetry.vehicle, std::string("Surface boat"));
  CHECK_EQ(r.mission.state().telemetry.armed, 0);
  const auto sent = r.take();
  const auto cmds = Rig::only(sent, MAVLINK_MSG_ID_COMMAND_LONG);
  int intervals = 0;
  const uint16_t expectIds[] = {MAVLINK_MSG_ID_ATTITUDE, MAVLINK_MSG_ID_GLOBAL_POSITION_INT, MAVLINK_MSG_ID_GPS_RAW_INT, MAVLINK_MSG_ID_SYS_STATUS};
  const float expectUs[] = {100000, 200000, 500000, 500000};
  for (size_t i = 0; i < cmds.size(); i++) {
    mavlink_command_long_t c = Rig::commandAt(sent, i);
    if (c.command != MAV_CMD_SET_MESSAGE_INTERVAL) continue;
    CHECK_EQ(static_cast<int>(c.param1), static_cast<int>(expectIds[intervals])); CHECK_EQ(c.param2, expectUs[intervals]);
    intervals++;
  }
  CHECK_EQ(intervals, 4);
  CHECK_EQ(Rig::only(sent, MAVLINK_MSG_ID_PARAM_REQUEST_LIST).size(), 1u);
  r.run(2500);
  CHECK_EQ(Rig::only(r.take(), MAVLINK_MSG_ID_PARAM_REQUEST_LIST).size(), 0u);   // later heartbeats do not re-request
}

TEST("heartbeat lost for more than 3 s: phase Lost with the age; recovers when it returns") {
  Rig r; r.connect();
  r.simAttached = false;                                   // the Pixhawk goes quiet
  r.run(4500);
  CHECK(r.mission.state().linkPhase == LinkPhase::Lost); CHECK(r.mission.state().lostSeconds >= 4); CHECK(r.logged("Heartbeat lost"));
  r.feed(rig::heartbeat(false)); r.run(600);
  CHECK(r.mission.state().linkPhase == LinkPhase::Heartbeat); CHECK(r.logged("Heartbeat back after"));
}

TEST("user disconnect and a pulled cable end in Disconnected and PortLost with a log line") {
  Rig r; r.connect();
  r.linkUp = false; r.mission.onLinkClosed("");
  CHECK(!r.mission.state().connected); CHECK(r.mission.state().linkPhase == LinkPhase::Disconnected); CHECK(r.logged("Disconnected"));
  Rig r2; r2.connect();
  r2.linkUp = false; r2.mission.onLinkClosed("device unplugged");
  CHECK(r2.mission.state().linkPhase == LinkPhase::PortLost); CHECK(r2.logged("Serial link lost: device unplugged"));
}

// ---- parameters -----------------------------------------------------------------------------------

TEST("parameter list loads from the simulated Pixhawk, including the one frame it drops (gap retry by index)") {
  Rig r; r.openLink();
  r.run(8000);
  CHECK(!r.mission.params().loading);
  CHECK(r.mission.params().count > 40);
  CHECK_EQ(static_cast<int>(r.mission.params().byName.size()), r.mission.params().count);
  CHECK(r.logged(" parameters loaded"));
  CHECK_EQ(r.mission.params().byName.at("FS_ACTION").value, 2.0f);
  CHECK_EQ(r.mission.params().byName.at("RC_OVERRIDE_TIME").value, 1.0f);
}

TEST("setParam writes PARAM_SET with the table's type and the echo updates the table; refreshParams clears and re-requests") {
  Rig r; r.openLink(); r.run(8000); r.log.clear();
  r.mission.setParam("FS_ACTION", 1);
  r.run(300);
  CHECK_EQ(r.mission.params().byName.at("FS_ACTION").value, 1.0f);
  const auto sets = Rig::only(r.take(), MAVLINK_MSG_ID_PARAM_SET);
  CHECK_EQ(sets.size(), 1u);
  mavlink_param_set_t p; mavlink_msg_param_set_decode(&sets[0].msg, &p);
  CHECK_EQ(std::string(p.param_id), std::string("FS_ACTION")); CHECK_EQ(static_cast<int>(p.param_type), 2);
  bool cleared = false; r.mission.onParamsCleared = [&](bool) { cleared = true; };
  r.mission.refreshParams();
  CHECK(cleared); CHECK(r.mission.params().loading); CHECK_EQ(Rig::only(r.take(), MAVLINK_MSG_ID_PARAM_REQUEST_LIST).size(), 1u);
}

TEST("parameter watchdog gives up after 6 tries when the Pixhawk never answers") {
  Rig r; r.simAttached = false; r.openLink();
  r.feed(rig::heartbeat(false));                           // heartbeat arrives, then nothing else
  r.run(15000);
  CHECK(!r.mission.params().loading); CHECK(r.logged("Parameters never arrived; press Refresh"));
}

TEST("commands that need the link are ignored while disconnected") {
  Rig r;
  r.mission.setParam("FS_ACTION", 1); r.mission.sendCommandLong(183, {1, 1500}); r.mission.refreshParams();
  CHECK_EQ(r.log.size(), 0u);
}

// ---- output ---------------------------------------------------------------------------------------

TEST("startOutput is refused without a link and without a controller, with a log line saying why") {
  Rig r;
  r.mission.startOutput(); CHECK(!r.mission.state().sending); CHECK(r.logged("Connect to the Pixhawk before enabling"));
  r.connect();
  r.mission.startOutput(); CHECK(!r.mission.state().sending); CHECK(r.logged("Controller not detected"));
}

TEST("startBlockedReason follows link and controller state") {
  Rig r;
  CHECK_EQ(std::string(r.mission.startBlockedReason()), std::string("Connect to the Pixhawk first"));
  r.connect();
  CHECK_EQ(std::string(r.mission.startBlockedReason()), std::string("Press any button on the Xbox controller first"));
  r.plug(false);
  CHECK_EQ(std::string(r.mission.startBlockedReason()), std::string("Center the sticks and release the triggers first"));
  r.run(400);                                                // sticks have rested for 300 ms
  CHECK(r.mission.startBlockedReason() == nullptr);
}

TEST("startOutput begins sending, clears the banner; a second call changes nothing") {
  Rig r; r.connect(); r.plug();
  r.mission.startOutput();
  CHECK(r.mission.state().sending); CHECK(r.mission.state().outputPhase == OutputPhase::Sending); CHECK(r.mission.state().banner.empty());
  const size_t logs = r.mission.logs().size();
  r.mission.startOutput();
  CHECK_EQ(r.mission.logs().size(), logs);
}

TEST("run loop: 20 override frames per second and one GCS heartbeat per second") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput(); r.log.clear();
  r.run(1000);
  CHECK_EQ(r.mission.state().overridesSent, 20u); CHECK_EQ(r.mission.state().heartbeatsSent, 1u);
  auto sent = r.take();
  CHECK_EQ(countMotorFrames(sent), 20);
  r.run(1000);
  CHECK_EQ(r.mission.state().overridesSent, 40u); CHECK_EQ(r.mission.state().heartbeatsSent, 2u);
  int gcsHeartbeats = 0;
  for (const auto& s : Rig::only(r.take(), MAVLINK_MSG_ID_HEARTBEAT)) { mavlink_heartbeat_t hb; mavlink_msg_heartbeat_decode(&s.msg, &hb); if (hb.type == MAV_TYPE_GCS) gcsHeartbeats++; }
  CHECK_EQ(gcsHeartbeats, 1);
}

TEST("run loop: sticks map to RC1/RC3, triggers to RC6, with the default +-250 us motor limit") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput();
  r.pad.ly = 1; r.pad.ry = -1; r.pad.rt = 1;
  r.run(100);
  const auto frames = Rig::only(r.take(), MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE);
  CHECK((Rig::channels(frames.back()) == std::vector<int>{1750, IGNORE, 1250, IGNORE, IGNORE, 2000, IGNORE, IGNORE}));
  CHECK_EQ(r.mission.state().pwm.left, 1750); CHECK_EQ(r.mission.state().pwm.right, 1250); CHECK_EQ(r.mission.state().pwm.rudder, 2000);
  r.pad.ly = 0.05f; r.pad.ry = 0; r.pad.rt = 0; r.pad.lt = 1;
  r.run(100);
  CHECK((Rig::channels(Rig::only(r.take(), MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE).back()) == std::vector<int>{1500, IGNORE, 1500, IGNORE, IGNORE, 1000, IGNORE, IGNORE}));
}

TEST("motor span is clamped; reverse flips the PWM direction after the reverse pause") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput();
  r.pad.ly = 1; r.pad.ry = 1;
  r.mission.setMotorSpan(500); r.run(100);
  CHECK_EQ(r.mission.state().pwm.left, 2000);
  r.mission.setMotorSpan(100); r.run(100);
  CHECK_EQ(r.mission.state().pwm.left, 1600);
  r.mission.setMotorSpan(9999); CHECK_EQ(r.mission.state().motorSpan, 500);
  r.mission.setMotorSpan(-5); CHECK_EQ(r.mission.state().motorSpan, 0);
  r.mission.setMotorSpan(250);
  r.mission.setMotorReverse(true, true);
  r.run(600);
  CHECK_EQ(r.mission.state().pwm.left, 1250); CHECK_EQ(r.mission.state().pwm.right, 1750);
}

TEST("reversing a stick holds that motor at neutral for 500 ms before the thruster reverses") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput();
  r.pad.ly = 1; r.run(200); CHECK_EQ(r.mission.state().pwm.left, 1750);
  r.pad.ly = -1; r.run(100); CHECK_EQ(r.mission.state().pwm.left, 1500);
  r.run(300); CHECK_EQ(r.mission.state().pwm.left, 1500);
  r.run(300); CHECK_EQ(r.mission.state().pwm.left, 1250);
}

TEST("stopOutput: one neutral frame and no disarm; Stopped, then Idle after 3 s; no more motor frames") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput();
  r.pad.ly = 1; r.run(200); r.log.clear();
  r.mission.stopOutput("O pressed");
  auto sent = r.take();
  CHECK_EQ(Rig::only(sent, MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE).size(), 1u);
  CHECK((Rig::channels(Rig::only(sent, MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE)[0]) == NEUTRAL));
  CHECK_EQ(Rig::commands(sent).size(), 0u);
  CHECK(!r.mission.state().sending); CHECK(r.mission.state().outputPhase == OutputPhase::Stopped);
  r.run(3100); CHECK(r.mission.state().outputPhase == OutputPhase::Idle);
  r.log.clear(); r.run(300); CHECK_EQ(countMotorFrames(r.take()), 0);
}

TEST("stopOutput when not sending does nothing") {
  Rig r; r.connect(); r.log.clear();
  r.mission.stopOutput("test"); CHECK_EQ(r.log.size(), 0u);
}

// ---- failsafes ------------------------------------------------------------------------------------

TEST("controller lost while sending: neutral override, then disarm; banner and controllerLost set") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput();
  r.pad.ly = 1; r.pad.ry = 1; r.run(200); r.log.clear();
  r.pad = Controller{};                                     // unplugged
  r.run(100);
  auto sent = r.take();
  const auto overrides = Rig::only(sent, MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE);
  CHECK((Rig::channels(overrides.front()) == NEUTRAL));
  const auto cmds = Rig::commands(sent);
  CHECK_EQ(cmds.size(), 1u); CHECK_EQ(cmds[0].first, static_cast<int>(MAV_CMD_COMPONENT_ARM_DISARM)); CHECK_EQ(cmds[0].second, 0.0f);
  CHECK(!r.mission.state().sending); CHECK(r.mission.state().controllerLost);
  CHECK(r.mission.state().banner.find("Controller lost: outputs set to neutral and disarm sent") != std::string::npos);
  r.log.clear(); r.run(200); CHECK_EQ(countMotorFrames(r.take()), 0);   // the stream has stopped
}

TEST("serial link closes while sending: output stops, nothing written to the dead port") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput(); r.run(200); r.log.clear();
  r.linkUp = false; r.run(100);
  CHECK(!r.mission.state().sending); CHECK(r.mission.state().outputPhase == OutputPhase::Stopped);
  CHECK_EQ(r.log.size(), 0u);
  CHECK(r.logged("Control output stopped: serial link closed"));
}

TEST("write error while sending: Error phase with a banner, no further motor frames") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput(); r.run(100);
  r.failWrites = true; r.run(100);
  CHECK(!r.mission.state().sending); CHECK(r.mission.state().outputPhase == OutputPhase::Error);
  CHECK(r.mission.state().banner.find("Serial write failed: output stopped") != std::string::npos);
  CHECK(r.logged("Write failed"));
  r.failWrites = false; r.log.clear(); r.run(300);
  CHECK_EQ(countMotorFrames(r.take()), 0);
}

KNOWN_GAP("F8: output stops when the Pixhawk heartbeat is lost", "F8: heartbeat loss only changes the link badge; output keeps sending") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput();
  r.simAttached = false;                                    // the Pixhawk stops answering but the radio still takes writes
  r.run(5000);
  CHECK(!r.mission.state().sending);
}

// ---- arming ---------------------------------------------------------------------------------------

TEST("arm sends MANUAL mode then arm and waits for the ACK; the simulated Pixhawk arms") {
  Rig r; r.connect();
  r.mission.arm();
  auto sent = r.take();
  const auto cmds = Rig::commands(sent);
  CHECK_EQ(cmds.size(), 2u); CHECK_EQ(cmds[0].first, static_cast<int>(MAV_CMD_DO_SET_MODE)); CHECK_EQ(cmds[0].second, 1.0f);
  CHECK_EQ(cmds[1].first, static_cast<int>(MAV_CMD_COMPONENT_ARM_DISARM)); CHECK_EQ(cmds[1].second, 1.0f);
  CHECK_EQ(static_cast<int>(Rig::commandAt(sent, 0).param2), 0);
  CHECK(r.mission.state().armPending == ArmPending::Arm);
  r.run(1100);
  CHECK(r.mission.state().armPending == ArmPending::None); CHECK_EQ(r.mission.state().telemetry.armed, 1);
  CHECK(r.mission.state().lastAck.valid); CHECK_EQ(r.mission.state().lastAck.command, static_cast<int>(MAV_CMD_COMPONENT_ARM_DISARM)); CHECK_EQ(r.mission.state().lastAck.result, 0);
}

TEST("arm with no ACK: pending clears after 2 s with a warning") {
  Rig r; r.connect(); r.simAttached = false;
  r.mission.arm();
  r.run(1900); CHECK(r.mission.state().armPending == ArmPending::Arm);
  r.run(200); CHECK(r.mission.state().armPending == ArmPending::None); CHECK(r.logged("No ACK for arm within 2 s"));
}

TEST("arm write failure is logged and leaves nothing pending") {
  Rig r; r.connect(); r.failWrites = true;
  r.mission.arm();
  CHECK(r.mission.state().armPending == ArmPending::None); CHECK(r.logged("Arm failed"));
}

TEST("disarm sends a neutral override first, then the disarm command; sending stops") {
  Rig r; r.connect(); r.plug(); r.mission.startOutput(); r.run(100); r.log.clear();
  r.mission.disarm();
  auto sent = r.take();
  CHECK_EQ(sent.size(), 2u);
  CHECK_EQ(sent[0].msgid, static_cast<uint32_t>(MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE)); CHECK((Rig::channels(sent[0]) == NEUTRAL));
  CHECK_EQ(sent[1].msgid, static_cast<uint32_t>(MAVLINK_MSG_ID_COMMAND_LONG)); CHECK_EQ(Rig::commands(sent)[0].second, 0.0f);
  CHECK(!r.mission.state().sending); CHECK(r.mission.state().armPending == ArmPending::Disarm);
}

TEST("panic: while sending it stops, sends neutral, then disarms; idle but linked it disarms; unlinked it does nothing") {
  Rig none; none.mission.panic(); CHECK_EQ(none.log.size(), 0u);
  Rig r; r.connect(); r.mission.panic();
  auto sent = r.take();
  CHECK_EQ(Rig::commands(sent).size(), 1u); CHECK_EQ(Rig::commands(sent)[0].second, 0.0f);
  r.run(2100);
  r.plug(); r.mission.startOutput(); r.pad.ly = 1; r.run(100); r.log.clear();
  r.mission.panic();
  sent = r.take();
  CHECK(!r.mission.state().sending);
  CHECK(!Rig::only(sent, MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE).empty());
  for (const auto& s : Rig::only(sent, MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE)) CHECK((Rig::channels(s) == NEUTRAL));
  CHECK_EQ(Rig::commands(sent).size(), 1u); CHECK_EQ(Rig::commands(sent)[0].second, 0.0f);
}

TEST("sendCommandLong forwards up to seven params and logs what it sent") {
  Rig r; r.connect();
  r.mission.sendCommandLong(MAV_CMD_DO_SET_SERVO, {1, 1500});
  const auto sent = r.take();
  const auto c = Rig::commandAt(sent, 0);
  CHECK_EQ(static_cast<int>(c.command), static_cast<int>(MAV_CMD_DO_SET_SERVO)); CHECK_EQ(c.param1, 1.0f); CHECK_EQ(c.param2, 1500.0f); CHECK_EQ(c.param7, 0.0f);
  CHECK(r.logged("Sent set servo (1, 1500)"));
  r.mission.sendCommandLong(1, {1, 2, 3, 4, 5, 6, 7, 8});
  CHECK_EQ(Rig::commandAt(r.take(), 0).param7, 7.0f);
}

// ---- controller buttons ---------------------------------------------------------------------------

TEST("controller buttons do nothing while an arm/disarm is pending or the link is down") {
  Rig down;
  down.plug(); down.pad.a = true; down.run(10);
  CHECK_EQ(down.log.size(), 0u);
  Rig r; r.connect(); r.plug();
  r.mission.arm(); r.log.clear(); r.simAttached = false;
  r.pad.b = true; r.run(10);
  CHECK_EQ(Rig::commands(r.take()).size(), 0u);
}

// ---- idle rudder hold -----------------------------------------------------------------------------

TEST("linked, disarmed and idle: the rudder alone is held at centre every 50 ms") {
  Rig r; r.connect();
  r.run(500);
  const auto frames = Rig::only(r.take(), MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE);
  CHECK(frames.size() >= 9 && frames.size() <= 11);
  for (const auto& s : frames) CHECK((Rig::channels(s) == std::vector<int>{IGNORE, IGNORE, IGNORE, IGNORE, IGNORE, 1500, IGNORE, IGNORE}));
}

TEST("no idle rudder hold when armed, before the first heartbeat, or once the heartbeat is stale") {
  Rig r; r.simAttached = false; r.openLink();
  r.run(300); CHECK_EQ(Rig::only(r.take(), MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE).size(), 0u);
  r.feed(rig::heartbeat(true)); r.run(300); CHECK_EQ(Rig::only(r.take(), MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE).size(), 0u);
  r.feed(rig::heartbeat(false)); r.run(100); r.log.clear();
  r.run(3500);
  r.log.clear(); r.run(500);
  CHECK_EQ(Rig::only(r.take(), MAVLINK_MSG_ID_RC_CHANNELS_OVERRIDE).size(), 0u);
}

// ---- telemetry ------------------------------------------------------------------------------------

TEST("telemetry: battery, GPS label, speed, heading, attitude and PFD numbers") {
  Rig r; r.simAttached = false; r.openLink(); r.feed(rig::heartbeat(false));
  mavlink_message_t m;
  mavlink_msg_sys_status_pack(1, 1, &m, 0, 0, 0, 120, 12600, -1, 87, 0, 0, 0, 0, 0, 0, 0, 0, 0); r.feed(m);
  mavlink_msg_gps_raw_int_pack(1, 1, &m, 0, 3, static_cast<int32_t>(43.0766e7), static_cast<int32_t>(-89.4125e7), 0, 0, 0, 0, 0, 11, 0, 0, 0, 0, 0, 0); r.feed(m);
  mavlink_msg_global_position_int_pack(1, 1, &m, 0, static_cast<int32_t>(43.0766e7), static_cast<int32_t>(-89.4125e7), 0, 0, 300, 400, 0, 9000); r.feed(m);
  mavlink_msg_attitude_pack(1, 1, &m, 0, 0.5235988f, 0, 1.5707964f, 0, 0, 0.1f); r.feed(m);
  const MissionState& s = r.mission.state();
  CHECK_EQ(s.telemetry.battery, std::string("12.60 V · 87%"));
  CHECK_EQ(s.telemetry.gps, std::string("Fix 3 · 11 sats"));
  CHECK_EQ(s.telemetry.speed, std::string("9.7 kn"));
  CHECK_EQ(s.telemetry.heading, std::string("90°"));
  CHECK_NEAR(s.pfd.rollDeg, 30, 1e-3); CHECK_NEAR(s.pfd.headingDeg, 90, 1e-3); CHECK_NEAR(s.pfd.speedMps, 5, 1e-6);
  CHECK(s.hasPosition); CHECK_NEAR(s.position.lat, 43.0766, 1e-6); CHECK_NEAR(s.position.lon, -89.4125, 1e-6); CHECK_EQ(s.position.fixType, 3); CHECK_EQ(s.position.satellites, 11);
}

TEST("telemetry: unknown battery shows n/a; weak GPS is labelled; frames from other systems are counted but ignored") {
  Rig r; r.simAttached = false; r.openLink(); r.feed(rig::heartbeat(false));
  mavlink_message_t m;
  mavlink_msg_sys_status_pack(1, 1, &m, 0, 0, 0, 120, 65535, -1, -1, 0, 0, 0, 0, 0, 0, 0, 0, 0); r.feed(m);
  CHECK_EQ(r.mission.state().telemetry.battery, std::string("n/a"));
  mavlink_msg_gps_raw_int_pack(1, 1, &m, 0, 1, 0, 0, 0, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0); r.feed(m);
  CHECK_EQ(r.mission.state().telemetry.gps, std::string("No 3D fix · 3 sats"));
  const uint32_t frames = r.mission.state().frames;
  mavlink_msg_heartbeat_pack(2, 1, &m, MAV_TYPE_SURFACE_BOAT, MAV_AUTOPILOT_ARDUPILOTMEGA, MAV_MODE_FLAG_SAFETY_ARMED, 0, MAV_STATE_ACTIVE); r.feed(m);
  CHECK_EQ(r.mission.state().frames, frames + 1); CHECK_EQ(r.mission.state().telemetry.armed, 0);
}

TEST("trail: first position starts it, small moves are skipped, 1 m moves and 2 s gaps add points, clearTrail empties it") {
  Rig r; r.simAttached = false; r.openLink(); r.feed(rig::heartbeat(false));
  int added = 0; r.mission.onTrailPoint = [&](const TrailPoint&) { added++; };
  auto pos = [&](double lat, double lon) { mavlink_message_t m; mavlink_msg_global_position_int_pack(1, 1, &m, 0, static_cast<int32_t>(lat * 1e7), static_cast<int32_t>(lon * 1e7), 0, 0, 0, 0, 0, 65535); r.feed(m); };
  pos(43.0, -89.0); CHECK_EQ(r.mission.state().trail.size(), 1u);
  r.run(100); pos(43.0000001, -89.0); CHECK_EQ(r.mission.state().trail.size(), 1u);
  pos(43.00002, -89.0); CHECK_EQ(r.mission.state().trail.size(), 2u);
  r.run(2100); pos(43.00002, -89.0); CHECK_EQ(r.mission.state().trail.size(), 3u);
  pos(0, 0); CHECK_EQ(r.mission.state().trail.size(), 3u);
  CHECK_EQ(added, 3);
  bool cleared = false; r.mission.onTrailCleared = [&] { cleared = true; };
  r.mission.clearTrail(); CHECK(r.mission.state().trail.empty()); CHECK(cleared);
}

TEST("STATUSTEXT severities and COMMAND_ACK results map to log kinds; interval ACKs are quiet but counted") {
  Rig r; r.simAttached = false; r.openLink(); r.feed(rig::heartbeat(false));
  mavlink_message_t m;
  char text[50] = {};
  auto say = [&](uint8_t sev, const char* t) { std::memset(text, 0, sizeof text); std::strncpy(text, t, 49); mavlink_msg_statustext_pack(1, 1, &m, sev, text, 0, 0); r.feed(m); };
  say(2, "Critical thing"); say(4, "Careful"); say(6, "Hello");
  r.feed(rig::commandAck(MAV_CMD_COMPONENT_ARM_DISARM, 0)); r.feed(rig::commandAck(MAV_CMD_DO_SET_MODE, 4)); r.feed(rig::commandAck(MAV_CMD_SET_MESSAGE_INTERVAL, 0));
  auto kind = [&](const std::string& t) { for (const auto& l : r.mission.logs()) if (l.text == t) return std::string(name(l.kind)); return std::string("(missing)"); };
  CHECK_EQ(kind("Pixhawk: Critical thing"), std::string("error")); CHECK_EQ(kind("Pixhawk: Careful"), std::string("warn")); CHECK_EQ(kind("Pixhawk: Hello"), std::string("pixhawk"));
  CHECK_EQ(kind("ACK arm/disarm: ACCEPTED"), std::string("ack")); CHECK_EQ(kind("ACK set mode: FAILED"), std::string("error"));
  CHECK(!r.logged("ACK message interval"));
  CHECK_EQ(r.mission.state().lastAck.seq, 3u);
}

TEST("corrupted bytes are counted as bad CRC and the next good frame still decodes") {
  Rig r; r.simAttached = false; r.openLink();
  mavlink_message_t m; uint8_t buf[MAVLINK_MAX_PACKET_LEN];
  mavlink_msg_sys_status_pack(1, 1, &m, 0, 0, 0, 120, 12000, -1, 50, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  uint16_t n = mavlink_msg_to_send_buffer(buf, &m); buf[14] ^= 0xFF; r.mission.onBytes(buf, n);
  mavlink_msg_sys_status_pack(1, 1, &m, 0, 0, 0, 120, 12600, -1, 87, 0, 0, 0, 0, 0, 0, 0, 0, 0);
  n = mavlink_msg_to_send_buffer(buf, &m); r.mission.onBytes(buf, n);
  CHECK(r.mission.state().badCrc >= 1);
  CHECK_EQ(r.mission.state().telemetry.battery, std::string("12.60 V · 87%"));
}

TEST("recoverable read errors are counted and logged once per error name") {
  Rig r; r.openLink();
  r.mission.onReadRecovered("BreakError", "break"); r.mission.onReadRecovered("BreakError", "break"); r.mission.onReadRecovered("ParityError", "parity");
  CHECK_EQ(r.mission.state().recovered, 3u);
  int logged = 0; for (const auto& l : r.mission.logs()) if (l.text.find("Read error") != std::string::npos) logged++;
  CHECK_EQ(logged, 2);
}

TEST("settings: baud can only change while disconnected; motor reverse is per motor") {
  Rig r;
  r.mission.setBaud(115200); CHECK_EQ(r.mission.state().baud, 115200);
  r.openLink(); r.mission.setBaud(9600); CHECK_EQ(r.mission.state().baud, 57600);   // onLinkOpened applied the rig's 57600
  r.mission.setMotorReverse(true, true); CHECK(r.mission.state().motorReverse.left); CHECK(!r.mission.state().motorReverse.right);
  r.mission.setMotorReverse(false, true); CHECK(r.mission.state().motorReverse.right);
}

int main(int argc, char** argv) { return t::runAll(argc, argv); }

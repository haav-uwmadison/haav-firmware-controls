// End-to-end tests of the real mission_daemon binary: it is started with --sim (a simulated boat, no serial port,
// loopback WebSocket only) on a private port and driven over WebSocket like the dashboard does. This covers what
// main.cpp does on top of the core: the hello and state JSON, command validation, shutdown, and survival of
// malformed input. POSIX only (it spawns the process with posix_spawn).
//
//   daemon_e2e_test <path-to-mission_daemon>            the fast suite
//   daemon_e2e_test <path-to-mission_daemon> stalled    the slow stalled-client probe (review F1), a known gap
//
// KNOWN_GAP cases assert the safe behaviour the engineering review (F1, F2) found missing; they fail today by
// design and do not fail the run.
#include <csignal>
#include <cstdlib>
#include <memory>
#include <string>
#include <thread>

#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <spawn.h>
#include <sys/socket.h>
#include <sys/wait.h>
#include <unistd.h>

#include <nlohmann/json.hpp>

#include "test_util.hpp"
#include "ws_test_client.hpp"

using json = nlohmann::json;
using wstest::Client;
using wstest::waitUntil;

extern char** environ;
static std::string g_daemon;
static const char* ORIGIN = "https://mission.haav.build";

namespace {

class Daemon {
 public:
  Daemon() {
    static int next = 0;
    port = 39000 + (static_cast<int>(getpid()) % 300) * 3 + (next++ % 3);
    std::vector<std::string> args = {g_daemon, "--sim", "--no-autoconnect", "--ws", std::to_string(port)};
    std::vector<char*> argv; for (auto& a : args) argv.push_back(a.data()); argv.push_back(nullptr);
    posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0);
    posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0);
    const int rc = posix_spawn(&pid_, g_daemon.c_str(), &fa, nullptr, argv.data(), environ);
    posix_spawn_file_actions_destroy(&fa);
    if (rc != 0) pid_ = -1;
  }
  ~Daemon() { stop(); }
  Daemon(const Daemon&) = delete;
  Daemon& operator=(const Daemon&) = delete;
  bool alive() { if (pid_ <= 0) return false; int st; return waitpid(pid_, &st, WNOHANG) == 0; }
  /** SIGTERM, then SIGKILL if it does not exit; returns the exit status or -1. */
  int stop() {
    if (pid_ <= 0) return -1;
    kill(pid_, SIGTERM);
    int st = 0;
    for (int i = 0; i < 300; i++) {
      if (waitpid(pid_, &st, WNOHANG) != 0) { pid_ = -1; return WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st); }
      std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }
    kill(pid_, SIGKILL); waitpid(pid_, &st, 0); pid_ = -1;
    return -1;
  }
  int port = 0;
 private:
  pid_t pid_ = -1;
};

/** A dashboard-like connection: keeps the newest state, the hello, the logs and the parameter table. */
struct Dash {
  explicit Dash(int port, const char* origin = ORIGIN) : client(port, origin) {}
  Client client;
  size_t seen = 0;
  json hello, state, params = json::object();
  std::vector<std::string> logs;
  int stateCount = 0;
  void poll() {
    const auto all = client.messages();
    for (; seen < all.size(); seen++) {
      const json m = json::parse(all[seen], nullptr, false);
      if (!m.is_object() || !m.contains("type")) continue;
      const std::string type = m["type"];
      if (type == "hello") { hello = m; state = m; if (m.contains("params")) params = m["params"]["byName"]; for (auto& l : m["logs"]) logs.push_back(l["text"]); }
      else if (type == "state") { state = m; stateCount++; }
      else if (type == "log") logs.push_back(m["line"]["text"]);
      else if (type == "params") { for (auto& p : m["items"]) params[p["name"].get<std::string>()] = p; }
      else if (type == "paramsClear") params = json::object();
    }
  }
  bool gotHello() { poll(); return hello.is_object() && !hello.empty(); }
  bool until(const std::function<bool()>& pred, int ms = 4000) { return waitUntil([&] { poll(); return pred(); }, ms); }
  bool hasLog(const std::string& needle) { poll(); for (auto& l : logs) if (l.find(needle) != std::string::npos) return true; return false; }
  void cmd(const json& j) { client.send(j.dump()); }
  void cmdRaw(const std::string& s) { client.send(s); }
  void settle(int ms = 250) { std::this_thread::sleep_for(std::chrono::milliseconds(ms)); poll(); }
};

/** Starts a daemon and a connected dashboard that has received its hello. */
struct Session {
  Daemon daemon;
  std::unique_ptr<Dash> dash;
  Session() {
    for (int attempt = 0; attempt < 60 && !dash; attempt++) {
      auto d = std::make_unique<Dash>(daemon.port);
      if (d->until([&] { return d->gotHello(); }, 500)) dash = std::move(d);
    }
  }
  bool ok() const { return dash != nullptr; }
  bool connectBoat() { dash->cmd({{"name", "connect"}}); return dash->until([&] { return dash->state["connected"] == true && dash->state["linkPhase"] == "heartbeat"; }, 6000); }
};

// ---- a minimal raw WebSocket client (so a request can carry no Origin header, or stop reading) ----------------
int rawConnect(int port, const std::string& originHeader, int rcvbuf = 0) {
  const int fd = socket(AF_INET, SOCK_STREAM, 0);
  if (rcvbuf > 0) setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &rcvbuf, sizeof rcvbuf);
  sockaddr_in addr{}; addr.sin_family = AF_INET; addr.sin_port = htons(static_cast<uint16_t>(port)); inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
  if (connect(fd, reinterpret_cast<sockaddr*>(&addr), sizeof addr) != 0) { close(fd); return -1; }
  const std::string req = "GET / HTTP/1.1\r\nHost: 127.0.0.1:" + std::to_string(port) + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n" + originHeader + "\r\n";
  send(fd, req.data(), req.size(), 0);
  return fd;
}
std::string rawRead(int fd, int ms) {
  timeval tv{ms / 1000, (ms % 1000) * 1000};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv);
  char buf[4096];
  const ssize_t n = recv(fd, buf, sizeof buf, 0);
  return n > 0 ? std::string(buf, static_cast<size_t>(n)) : std::string();
}

}  // namespace

// ---- hello and state -------------------------------------------------------------------------------

TEST("hello carries the protocol version, the daemon version, the full state shape and the logs/trail/params") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  const json& h = s.dash->hello;
  CHECK_EQ(h["type"].get<std::string>(), std::string("hello"));
  CHECK_EQ(h["proto"].get<int>(), 1);                                   // web-control/lib/daemon-client.ts PROTOCOL_VERSION
  CHECK(h["version"].is_string() && !h["version"].get<std::string>().empty());
  for (const char* key : {"connected", "connecting", "linkPhase", "lostSeconds", "baud", "portLabel", "telemetry", "frames", "bytesIn", "recovered", "badCrc", "position", "pfd", "controller",
                          "controllerLost", "sending", "outputPhase", "pwm", "overridesSent", "heartbeatsSent", "banner", "armPending", "motorSpan", "motorReverse", "lastAck", "startBlockedReason", "logs", "trail", "params"})
    CHECK(h.contains(key));
  CHECK_EQ(h["linkPhase"].get<std::string>(), std::string("disconnected"));
  CHECK_EQ(h["baud"].get<std::string>(), std::string("57600"));
  CHECK_EQ(h["motorSpan"].get<int>(), 250);
  CHECK(h["pwm"] == json({{"left", 1500}, {"right", 1500}, {"rudder", 1500}}));
  CHECK(h["armPending"] == false);
  CHECK(h["telemetry"]["armed"].is_null());
  CHECK_EQ(h["startBlockedReason"].get<std::string>(), std::string("Connect to the Pixhawk first"));
  CHECK(h["logs"].is_array() && h["trail"].is_array());
  CHECK(h["params"].contains("byName"));
}

TEST("state streams at about 30 Hz") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  s.dash->poll();
  const int before = s.dash->stateCount;
  s.dash->settle(1000);
  const int rate = s.dash->stateCount - before;
  CHECK(rate >= 15 && rate <= 45);
  CHECK(s.daemon.alive());
}

// ---- commands -----------------------------------------------------------------------------------

TEST("connect, arm and disarm against the simulated boat; params load; telemetry arrives") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  CHECK(s.connectBoat());
  CHECK_EQ(s.dash->state["portLabel"].get<std::string>(), std::string("Simulated boat"));
  CHECK(s.dash->until([&] { return s.dash->state["telemetry"]["vehicle"] == "Surface boat"; }));
  CHECK(s.dash->until([&] { return s.dash->params.size() > 40; }, 8000));
  s.dash->cmd({{"name", "arm"}});
  CHECK(s.dash->until([&] { return s.dash->state["telemetry"]["armed"] == true && s.dash->state["armPending"] == false; }, 4000));
  CHECK(s.dash->state["lastAck"]["command"] == 400 && s.dash->state["lastAck"]["result"] == 0);
  s.dash->cmd({{"name", "disarm"}});
  CHECK(s.dash->until([&] { return s.dash->state["telemetry"]["armed"] == false; }, 4000));
  s.dash->cmd({{"name", "disconnect"}});
  CHECK(s.dash->until([&] { return s.dash->state["connected"] == false && s.dash->state["linkPhase"] == "disconnected"; }));
}

TEST("startOutput is refused while there is no controller (when none is attached to this machine)") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  CHECK(s.connectBoat());
  if (s.dash->state["controller"]["connected"] == true) return;          // a real pad is plugged into this machine: nothing to assert
  s.dash->cmd({{"name", "startOutput"}});
  CHECK(s.dash->until([&] { return s.dash->hasLog("Controller not detected"); }));
  CHECK(s.dash->state["sending"] == false);
  CHECK_EQ(s.dash->state["startBlockedReason"].get<std::string>(), std::string("Press any button on the Xbox controller first"));
}

TEST("setMotorSpan clamps to 0..500 and ignores non-numbers; setMotorReverse needs a known motor and a boolean") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  s.dash->cmd({{"name", "setMotorSpan"}, {"span", 9999}});
  CHECK(s.dash->until([&] { return s.dash->state["motorSpan"] == 500; }));
  s.dash->cmd({{"name", "setMotorSpan"}, {"span", -20}});
  CHECK(s.dash->until([&] { return s.dash->state["motorSpan"] == 0; }));
  s.dash->cmd({{"name", "setMotorSpan"}, {"span", 123.6}});
  CHECK(s.dash->until([&] { return s.dash->state["motorSpan"] == 124; }));
  s.dash->cmd({{"name", "setMotorSpan"}, {"span", "300"}}); s.dash->cmd({{"name", "setMotorSpan"}}); s.dash->cmd({{"name", "setMotorSpan"}, {"span", nullptr}});
  s.dash->settle();
  CHECK(s.dash->state["motorSpan"] == 124);
  s.dash->cmd({{"name", "setMotorReverse"}, {"motor", "left"}, {"reverse", true}});
  CHECK(s.dash->until([&] { return s.dash->state["motorReverse"]["left"] == true; }));
  s.dash->cmd({{"name", "setMotorReverse"}, {"motor", "middle"}, {"reverse", true}}); s.dash->cmd({{"name", "setMotorReverse"}, {"motor", "right"}, {"reverse", "yes"}}); s.dash->cmd({{"name", "setMotorReverse"}, {"motor", "right"}});
  s.dash->settle();
  CHECK(s.dash->state["motorReverse"]["right"] == false);
}

TEST("setBaud accepts a number or numeric string, only while disconnected") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  s.dash->cmd({{"name", "setBaud"}, {"baud", "115200"}});
  CHECK(s.dash->until([&] { return s.dash->state["baud"] == "115200"; }));
  s.dash->cmd({{"name", "setBaud"}, {"baud", 921600}});
  CHECK(s.dash->until([&] { return s.dash->state["baud"] == "921600"; }));
  s.dash->cmd({{"name", "setBaud"}, {"baud", "banana"}}); s.dash->cmd({{"name", "setBaud"}, {"baud", -5}});
  s.dash->settle();
  CHECK(s.dash->state["baud"] == "921600");
  CHECK(s.connectBoat());
  s.dash->cmd({{"name", "setBaud"}, {"baud", "57600"}});
  s.dash->settle();
  CHECK(s.dash->state["baud"] == "921600");
}

TEST("setParam and commandLong forward valid requests to the Pixhawk and drop malformed ones") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  CHECK(s.connectBoat());
  CHECK(s.dash->until([&] { return s.dash->params.size() > 40; }, 8000));
  s.dash->cmd({{"name", "setParam"}, {"param", "FS_ACTION"}, {"value", 1}});
  CHECK(s.dash->until([&] { return s.dash->hasLog("Set FS_ACTION = 1") && s.dash->params["FS_ACTION"]["value"] == 1; }));
  s.dash->cmd({{"name", "commandLong"}, {"command", 183}, {"params", {1, 1500}}});
  CHECK(s.dash->until([&] { return s.dash->hasLog("Sent set servo (1, 1500)"); }));
  s.dash->cmd({{"name", "commandLong"}, {"command", 511}, {"params", {30, 100000, "x"}}});    // a non-number param becomes 0
  CHECK(s.dash->until([&] { return s.dash->hasLog("Sent message interval (30, 100000, 0)"); }));
  const size_t logsBefore = s.dash->logs.size();
  // malformed: none of these may reach the Pixhawk
  for (const char* bad : {R"({"name":"setParam","param":"FS_ACTION","value":"2"})", R"({"name":"setParam","param":5,"value":2})", R"({"name":"setParam","param":"FS_ACTION"})", R"({"name":"setParam","param":"FS_ACTION","value":1e999})",
                          R"({"name":"commandLong","command":-1})", R"({"name":"commandLong","command":65536})", R"({"name":"commandLong","command":1.5})", R"({"name":"commandLong","command":"400"})",
                          R"({"name":"commandLong","command":400,"params":[1e999]})", R"({"name":"commandLong"})"})
    s.dash->cmdRaw(bad);
  s.dash->settle(400);
  int forwarded = 0;
  for (size_t i = logsBefore; i < s.dash->logs.size(); i++) if (s.dash->logs[i].rfind("Sent ", 0) == 0 || s.dash->logs[i].rfind("Set ", 0) == 0) forwarded++;
  CHECK_EQ(forwarded, 0);
  CHECK(s.daemon.alive());
}

KNOWN_GAP("F2: commandLong for autopilot reboot (246) and flight termination (185) is refused", "F2: commandLong forwards any command; the planned allowlist is 183 and 511 only (T2)") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  CHECK(s.connectBoat());
  s.dash->cmd({{"name", "commandLong"}, {"command", 246}, {"params", {1}}});
  s.dash->cmd({{"name", "commandLong"}, {"command", 185}, {"params", {1}}});
  s.dash->settle(400);
  CHECK(!s.dash->hasLog("Sent command 246"));
  CHECK(!s.dash->hasLog("Sent command 185"));
}

KNOWN_GAP("F2: writing a failsafe parameter (FS_GCS_ENABLE=0) is refused", "F2: setParam forwards any parameter; the planned allowlist is SERVOn_FUNCTION only (T2)") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  CHECK(s.connectBoat());
  s.dash->cmd({{"name", "setParam"}, {"param", "FS_GCS_ENABLE"}, {"value", 0}});
  s.dash->settle(400);
  CHECK(!s.dash->hasLog("Set FS_GCS_ENABLE = 0"));
}

KNOWN_GAP("F2: a WebSocket client that sends no Origin header is refused", "F2: no Origin = non-browser client = accepted (ws_server.cpp originAllowed)") {
  Daemon d;
  int fd = -1;
  for (int i = 0; i < 60 && fd < 0; i++) { fd = rawConnect(d.port, ""); if (fd < 0) std::this_thread::sleep_for(std::chrono::milliseconds(100)); }
  CHECK(fd >= 0);
  if (fd < 0) return;
  const std::string reply = rawRead(fd, 3000);
  close(fd);
  CHECK(reply.find("101") == std::string::npos);
}

TEST("a hostile Origin gets no hello and cannot send commands") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  Dash evil(s.daemon.port, "https://evil.example");
  waitUntil([&] { return evil.client.closed(); }, 3000);
  evil.poll();
  CHECK(evil.client.closed());
  CHECK_EQ(evil.client.closeCode(), 1008);
  CHECK(!evil.gotHello());
  evil.cmd({{"name", "setMotorSpan"}, {"span", 77}});
  s.dash->settle(250);
  CHECK(s.dash->state["motorSpan"] == 250);
}

// ---- robustness ---------------------------------------------------------------------------------

TEST("malformed input does not crash or wedge the daemon: junk, deep JSON, a 1 MB frame, and a burst of 5000 commands") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  s.dash->cmdRaw("not json at all"); s.dash->cmdRaw("[1,2,3]"); s.dash->cmdRaw("42"); s.dash->cmdRaw("null"); s.dash->cmdRaw("{}"); s.dash->cmdRaw(R"({"name":5})"); s.dash->cmdRaw(R"({"name":"definitelyNotACommand"})");
  s.dash->cmdRaw(std::string(200000, '[') + std::string(200000, ']'));
  s.dash->cmdRaw(R"({"name":"setBaud","baud":)" + std::string(1 << 20, '9') + "}");
  for (int i = 0; i < 5000; i++) s.dash->cmd({{"name", "setMotorSpan"}, {"span", i % 500}});
  s.dash->poll();
  const int before = s.dash->stateCount;
  CHECK(s.dash->until([&] { return s.dash->stateCount > before + 10; }, 8000));      // still streaming
  CHECK(s.daemon.alive());
  s.dash->cmd({{"name", "setMotorSpan"}, {"span", 321}});
  CHECK(s.dash->until([&] { return s.dash->state["motorSpan"] == 321; }, 8000));     // and still processing commands
}

TEST("SIGTERM shuts the daemon down cleanly with exit status 0") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  CHECK(s.connectBoat());
  CHECK_EQ(s.daemon.stop(), 0);
}

// ---- slow probe: run with the 'stalled' argument ----------------------------------------------------

KNOWN_GAP("F1: a WebSocket client that stops reading must not freeze the control loop", "F1: a blocking send to the stalled client freezes the daemon's main loop (control loop, heartbeat, panic) until it closes") {
  Session s; CHECK(s.ok()); if (!s.ok()) return;
  const int stalled = rawConnect(s.daemon.port, std::string("Origin: ") + ORIGIN + "\r\n", 1024);
  CHECK(stalled >= 0);
  // The stalled socket never reads. Watch the healthy client's state stream: a gap of 3 s means the loop is wedged.
  s.dash->poll();
  int last = s.dash->stateCount;
  auto lastChange = std::chrono::steady_clock::now();
  bool frozen = false;
  const auto end = std::chrono::steady_clock::now() + std::chrono::seconds(60);
  while (std::chrono::steady_clock::now() < end) {
    std::this_thread::sleep_for(std::chrono::milliseconds(100));
    s.dash->poll();
    if (s.dash->stateCount != last) { last = s.dash->stateCount; lastChange = std::chrono::steady_clock::now(); }
    else if (std::chrono::steady_clock::now() - lastChange > std::chrono::seconds(3)) { frozen = true; break; }
  }
  if (stalled >= 0) close(stalled);
  CHECK(!frozen);
}

int main(int argc, char** argv) {
  if (argc < 2) { std::fprintf(stderr, "usage: daemon_e2e_test <path-to-mission_daemon> [stalled]\n"); return 2; }
  g_daemon = argv[1];
  const bool slow = argc > 2 && std::string(argv[2]) == "stalled";
  // The slow probe runs only when asked; the fast suite leaves it out.
  auto& cs = t::cases();
  for (auto it = cs.begin(); it != cs.end();) { const bool isSlow = it->name.rfind("F1:", 0) == 0; if (isSlow != slow) it = cs.erase(it); else ++it; }
  std::signal(SIGPIPE, SIG_IGN);
  return t::runAll(1, argv);
}

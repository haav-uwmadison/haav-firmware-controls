// Tests for platform/ws_server.cpp over a real loopback socket: the Origin policy table, the hello handshake,
// inbound message intake, broadcast, and client bookkeeping. The server runs on 127.0.0.1 only and the clients are
// ixwebsocket clients in this process; nothing here touches a serial port or a controller.
//
// The Origin table pins today's policy, including the two holes the engineering review (F2) calls out: a client
// with no Origin is accepted, and so is any http(s)://localhost:* or http://127.0.0.1:* page. Those rows are
// marked ACCEPTED TODAY; they should flip when the policy is tightened.
#include <atomic>
#include <memory>

#include <ixwebsocket/IXNetSystem.h>

#include "platform/ws_server.hpp"
#include "test_util.hpp"
#include "ws_test_client.hpp"

using platform::WsServer;
using wstest::Client;
using wstest::waitUntil;

namespace {

struct Server {
  std::unique_ptr<WsServer> ws;
  std::atomic<int> helloCalls{0};
  int port = 0;
  Server() {
    ix::initNetSystem();
    for (int p = 38700; p < 38900 && !ws; p++) {
      auto candidate = std::make_unique<WsServer>(p, [this] { helloCalls++; return std::string("{\"type\":\"hello\"}"); });
      std::string error;
      if (candidate->start(error)) { ws = std::move(candidate); port = p; }
    }
  }
  void pump() { ws->flushHellos(); }
  bool helloReceived(Client& c) { return waitUntil([&] { return c.messageCount() > 0; }, 2000, [&] { pump(); }); }
};

}  // namespace

TEST("origin policy: which Origin headers get a hello, which are closed with 1008") {
  struct Row { const char* origin; bool allowed; const char* why; };
  const Row table[] = {
      {"https://mission.haav.build", true, "the production page"},
      {"http://localhost:3000", true, "dev server (ACCEPTED TODAY: any localhost port, review F2)"},
      {"http://localhost", true, "localhost without a port"},
      {"https://localhost:8443", true, "https localhost"},
      {"http://127.0.0.1:3000", true, "loopback address (ACCEPTED TODAY: any port, review F2)"},
      {"", true, "empty Origin value (ACCEPTED TODAY: non-browser clients, review F2)"},
      {"https://evil.example", false, "other site"},
      {"http://mission.haav.build", false, "wrong scheme"},
      {"https://mission.haav.build:8443", false, "production host on another port"},
      {"https://mission.haav.build.evil.example", false, "prefix match must not pass"},
      {"http://localhost.evil.example", false, "localhost as a prefix of another host"},
      {"http://localhost:3000.evil.example", false, "port digits then more text"},
      {"http://localhost:", false, "empty port"},
      {"http://localhost:abc", false, "non-numeric port"},
      {"https://127.0.0.1:3000", false, "https on the loopback address is not listed"},
      {"http://127.0.0.1.evil.example", false, "loopback address as a prefix"},
      {"http://[::1]:3000", false, "IPv6 loopback is not listed"},
      {"null", false, "sandboxed iframes and file pages send the string null"},
      {"file://", false, "file pages"},
  };
  Server s;
  CHECK(s.ws != nullptr);
  if (!s.ws) return;
  for (const Row& row : table) {
    Client c(s.port, row.origin);
    if (row.allowed) {
      CHECK(s.helloReceived(c));
      if (c.messageCount() == 0) std::printf("      origin '%s' was expected to be accepted (%s)\n", row.origin, row.why);
    } else {
      const bool closed = waitUntil([&] { return c.closed(); }, 2000, [&] { s.pump(); });
      CHECK(closed);
      CHECK_EQ(c.closeCode(), 1008);
      CHECK_EQ(c.messageCount(), 0u);
      if (c.messageCount() != 0 || c.closeCode() != 1008) std::printf("      origin '%s' was expected to be rejected (%s)\n", row.origin, row.why);
    }
  }
}

TEST("a new client gets exactly one hello, built when it is flushed on the main loop") {
  Server s; CHECK(s.ws != nullptr); if (!s.ws) return;
  Client c(s.port, "https://mission.haav.build");
  CHECK(s.helloReceived(c));
  for (int i = 0; i < 10; i++) { s.pump(); std::this_thread::sleep_for(std::chrono::milliseconds(5)); }
  CHECK_EQ(c.messages().size(), 1u);
  CHECK_EQ(c.messages()[0], std::string("{\"type\":\"hello\"}"));
  CHECK_EQ(s.helloCalls.load(), 1);
  CHECK_EQ(s.ws->clientCount(), 1);
}

TEST("inbound text from an accepted client is queued once and taken once; from a rejected client it is dropped") {
  Server s; CHECK(s.ws != nullptr); if (!s.ws) return;
  Client good(s.port, "https://mission.haav.build");
  CHECK(s.helloReceived(good));
  good.send("{\"name\":\"arm\"}"); good.send("second");
  std::vector<std::string> got;
  CHECK(waitUntil([&] { for (auto& m : s.ws->takeInbound()) got.push_back(m); return got.size() >= 2; }, 2000, [&] { s.pump(); }));
  CHECK_EQ(got.size(), 2u); CHECK_EQ(got[0], std::string("{\"name\":\"arm\"}")); CHECK_EQ(got[1], std::string("second"));
  CHECK_EQ(s.ws->takeInbound().size(), 0u);
  Client bad(s.port, "https://evil.example");
  waitUntil([&] { return bad.closed(); }, 2000, [&] { s.pump(); });
  bad.send("{\"name\":\"panic\"}");
  std::this_thread::sleep_for(std::chrono::milliseconds(150));
  CHECK_EQ(s.ws->takeInbound().size(), 0u);
}

TEST("broadcast reaches every ready client and nobody else; client count follows connects and disconnects") {
  Server s; CHECK(s.ws != nullptr); if (!s.ws) return;
  CHECK_EQ(s.ws->clientCount(), 0);
  s.ws->broadcast("nobody listening");                       // no clients: must not crash
  Client a(s.port, "http://localhost:3000"), b(s.port, "http://localhost:3000");
  CHECK(s.helloReceived(a)); CHECK(s.helloReceived(b));
  CHECK_EQ(s.ws->clientCount(), 2);
  s.ws->broadcast("tick");
  CHECK(waitUntil([&] { return a.messageCount() == 2 && b.messageCount() == 2; }, 2000));
  CHECK_EQ(a.messages().back(), std::string("tick"));
  Client rejected(s.port, "https://evil.example");
  waitUntil([&] { return rejected.closed(); }, 2000, [&] { s.pump(); });
  s.ws->broadcast("tock");
  CHECK(waitUntil([&] { return a.messageCount() == 3; }, 2000));
  CHECK_EQ(rejected.messageCount(), 0u);
  b.close();
  CHECK(waitUntil([&] { return s.ws->clientCount() == 1; }, 3000, [&] { s.pump(); }));
  s.ws->broadcast("last");
  CHECK(waitUntil([&] { return a.messageCount() == 4; }, 2000));
}

TEST("many clients connecting at once each get their own hello") {
  Server s; CHECK(s.ws != nullptr); if (!s.ws) return;
  std::vector<std::unique_ptr<Client>> clients;
  for (int i = 0; i < 8; i++) clients.push_back(std::make_unique<Client>(s.port, "https://mission.haav.build"));
  for (auto& c : clients) CHECK(s.helloReceived(*c));
  CHECK_EQ(s.ws->clientCount(), 8);
  for (auto& c : clients) CHECK_EQ(c->messageCount(), 1u);
}

// Found by CI on Windows: there, a second server binds the same port without an error (the listening socket is
// opened with SO_REUSEADDR, which on Windows allows duplicate binds), so two daemons could both listen on 8765 and the
// "port already in use" advice in daemon/README.md never fires. Elsewhere the second bind fails as expected.
#ifdef _WIN32
KNOWN_GAP("starting a second server on a taken port fails with an error message", "Windows: SO_REUSEADDR lets a second server bind the same port (ws_server.cpp / IXWebSocket)") {
#else
TEST("starting a second server on a taken port fails with an error message") {
#endif
  Server s; CHECK(s.ws != nullptr); if (!s.ws) return;
  WsServer second(s.port, [] { return std::string("{}"); });
  std::string error;
  CHECK(!second.start(error));
  CHECK(!error.empty());
}

int main(int argc, char** argv) { return t::runAll(argc, argv); }

// A WebSocket client for tests (ixwebsocket, the same library the daemon serves with) that collects what it receives.
#pragma once
#include <atomic>
#include <chrono>
#include <functional>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <ixwebsocket/IXWebSocket.h>

namespace wstest {

inline bool waitUntil(const std::function<bool()>& done, int timeoutMs, const std::function<void()>& pump = nullptr) {
  const auto end = std::chrono::steady_clock::now() + std::chrono::milliseconds(timeoutMs);
  while (std::chrono::steady_clock::now() < end) {
    if (pump) pump();
    if (done()) return true;
    std::this_thread::sleep_for(std::chrono::milliseconds(5));
  }
  if (pump) pump();
  return done();
}

class Client {
 public:
  /** `origin` empty = an empty Origin header value (ixwebsocket always sends the header). */
  Client(int port, const std::string& origin) {
    ws_.setUrl("ws://127.0.0.1:" + std::to_string(port));
    ws_.disableAutomaticReconnection();
    ix::WebSocketHttpHeaders headers; headers["Origin"] = origin;
    ws_.setExtraHeaders(headers);
    ws_.setOnMessageCallback([this](const ix::WebSocketMessagePtr& msg) {
      std::lock_guard<std::mutex> lock(mutex_);
      if (msg->type == ix::WebSocketMessageType::Open) opened_ = true;
      else if (msg->type == ix::WebSocketMessageType::Message) messages_.push_back(msg->str);
      else if (msg->type == ix::WebSocketMessageType::Close) { closed_ = true; closeCode_ = msg->closeInfo.code; }
      else if (msg->type == ix::WebSocketMessageType::Error) { closed_ = true; }
    });
    ws_.start();
  }
  ~Client() { ws_.stop(); }
  void send(const std::string& text) { ws_.send(text); }
  bool opened() const { std::lock_guard<std::mutex> l(mutex_); return opened_; }
  bool closed() const { std::lock_guard<std::mutex> l(mutex_); return closed_; }
  int closeCode() const { std::lock_guard<std::mutex> l(mutex_); return closeCode_; }
  std::vector<std::string> messages() const { std::lock_guard<std::mutex> l(mutex_); return messages_; }
  size_t messageCount() const { std::lock_guard<std::mutex> l(mutex_); return messages_.size(); }
  void close() { ws_.stop(); }

 private:
  ix::WebSocket ws_;
  mutable std::mutex mutex_;
  bool opened_ = false, closed_ = false;
  int closeCode_ = 0;
  std::vector<std::string> messages_;
};

}  // namespace wstest

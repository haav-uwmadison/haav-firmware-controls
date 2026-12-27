// A tiny test harness (no framework to download): TEST(name) registers a case, CHECK* assert, and
// KNOWN_GAP(name, "why") registers a case that asserts the SAFE behaviour the engineering review found missing.
// A known gap that fails is reported but does not fail the run; when the fix lands it passes and the marker can
// be changed to TEST. Run a binary with a name filter as its first argument to run one case.
#pragma once
#include <cstdio>
#include <cstdlib>
#include <functional>
#include <sstream>
#include <string>
#include <vector>

namespace t {

struct Failure { std::string file; int line; std::string message; };
struct Case { std::string name; std::function<void()> body; bool knownGap = false; std::string reason; };
inline std::vector<Case>& cases() { static std::vector<Case> v; return v; }
inline std::vector<Failure>& failures() { static std::vector<Failure> v; return v; }
struct Registrar { Registrar(const char* name, std::function<void()> body, bool gap = false, const char* reason = "") { cases().push_back({name, std::move(body), gap, reason}); } };

inline void fail(const char* file, int line, const std::string& message) { failures().push_back({file, line, message}); }
template <class A, class B> void checkEq(const A& a, const B& b, const char* ea, const char* eb, const char* file, int line) {
  if (a == b) return;
  std::ostringstream os; os << ea << " == " << eb << "  (" << a << " vs " << b << ")";
  fail(file, line, os.str());
}

inline int runAll(int argc, char** argv) {
  const std::string filter = argc > 1 ? argv[1] : "";
  int passed = 0, failed = 0, gaps = 0, fixed = 0, skipped = 0;
  for (const Case& c : cases()) {
    if (!filter.empty() && c.name.find(filter) == std::string::npos) { skipped++; continue; }
    failures().clear();
    try { c.body(); } catch (const std::exception& e) { fail("?", 0, std::string("exception: ") + e.what()); }
    const bool ok = failures().empty();
    if (c.knownGap) {
      if (ok) { fixed++; std::printf("  KNOWN GAP NOW PASSES  %s  (change KNOWN_GAP to TEST)\n", c.name.c_str()); }
      else { gaps++; std::printf("  known gap (fails today)  %s\n      %s\n", c.name.c_str(), c.reason.c_str()); }
      continue;
    }
    if (ok) { passed++; std::printf("  ok    %s\n", c.name.c_str()); continue; }
    failed++;
    std::printf("  FAIL  %s\n", c.name.c_str());
    for (const Failure& f : failures()) std::printf("      %s:%d  %s\n", f.file.c_str(), f.line, f.message.c_str());
  }
  std::printf("%d passed, %d failed, %d known gaps, %d known gaps now passing, %d skipped\n", passed, failed, gaps, fixed, skipped);
  return failed == 0 ? 0 : 1;
}

}  // namespace t

#define T_CAT2(a, b) a##b
#define T_CAT(a, b) T_CAT2(a, b)
#define TEST(name) static void T_CAT(test_, __LINE__)(); static t::Registrar T_CAT(reg_, __LINE__)(name, T_CAT(test_, __LINE__)); static void T_CAT(test_, __LINE__)()
#define KNOWN_GAP(name, reason) static void T_CAT(test_, __LINE__)(); static t::Registrar T_CAT(reg_, __LINE__)(name, T_CAT(test_, __LINE__), true, reason); static void T_CAT(test_, __LINE__)()
#define CHECK(expr) do { if (!(expr)) t::fail(__FILE__, __LINE__, #expr); } while (0)
#define CHECK_EQ(a, b) t::checkEq((a), (b), #a, #b, __FILE__, __LINE__)
#define CHECK_NEAR(a, b, eps) do { const double aa_ = (a), bb_ = (b); if (!(aa_ - bb_ < (eps) && bb_ - aa_ < (eps))) { std::ostringstream os_; os_ << #a << " ~= " << #b << " (" << aa_ << " vs " << bb_ << ")"; t::fail(__FILE__, __LINE__, os_.str()); } } while (0)

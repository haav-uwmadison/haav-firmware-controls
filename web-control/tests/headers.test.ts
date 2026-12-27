// Tests for scripts/write-headers.mjs, which generates the Cloudflare Pages _headers file (the CSP) after the static
// export. They use small fake exports in a temp folder. The real export is checked in CI right after `build:export`
// (see .github/workflows/ci.yml, "Check the generated headers").
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildCsp, checkHeaders, headersFile, inlineScripts, sha256Source, writeHeaders } from "../scripts/write-headers.mjs";

function fakeExport(pages: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "haav-export-"));
  for (const [name, html] of Object.entries(pages)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), html);
  }
  return dir;
}
const page = (...scripts: string[]) => `<html><head></head><body>${scripts.map(s => `<script>${s}</script>`).join("")}<script src="/_next/static/app.js" async></script></body></html>`;

test("inlineScripts: only scripts with a body and no src count", () => {
  const html = `<script>a()</script><script src="/x.js"></script><script src="/y.js" async>ignored()</script><script id="x" type="application/json">{"k":1}</script><script></script>`;
  assert.deepEqual(inlineScripts(html), ["a()", `{"k":1}`]);
});

test("sha256Source is the CSP form of the script's SHA-256", () => {
  const text = "self.__next_f.push([1,\"x\"])";
  assert.equal(sha256Source(text), `'sha256-${createHash("sha256").update(text).digest("base64")}'`);
});

test("buildCsp: scripts only from self and the listed hashes; nothing may frame the page; no eval, no inline scripts", () => {
  const csp = buildCsp(["'sha256-AAA='", "'sha256-BBB='"]);
  const directive = (name: string) => csp.split("; ").find(d => d.startsWith(`${name} `));
  assert.equal(directive("script-src"), "script-src 'self' 'sha256-AAA=' 'sha256-BBB='");
  assert.equal(directive("frame-ancestors"), "frame-ancestors 'none'");
  assert.equal(directive("object-src"), "object-src 'none'");
  assert.equal(directive("default-src"), "default-src 'self'");
  assert.ok(!csp.includes("unsafe-eval"));
  assert.ok(!directive("script-src")!.includes("unsafe-inline"));
  assert.match(directive("connect-src")!, /ws:\/\/127\.0\.0\.1:\*/, "the daemon's loopback WebSocket, on any port");
  assert.ok(!/ws:\/\/\*|wss?:\/\/(?!127|localhost)/.test(directive("connect-src")!), "no other origin to talk to");
  assert.equal(directive("font-src"), "font-src 'self'", "fonts are self-hosted");
  assert.match(directive("img-src")!, /https:\/\/tile\.openstreetmap\.org/, "map tiles");
});

test("headersFile: the policy plus the other protective headers, applied to every path", () => {
  const file = headersFile("default-src 'self'");
  assert.match(file, /^\/\*\n {2}Content-Security-Policy: default-src 'self'\n/m);
  for (const header of ["X-Frame-Options: DENY", "X-Content-Type-Options: nosniff", "Referrer-Policy:", "Strict-Transport-Security:", "Permissions-Policy:"]) assert.ok(file.includes(header), header);
});

test("writeHeaders: hashes every inline script of every page once, and writes _headers into the export", () => {
  const dir = fakeExport({ "index.html": page("one()", "two()"), "agent/index.html": page("two()", "three()"), "404.html": page("one()") });
  try {
    assert.equal(writeHeaders(dir), 3, "three distinct scripts");
    const file = readFileSync(path.join(dir, "_headers"), "utf8");
    for (const s of ["one()", "two()", "three()"]) assert.ok(file.includes(sha256Source(s)), s);
    assert.equal(file.split(sha256Source("two()")).length - 1, 1, "listed once");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("writeHeaders refuses an export without inline scripts, rather than writing a policy that would block the page", () => {
  const dir = fakeExport({ "index.html": "<html><body><script src=\"/a.js\"></script></body></html>" });
  try { assert.throws(() => writeHeaders(dir), /No inline scripts found/); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("writeHeaders refuses a policy line Cloudflare would silently drop (over 2000 characters)", () => {
  const scripts = Array.from({ length: 60 }, (_, i) => `s${i}()`);
  const dir = fakeExport({ "index.html": page(...scripts) });
  try { assert.throws(() => writeHeaders(dir), /Cloudflare Pages allows 2000/); } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("checkHeaders: a fresh export passes; a missing file, a new unhashed inline script, or a weakened policy fail", () => {
  const dir = fakeExport({ "index.html": page("one()") });
  try {
    assert.match(checkHeaders(dir)[0], /_headers is missing/);
    writeHeaders(dir);
    assert.deepEqual(checkHeaders(dir), []);
    writeFileSync(path.join(dir, "index.html"), page("one()", "added_by_a_framework_upgrade()"));
    assert.match(checkHeaders(dir).join("\n"), /inline script is not in the CSP/);
    writeHeaders(dir);
    const file = path.join(dir, "_headers");
    writeFileSync(file, readFileSync(file, "utf8").replace("frame-ancestors 'none'", "frame-ancestors *"));
    assert.match(checkHeaders(dir).join("\n"), /does not forbid framing/);
    writeHeaders(dir);
    writeFileSync(file, readFileSync(file, "utf8").replace("script-src 'self'", "script-src 'self' 'unsafe-eval' 'unsafe-inline'"));
    assert.match(checkHeaders(dir).join("\n"), /unsafe-eval[\s\S]*unsafe-inline|unsafe-inline[\s\S]*unsafe-eval/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

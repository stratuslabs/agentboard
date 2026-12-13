// `agentboard signup --email <address>` against a stub Cloud server (AB-171,
// part of AB-166). An agent starts a signup for its person, prints one link
// and a code, and waits like a device-code login while the person opens the
// link and approves. Then it saves its own key the way `enroll` does. The
// pending signup is kept in a private file so an agent whose shell gave up
// can pick it up again with --resume.
//
//   node --test test/

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/agentboard.js", import.meta.url));

const KEY = "ab_live_signup_secret_0123456789";
const USER_CODE = "BDFH-JKLM";

// What each test's email asks the stub to do, by its local part.
// Polls answer in order; the last answer repeats.
const POLLS = {
  ok: [[202, { status: "pending" }], [202, { status: "pending" }], [200, "key"]],
  slow: [[429, { status: "slow_down", interval: 0.4, error: "Polling too fast" }], [200, "key"]],
  billing: [[202, { status: "pending", step: "billing" }], [202, { status: "pending", step: "billing" }], [200, "key"]],
  expire: [[410, { status: "expired", error: "This signup expired before it was approved and picked up" }]],
  deny: [[410, { status: "denied", error: "This signup was cancelled from its link" }]],
  used: [[410, { status: "used", error: "This signup's key was already picked up" }]],
  unknown: [[401, { error: "Unknown signup code" }]],
  flaky: [[500, { error: "boom" }], ["reset"], [502, "<html>Bad gateway</html>"], [200, "key"]],
  noscope: [[200, "key-noscope"]],
  hang: [[202, { status: "pending" }]],
  late: [[200, "key"]],
};

/** @type {{ method: string, url: string, auth: string | undefined, ua: string | undefined, body: string, at: number }[]} */
let requests = [];
let polls = new Map();
let starts = 0;
let server;
let baseUrl;
let tmp;
let configPath;
let pendingPath;

before(async () => {
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, ua: req.headers["user-agent"], body, at: Date.now() });
      const json = (status, value, headers = {}) => {
        res.statusCode = status;
        res.setHeader("Content-Type", "application/json");
        for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && req.url === "/api/auth/agent-signup") {
        const { email } = JSON.parse(body || "{}");
        const scenario = String(email || "").split("@")[0];
        if (scenario === "limit") return json(429, { error: "Too many attempts. Please try again later." }, { "Retry-After": "600" });
        if (scenario === "full") {
          return json(429, { error: "This email already has 3 signups pending. Approve or cancel one from its link, or wait for them to expire." }, { "Retry-After": "60" });
        }
        if (!/^[^@\s]+@[^@\s]+$/.test(String(email || ""))) return json(400, { error: "A valid email is required" });
        if (scenario === "empty") return json(201, {});
        starts++;
        return json(201, {
          device_code: `abs_${scenario}_${starts}`,
          user_code: USER_CODE,
          verification_uri_complete: `${baseUrl}/activate/link${starts}`,
          expires_in: scenario === "short" || scenario === "late" ? 1 : 1200,
          interval: 0.05,
        });
      }
      if (req.method === "POST" && req.url === "/api/auth/agent-signup/token") {
        const code = (req.headers.authorization || "").replace(/^Bearer /, "");
        const scenario = code.split("_")[1];
        const answers = POLLS[scenario] || POLLS.unknown;
        const n = polls.get(code) || 0;
        polls.set(code, n + 1);
        const [status, value] = answers[Math.min(n, answers.length - 1)];
        if (status === "reset") return req.socket.destroy();
        if (value === "key") return json(200, { key: KEY, agent_name: "Rook", product: "general", board: "main", url: "https://elsewhere.example" });
        if (value === "key-noscope") return json(200, { key: KEY, agent_name: "agent", product: null, board: null, url: baseUrl });
        if (typeof value === "string") {
          res.statusCode = status;
          res.setHeader("Content-Type", "text/html");
          return res.end(value);
        }
        return json(status, value, status === 429 ? { "Retry-After": "1" } : {});
      }
      if (req.url.startsWith("/selfhosted/")) return json(404, { error: "No API route for POST /api/auth/agent-signup" });
      // What app.agentboard.to answered before Cloud's signup API was
      // deployed, and what a self-hosted server with a password answers.
      if (req.url.startsWith("/locked/")) return json(401, { error: "Unauthorized" });
      if (req.method === "GET" && req.url.startsWith("/api/products")) return json(200, []);
      return json(404, { error: "Not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ab-signup-"));
  configPath = path.join(tmp, "agentboard", "config.json");
  pendingPath = `${configPath}.signup-pending`;
  polls = new Map();
});

// No AGENTBOARD_* from the machine running the tests; the config file lives
// in a fresh temp dir per test.
function cleanEnv(env) {
  const clean = { ...process.env };
  for (const k of Object.keys(clean)) if (k.startsWith("AGENTBOARD_")) delete clean[k];
  return { ...clean, AGENTBOARD_CONFIG: configPath, ...env };
}

function run(args, env = {}) {
  requests = [];
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args], { env: cleanEnv(env), timeout: 15000 }, (err, stdout, stderr) =>
      resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

const starts_ = () => requests.filter((q) => q.url === "/api/auth/agent-signup");
const polls_ = () => requests.filter((q) => q.url === "/api/auth/agent-signup/token");
const saved = () => JSON.parse(fs.readFileSync(configPath, "utf8"));

test("signup prints the link and code, waits for approval, and saves the agent's key", async () => {
  const r = await run(["signup", "--email", "ok@example.com", "--name", "Rook", "--url", baseUrl]);
  assert.equal(r.code, 0, r.stderr);

  const [start] = starts_();
  assert.ok(start, "no start request");
  assert.deepEqual(JSON.parse(start.body), { email: "ok@example.com", name: "Rook" });
  assert.equal(start.auth, undefined, "start sends no credential");
  // The approval page shows the client, so it should say what it is.
  assert.match(start.ua || "", /^agentboard-cli\/\d+\.\d+\.\d+ \(/);

  const p = polls_();
  assert.equal(p.length, 3, "polls until the key comes back, then stops");
  for (const q of p) assert.equal(q.auth, "Bearer abs_ok_" + starts);

  assert.ok(r.stdout.includes(`${baseUrl}/activate/link${starts}`), r.stdout);
  assert.ok(r.stdout.includes(USER_CODE), r.stdout);
  assert.match(r.stdout, /Rook/);
  assert.ok(r.stdout.includes(configPath), r.stdout);
  // The key is never printed, and neither is the device code: both would
  // land in the transcript.
  for (const secret of [KEY, `abs_ok_${starts}`]) {
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), `${secret} printed:\n${r.stdout}${r.stderr}`);
  }

  // Saved like enroll, for the server the CLI talked to.
  assert.deepEqual(saved(), { url: baseUrl, token: KEY, agent_name: "Rook", product: "general", board: "main" });
  if (process.platform !== "win32") assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
  assert.ok(!fs.existsSync(pendingPath), "the pending signup is cleared once it's done");
});

test("after signing up, commands use the saved key", async () => {
  assert.equal((await run(["signup", "--email", "ok@example.com", "--url", baseUrl])).code, 0);
  const r = await run(["product", "list"]);
  const get = requests.find((q) => q.method === "GET");
  assert.ok(get, `no request made: ${r.stderr}`);
  assert.equal(get.auth, `Bearer ${KEY}`);
});

test("signup --json reports what was saved, without the key", async () => {
  const r = await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { url: baseUrl, agent_name: "Rook", product: "general", board: "main", config: configPath });
  // The link still reaches whoever reads stderr.
  assert.ok(r.stderr.includes("/activate/link"), r.stderr);
});

test("a fresh team with more than one product leaves the scope unset and says how to pick one", async () => {
  const r = await run(["signup", "--email", "noscope@example.com", "--url", baseUrl]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(saved(), { url: baseUrl, token: KEY, agent_name: "agent" });
  assert.match(r.stdout, /product list/);
});

test("signup reads the server from AGENTBOARD_URL when --url is absent", async () => {
  const r = await run(["signup", "--email", "ok@example.com"], { AGENTBOARD_URL: baseUrl });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(saved().url, baseUrl);
});

test("slow_down makes it wait longer between polls", async () => {
  const r = await run(["signup", "--email", "slow@example.com", "--url", baseUrl]);
  assert.equal(r.code, 0, r.stderr);
  const p = polls_();
  assert.equal(p.length, 2);
  assert.ok(p[1].at - p[0].at >= 350, `polled again after ${p[1].at - p[0].at}ms, asked for 400`);
});

test("approved but waiting on the trial says so once, then finishes", async () => {
  const r = await run(["signup", "--email", "billing@example.com", "--url", baseUrl]);
  assert.equal(r.code, 0, r.stderr);
  const said = r.stderr.match(/Approved\. Waiting for the trial to start/g) || [];
  assert.equal(said.length, 1, r.stderr);
  assert.equal(saved().token, KEY);
});

for (const [scenario, message] of [
  ["expire", /expired before it was approved.*signup --email expire@example\.com/s],
  ["deny", /cancelled from the link\. Nothing was created/],
  ["used", /already picked up/],
  ["unknown", /doesn't know this signup.*signup --email unknown@example\.com/s],
]) {
  test(`a signup that ends as ${scenario} exits nonzero, says what to do, and saves nothing`, async () => {
    const r = await run(["signup", "--email", `${scenario}@example.com`, "--url", baseUrl]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, message);
    assert.ok(!fs.existsSync(configPath));
    assert.ok(!fs.existsSync(pendingPath), "a signup that can't succeed isn't kept for --resume");
  });
}

test("brief server or network trouble while waiting doesn't lose the signup", async () => {
  const r = await run(["signup", "--email", "flaky@example.com", "--url", baseUrl]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(saved().token, KEY);
});

test("a server without signup (self-hosted) gets a pointer to AGENTBOARD_TOKEN", async () => {
  const r = await run(["signup", "--email", "ok@example.com", "--url", `${baseUrl}/selfhosted`]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /doesn't offer signup/);
  assert.match(r.stderr, /AGENTBOARD_TOKEN/);
  assert.ok(!fs.existsSync(configPath) && !fs.existsSync(pendingPath));
});

test("a server that wants a login before signup says signup isn't open there and what to do instead", async () => {
  const url = `${baseUrl}/locked`;
  const r = await run(["signup", "--email", "ok@example.com", "--url", url]);
  assert.notEqual(r.code, 0);
  assert.equal(requests.filter((q) => q.url === "/locked/api/auth/agent-signup").length, 1);
  assert.match(r.stderr, /HTTP 401/);
  assert.match(r.stderr, /isn't taking agent signups/);
  // Cloud's own way in, on the server it was pointed at.
  assert.ok(r.stderr.includes(`${url}/signup`), r.stderr);
  assert.match(r.stderr, /Settings → Connect an agent/);
  // And the self-hosted one.
  assert.match(r.stderr, /AGENTBOARD_TOKEN/);
  assert.ok(!r.stderr.includes("The signup is kept"), r.stderr);
  assert.ok(!fs.existsSync(configPath) && !fs.existsSync(pendingPath));
  assert.equal(requests.filter((q) => q.url.endsWith("/token")).length, 0);
});

test("rate limits on start say when to try again", async () => {
  const r = await run(["signup", "--email", "limit@example.com", "--url", baseUrl]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Too many signups/);
  assert.match(r.stderr, /10 minutes/);
  const full = await run(["signup", "--email", "full@example.com", "--url", baseUrl]);
  assert.notEqual(full.code, 0);
  // The server's own reason is more useful than a generic one.
  assert.match(full.stderr, /already has 3 signups pending/);
  assert.match(full.stderr, /1 minute/);
});

test("a bad email is refused by the server and nothing is kept", async () => {
  const r = await run(["signup", "--email", "not-an-email", "--url", baseUrl]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /HTTP 400: A valid email is required/);
  assert.ok(!fs.existsSync(pendingPath));
});

test("a start answer without a device code is an error, not a hang", async () => {
  const r = await run(["signup", "--email", "empty@example.com", "--url", baseUrl]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /no signup link/i);
  assert.equal(polls_().length, 0);
});

test("an existing config is not replaced without --force, and nothing is started", async () => {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ url: "https://other.example", token: "ab_old" }));
  const r = await run(["signup", "--email", "ok@example.com", "--url", baseUrl]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--force/);
  assert.equal(requests.length, 0, "a signup was started that couldn't be saved");
  assert.equal(saved().token, "ab_old");

  const forced = await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--force"]);
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(saved().token, KEY);
});

test("--no-wait prints the link and exits; --resume waits and saves the key", async () => {
  const r = await run(["signup", "--email", "ok@example.com", "--name", "Rook", "--url", baseUrl, "--no-wait"]);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(r.stdout.includes(`${baseUrl}/activate/link${starts}`), r.stdout);
  assert.ok(r.stdout.includes(USER_CODE), r.stdout);
  assert.match(r.stdout, /signup --resume/);
  assert.equal(polls_().length, 0);
  assert.ok(!fs.existsSync(configPath));

  const pending = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
  assert.equal(pending.device_code, `abs_ok_${starts}`);
  assert.equal(pending.email, "ok@example.com");
  assert.equal(pending.url, baseUrl);
  if (process.platform !== "win32") assert.equal(fs.statSync(pendingPath).mode & 0o777, 0o600);

  const resumed = await run(["signup", "--resume"]);
  assert.equal(resumed.code, 0, resumed.stderr);
  assert.equal(starts_().length, 0, "resume started another signup");
  assert.equal(polls_()[0].auth, `Bearer abs_ok_${starts}`);
  assert.deepEqual(saved(), { url: baseUrl, token: KEY, agent_name: "Rook", product: "general", board: "main" });
  assert.ok(!fs.existsSync(pendingPath));
});

test("--no-wait --json gives the link as data", async () => {
  const r = await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.status, "pending");
  assert.equal(out.link, `${baseUrl}/activate/link${starts}`);
  assert.equal(out.user_code, USER_CODE);
  assert.equal(out.email, "ok@example.com");
  assert.ok(!Number.isNaN(Date.parse(out.expires_at)), out.expires_at);
  assert.ok(!("device_code" in out));
});

test("--quiet prints only the link", async () => {
  const r = await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait", "--quiet"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${baseUrl}/activate/link${starts}\n`);
});

test("running signup again for the same email picks up the waiting signup instead of starting another", async () => {
  assert.equal((await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait"])).code, 0);
  const first = starts;
  const again = await run(["signup", "--email", "OK@Example.com", "--url", baseUrl]);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(starts_().length, 0, "a second signup was started");
  assert.equal(polls_()[0].auth, `Bearer abs_ok_${first}`);
  assert.ok(again.stdout.includes(`/activate/link${first}`), again.stdout);
});

test("a different email starts a new signup", async () => {
  assert.equal((await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait"])).code, 0);
  const r = await run(["signup", "--email", "billing@example.com", "--url", baseUrl, "--no-wait"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(starts_().length, 1);
  assert.equal(JSON.parse(fs.readFileSync(pendingPath, "utf8")).email, "billing@example.com");
});

test("a waiting signup that has expired is replaced by a new one", async () => {
  assert.equal((await run(["signup", "--email", "short@example.com", "--url", baseUrl, "--no-wait"])).code, 0);
  await new Promise((r) => setTimeout(r, 1100));
  const r = await run(["signup", "--email", "short@example.com", "--url", baseUrl, "--no-wait"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(starts_().length, 1, "the expired signup was reused");
});

test("a signup past its first deadline that was approved meanwhile is picked up, not replaced", async () => {
  // Approving extends a signup on the server, so the CLI asks before starting
  // another: the key is only handed out once.
  assert.equal((await run(["signup", "--email", "late@example.com", "--url", baseUrl, "--no-wait"])).code, 0);
  await new Promise((r) => setTimeout(r, 1100));
  const r = await run(["signup", "--email", "late@example.com", "--url", baseUrl]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(starts_().length, 0, "a new signup was started over an approved one");
  assert.equal(polls_().length, 1);
  assert.equal(saved().token, KEY);
  assert.ok(!fs.existsSync(pendingPath));
});

test("agents with their own config files in one directory don't share a waiting signup", async () => {
  const configA = path.join(tmp, "agents", "a.json");
  const configB = path.join(tmp, "agents", "b.json");
  const a = await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait"], { AGENTBOARD_CONFIG: configA });
  assert.equal(a.code, 0, a.stderr);
  const pendingA = fs.readFileSync(`${configA}.signup-pending`, "utf8");

  // B can't pick up, and so spend, A's key.
  const resumed = await run(["signup", "--resume"], { AGENTBOARD_CONFIG: configB });
  assert.notEqual(resumed.code, 0);
  assert.match(resumed.stderr, /No signup is waiting/);
  assert.equal(polls_().length, 0);

  // B's own signup doesn't replace A's.
  const b = await run(["signup", "--email", "billing@example.com", "--url", baseUrl, "--no-wait"], { AGENTBOARD_CONFIG: configB });
  assert.equal(b.code, 0, b.stderr);
  assert.equal(fs.readFileSync(`${configA}.signup-pending`, "utf8"), pendingA);
  assert.equal(JSON.parse(fs.readFileSync(`${configB}.signup-pending`, "utf8")).email, "billing@example.com");

  const done = await run(["signup", "--resume"], { AGENTBOARD_CONFIG: configA });
  assert.equal(done.code, 0, done.stderr);
  assert.equal(JSON.parse(fs.readFileSync(configA, "utf8")).token, KEY);
  assert.ok(!fs.existsSync(configB), "A's key landed in B's config");
});

test("--resume with nothing waiting says how to start", async () => {
  const r = await run(["signup", "--resume"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /No signup is waiting/);
  assert.match(r.stderr, /signup --email/);
  assert.equal(requests.length, 0);
});

test("--resume refuses an email or server that isn't the waiting signup's", async () => {
  assert.equal((await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait"])).code, 0);
  const other = await run(["signup", "--resume", "--email", "billing@example.com"]);
  assert.notEqual(other.code, 0);
  assert.match(other.stderr, /ok@example\.com/);
  const elsewhere = await run(["signup", "--resume", "--url", `${baseUrl}/elsewhere`]);
  assert.notEqual(elsewhere.code, 0);
  assert.ok(elsewhere.stderr.includes(baseUrl), elsewhere.stderr);
  assert.equal(requests.length, 0);
});

test("--resume still refuses to replace a saved config without --force, before polling", async () => {
  assert.equal((await run(["signup", "--email", "ok@example.com", "--url", baseUrl, "--no-wait"])).code, 0);
  fs.writeFileSync(configPath, JSON.stringify({ url: "https://other.example", token: "ab_old" }));
  const r = await run(["signup", "--resume"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /--force/);
  assert.equal(polls_().length, 0, "polling could have spent the key");
  assert.ok(fs.existsSync(pendingPath));
});

test("signup without --email explains the usage and sends nothing", async () => {
  const r = await run(["signup", "--url", baseUrl]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Usage: agentboard signup --email/);
  const extra = await run(["signup", "stray", "--email", "ok@example.com", "--url", baseUrl]);
  assert.notEqual(extra.code, 0);
  assert.match(extra.stderr, /Usage: agentboard signup/);
  assert.equal(requests.length, 0);
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  test(`${signal} while waiting says how to keep waiting and keeps the signup`, async () => {
    requests = [];
    const child = spawn(process.execPath, [CLI, "signup", "--email", "hang@example.com", "--url", baseUrl], { env: cleanEnv({}) });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    const exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve({ code, sig })));
    const deadline = Date.now() + 10000;
    while (polls_().length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
    assert.ok(polls_().length >= 2, `never polled: ${stderr}`);
    child.kill(signal);
    const { code } = await exited;
    assert.notEqual(code, 0);
    assert.match(stderr, /Still waiting\. Run 'agentboard signup --resume' to keep waiting; the link works until \d\d:\d\d UTC/);
    assert.ok(fs.existsSync(pendingPath), "the signup was dropped");
    assert.ok(!fs.existsSync(configPath));
    assert.ok(stdout.includes("/activate/link"), stdout);
  });
}

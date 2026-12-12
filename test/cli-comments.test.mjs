// Comments from the CLI (AB-83), against a stub server.
//
// - `notes <id> --append` posts its text as a comment and leaves the
//   description alone, so progress updates stop piling into it.
// - On a server from before comments, --append still works the old way, by
//   adding to the description, and says so.
// - `comment list` and `comment add` read and write a card's comments.
// - `notes <id>` still prints only the description, with a hint on stderr
//   when the card has comments.
//
//   node --test test/

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../cli/agentboard.js", import.meta.url));

const CARD = { id: 7, key: "AB-7", title: "Seven", description: "Short summary.", comment_total: 2 };
const COMMENTS = [
  {
    id: 11, card_id: 7, body: "Found it: the session cookie expired early.", created_at: "2026-12-08T19:40:00.000Z",
    author_id: 3, author_name: "Nova", author_type: "agent", author_color: "#3B82F6", author_avatar_url: null,
  },
  {
    id: 12, card_id: 7, body: "Nice.\nShip it.", created_at: "2026-12-08T20:01:00.000Z",
    author_id: 1, author_name: "Dylan", author_type: "human", author_color: "#EF4444", author_avatar_url: null,
  },
];

// How the stub answers POST /api/cards/7/comments.
//   "ok": 201 with a comment. "no-route": the JSON 404 a server without the
//   route gives. "html-404": an older server's HTML 404. "no-author": a 400.
let mode = "ok";
/** @type {{ method: string, url: string, body: unknown, agent: string | undefined, client: string | undefined }[]} */
let requests = [];
let server;
let baseUrl;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({
        method: req.method, url: req.url, body,
        agent: req.headers["x-agent-name"], client: req.headers["x-agentboard-client"],
      });
      res.setHeader("Content-Type", "application/json");
      const reply = (status, data) => {
        res.statusCode = status;
        res.end(JSON.stringify(data));
      };
      if (req.url === "/api/cards/7" && req.method === "GET") return reply(200, CARD);
      if (req.url === "/api/cards/7" && req.method === "PATCH") return reply(200, { ...CARD, ...body });
      if (req.url === "/api/cards/7/comments" && req.method === "GET") {
        return mode === "no-route"
          ? reply(404, { error: "No API route for GET /api/cards/7/comments" })
          : reply(200, mode === "empty" ? [] : COMMENTS);
      }
      if (req.url === "/api/cards/7/comments" && req.method === "POST") {
        if (mode === "no-route") return reply(404, { error: "No API route for POST /api/cards/7/comments" });
        if (mode === "html-404") {
          res.statusCode = 404;
          res.setHeader("Content-Type", "text/html");
          return res.end("<!DOCTYPE html><html><body>404: This page could not be found.</body></html>");
        }
        if (mode === "no-author") return reply(400, { error: "Comments need an author." });
        return reply(201, {
          id: 13, card_id: 7, body: body.body, created_at: "2026-12-08T20:30:00.000Z",
          author_id: 3, author_name: "Nova", author_type: "agent", author_color: "#3B82F6", author_avatar_url: null,
        });
      }
      return reply(404, { error: "Card not found" });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(() => new Promise((r) => server.close(r)));

function run(args, { agent = "", serverMode = "ok" } = {}) {
  requests = [];
  mode = serverMode;
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [CLI, ...args],
      { env: { ...process.env, AGENTBOARD_URL: baseUrl, AGENTBOARD_TOKEN: "", AGENTBOARD_AGENT_NAME: agent } },
      (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }),
    );
  });
}

const calls = () => requests.map((r) => `${r.method} ${r.url}`);

test("notes --append posts the text as a comment and never touches the description", async () => {
  const r = await run(["notes", "7", "--append", "Found the cause."], { agent: "Nova" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(calls(), ["GET /api/cards/7", "POST /api/cards/7/comments"]);
  const post = requests[1];
  assert.deepEqual(post.body, { body: "Found the cause." });
  assert.equal(post.agent, "Nova", "the comment is filed under AGENTBOARD_AGENT_NAME");
  assert.ok(!requests.some((q) => q.method === "PATCH"), "no description write");
  assert.match(r.stdout, /AB-7/);
  assert.match(r.stdout, /Nova/);
});

test("the CLI names itself, so the feed can tag an agent's comment \"via CLI\"", async () => {
  const appended = await run(["notes", "7", "--append", "Found the cause."], { agent: "Nova" });
  assert.equal(appended.code, 0, appended.stderr);
  const sent = [...requests];
  const added = await run(["comment", "add", "7", "Looks right"], { agent: "Nova" });
  assert.equal(added.code, 0, added.stderr);
  sent.push(...requests);
  assert.ok(sent.some((q) => q.method === "POST"), "posted a comment");
  for (const q of sent) assert.equal(q.client, "cli", `${q.method} ${q.url}`);
});

test("notes --append --quiet prints the card key, and --json the comment", async () => {
  const quiet = await run(["notes", "7", "--append", "x", "--quiet"]);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.stdout, "AB-7\n");

  const json = await run(["notes", "7", "--append", "x", "--json"]);
  assert.equal(json.code, 0, json.stderr);
  const comment = JSON.parse(json.stdout);
  assert.equal(comment.id, 13);
  assert.equal(comment.body, "x");
});

test("notes --append with no text is refused before anything is sent", async () => {
  for (const text of ["", "   "]) {
    const r = await run(["notes", "7", "--append", text]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /--append has no text/);
    assert.deepEqual(requests, []);
  }
});

test("on a server without comments, --append adds to the description as before, and says so", async () => {
  for (const serverMode of ["no-route", "html-404"]) {
    const r = await run(["notes", "7", "--append", "Older server."], { serverMode });
    assert.equal(r.code, 0, `${serverMode}: ${r.stderr}`);
    assert.deepEqual(calls(), ["GET /api/cards/7", "POST /api/cards/7/comments", "PATCH /api/cards/7"]);
    assert.deepEqual(requests[2].body, { description: "Short summary.\nOlder server." });
    assert.match(r.stderr, /doesn't have comments/);
  }
});

test("a refused comment is an error, not a quiet write to the description", async () => {
  const r = await run(["notes", "7", "--append", "Who am I?"], { serverMode: "no-author" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /Comments need an author/);
  assert.ok(!requests.some((q) => q.method === "PATCH"));
});

test("--append on a card that doesn't exist fails before posting", async () => {
  const r = await run(["notes", "404", "--append", "hi"]);
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /404/);
  assert.deepEqual(calls(), ["GET /api/cards/404"]);
});

test("notes <id> prints only the description, with a pointer to the comments", async () => {
  const r = await run(["notes", "7"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "Short summary.\n");
  assert.match(r.stderr, /2 comments/);
  assert.match(r.stderr, /agentboard comment list AB-7/);
});

test("comment list prints each comment with its author, agent or person", async () => {
  const r = await run(["comment", "list", "7"]);
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(calls(), ["GET /api/cards/7/comments"]);
  assert.match(r.stdout, /Nova \(agent\)/);
  assert.match(r.stdout, /Dylan \(person\)/);
  assert.match(r.stdout, /Found it: the session cookie expired early\./);
  assert.match(r.stdout, /Ship it\./);
  assert.ok(r.stdout.indexOf("Nova") < r.stdout.indexOf("Dylan"), "oldest first");
});

test("comment list --json and --quiet", async () => {
  const json = await run(["comment", "list", "7", "--json"]);
  assert.deepEqual(JSON.parse(json.stdout).map((c) => c.id), [11, 12]);
  const quiet = await run(["comment", "list", "7", "--quiet"]);
  assert.equal(quiet.stdout, "11\n12\n");
  const empty = await run(["comment", "list", "7"], { serverMode: "empty" });
  assert.equal(empty.stdout, "(no comments)\n");
});

test("comment add posts the rest of the line as one comment", async () => {
  const r = await run(["comment", "add", "7", "Looks", "right", "to", "me"], { agent: "Nova" });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(calls(), ["POST /api/cards/7/comments"]);
  assert.deepEqual(requests[0].body, { body: "Looks right to me" });
  assert.equal(requests[0].agent, "Nova");
});

test("comment add on a server without comments says to update it", async () => {
  const r = await run(["comment", "add", "7", "hi"], { serverMode: "no-route" });
  assert.notEqual(r.code, 0);
  assert.match(r.stderr, /doesn't have comments/);
  assert.ok(!requests.some((q) => q.method === "PATCH"));
});

test("bad comment usage fails before anything is sent", async () => {
  for (const args of [["comment"], ["comment", "nope", "7"], ["comment", "add", "7"], ["comment", "add", "7", "  "],
    ["comment", "list"], ["comment", "add", "not an id", "text"]]) {
    const r = await run(args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.deepEqual(requests, [], args.join(" "));
  }
});

test("help says --append posts a comment", async () => {
  const notes = await run(["notes", "--help"]);
  assert.match(notes.stdout, /comment/i);
  const comment = await run(["comment", "add", "--help"]);
  assert.equal(comment.code, 0, comment.stderr);
  assert.match(comment.stdout, /comment add <card-id> <text>/);
});

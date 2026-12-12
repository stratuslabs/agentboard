// Comments on cards (AB-83) through the real route handlers. Updates go in a
// comments feed under the description instead of piling into it, and both
// people and agents can comment.
//
// - The server decides who wrote a comment, never the body: the agent a
//   credential belongs to, else the X-Agent-Name header, else the signed-in
//   person's profile member. With none of those it's a 400 and nothing is
//   stored.
// - A comment keeps its author's name and type, so it still says who wrote
//   it, agent or person, after that member is removed.
// - Posting a comment never touches the description, and bumps the card so
//   board deltas and the realtime stream see it.
//
//   AGENTBOARD_TEST_DATABASE_URL=postgres://... node --test test/
//
// Skipped without it. The handlers run in-process against a schema of their
// own, dropped at the end.

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";

const require = createRequire(import.meta.url);
const URL_VAR = "AGENTBOARD_TEST_DATABASE_URL";
const url = process.env[URL_VAR];
const skip = url ? false : `set ${URL_VAR} to run`;
const SCHEMA = `comments_test_${process.pid}`;
const PROFILE_KEY = "agentboard-profile-member-id";

let api;
let end;
let db;
let configure;
let tenant;
const A = {};
const B = {};

// Who a request acts as, from test headers: the team, the signed-in user (if
// any) and the agent member the credential names (if any).
const resolver = {
  fromRequest: async (request) => {
    const user = request.headers.get("x-test-user");
    const member = request.headers.get("x-test-member");
    return {
      teamId: Number(request.headers.get("x-test-team")),
      userId: user === null ? null : Number(user),
      memberId: member === null ? null : Number(member),
    };
  },
};

async function call(handler, { method = "GET", path = "/api/x", body, id, team = A, headers = {} } = {}) {
  const { NextRequest } = api.next;
  const request = new NextRequest(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json", "x-test-team": String(team.id), ...headers },
    body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
  });
  const response = id === undefined
    ? await handler(request)
    : await handler(request, { params: Promise.resolve({ id: String(id) }) });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, data };
}

const load = (path) => import(new URL(`../src/app/api/${path}/route.ts`, import.meta.url).href);

const list = (id, opts = {}) => call(api.comments.GET, { id, path: `/api/cards/${id}/comments`, ...opts });
const post = (id, body, opts = {}) =>
  call(api.comments.POST, { method: "POST", id, path: `/api/cards/${id}/comments`, body, ...opts });
const asAgent = (name) => ({ headers: { "x-agent-name": name } });
const asUser = (userId) => ({ headers: { "x-test-user": String(userId) } });

const stored = async (cardId) =>
  (await db.query("SELECT body, author_name, author_type FROM comments WHERE card_id = $1 ORDER BY id", [cardId])).rows;
const cardRow = async (cardId) =>
  (await db.query("SELECT description, updated_at FROM cards WHERE id = $1", [cardId])).rows[0];

async function newCard(team = A, extra = {}) {
  const r = await call(api.cards.POST, {
    method: "POST", team, path: "/api/cards", body: { column_id: team.column.id, title: "Ship comments", ...extra },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data;
}

async function newMember(team, name, type) {
  const r = await call(api.members.POST, { method: "POST", team, path: "/api/members", body: { name, type } });
  assert.ok(r.status === 201 || r.status === 200, JSON.stringify(r.data));
  return r.data;
}

async function setProfile(team, userId, memberId) {
  await db.query(
    `INSERT INTO user_preferences (team_id, user_id, key, value) VALUES ($1, $2, $3, $4)
     ON CONFLICT (team_id, user_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [team.id, userId, PROFILE_KEY, JSON.stringify(memberId)],
  );
}

function expectError(r, status, pattern) {
  assert.equal(r.status, status, JSON.stringify(r.data));
  if (pattern) assert.match(r.data.error, pattern);
}

before(async () => {
  if (skip) return;
  const pg = require("pg");
  const BasePool = pg.Pool;
  pg.Pool = class ScopedPool extends BasePool {
    constructor(options) {
      super(options);
      this.on("connect", (client) => {
        client.query(`SET search_path TO ${SCHEMA}`).catch(() => {});
      });
    }
  };
  process.env.POSTGRES_URL = url;
  process.env.POSTGRES_POOL_MAX = process.env.TEST_POOL_MAX || "5";

  register("./support/ts-loader.mjs", import.meta.url);
  ({ end, db } = require("../src/lib/sql.js"));
  await db.query(`CREATE SCHEMA ${SCHEMA}`);

  tenant = await import(new URL("../src/lib/tenant.ts", import.meta.url).href);
  ({ configure } = await import(new URL("../src/configure.ts", import.meta.url).href));
  api = {
    next: require("next/server.js"),
    orgs: await load("orgs"),
    products: await load("products"),
    board: await load("board"),
    cards: await load("cards"),
    card: await load("cards/[id]"),
    members: await load("members"),
    member: await load("members/[id]"),
    comments: await load("cards/[id]/comments"),
  };

  const selfHosted = await tenant.resolveTenant(new Request("http://localhost/"));
  A.id = selfHosted.teamId;
  B.id = (await db.query("INSERT INTO teams (name, slug) VALUES ('Team B', 'team-b') RETURNING id")).rows[0].id;
  const { ensureTeamDefaults } = require("../src/lib/tenancy.js");
  await ensureTeamDefaults((t, v) => db.query(t, v), B.id);
  configure({ tenant: resolver });

  for (const team of [A, B]) {
    const org = await call(api.orgs.POST, { method: "POST", team, path: "/api/orgs", body: { name: "Acme" } });
    const product = await call(api.products.POST, {
      method: "POST", team, path: "/api/products", body: { org_id: org.data.id, name: "Widget" },
    });
    const board = await call(api.board.GET, { team, path: `/api/board?product_id=${product.data.id}` });
    team.column = board.data.columns[0];
  }
});

afterEach(() => {
  if (skip) return;
  configure({ tenant: resolver });
});

after(async () => {
  if (skip || !end) return;
  configure({});
  await db.query(`DROP SCHEMA ${SCHEMA} CASCADE`);
  await end();
});

test("a card starts with no comments", { skip }, async () => {
  const card = await newCard();
  const r = await list(card.id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data, []);
});

test("an agent's comment is filed under the agent and leaves the description alone", { skip }, async () => {
  const card = await newCard(A, { description: "Short summary." });
  const before = await cardRow(card.id);
  await new Promise((r) => setTimeout(r, 5));

  const r = await post(card.id, { body: "Found it: the session cookie expired early." }, asAgent("Nova"));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.card_id, card.id);
  assert.equal(r.data.body, "Found it: the session cookie expired early.");
  assert.equal(r.data.author_name, "Nova");
  assert.equal(r.data.author_type, "agent");
  assert.ok(Number.isInteger(r.data.author_id), "the agent was registered as a member");
  assert.ok(r.data.created_at, "has a timestamp");

  const after = await cardRow(card.id);
  assert.equal(after.description, "Short summary.", "the description is unchanged");
  assert.ok(after.updated_at > before.updated_at, "a comment bumps the card, so board deltas pick it up");
});

test("a comment says where it came from: the CLI, the web app or the API", { skip }, async () => {
  // The feed tags an agent's comment "via CLI" or "via API" (AB-83 design).
  // The client names itself in X-AgentBoard-Client; it's a label, not a
  // credential, so anything unknown is just "api".
  const card = await newCard();
  const nova = (client) => ({ headers: { "x-agent-name": "Nova", ...(client ? { "x-agentboard-client": client } : {}) } });
  const mina = await newMember(A, "Mina", "human");
  await setProfile(A, 41, mina.id);

  const sent = [
    await post(card.id, { body: "from the CLI" }, nova("cli")),
    await post(card.id, { body: "from a script" }, nova()),
    await post(card.id, { body: "from the app" }, { headers: { "x-test-user": "41", "x-agentboard-client": "web" } }),
    await post(card.id, { body: "from somewhere" }, nova("<script>")),
    await post(card.id, { body: "shouting" }, nova(" CLI ")),
  ];
  for (const r of sent) assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.deepEqual(sent.map((r) => r.data.source), ["cli", "api", "web", "api", "cli"]);

  const listed = await list(card.id);
  assert.deepEqual(listed.data.map((c) => c.source), ["cli", "api", "web", "api", "cli"]);
});

test("comments list oldest first, by id or readable key", { skip }, async () => {
  const card = await newCard();
  for (const body of ["one", "two", "three"]) {
    assert.equal((await post(card.id, { body }, asAgent("Nova"))).status, 201);
  }
  assert.ok(card.key, "the card has a key like AB-1");
  for (const ref of [card.id, card.key, card.key.toLowerCase()]) {
    const r = await list(ref);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.map((c) => c.body), ["one", "two", "three"]);
  }
  const byKey = await post(card.key, { body: "four" }, asAgent("Nova"));
  assert.equal(byKey.status, 201, JSON.stringify(byKey.data));
  assert.equal(byKey.data.card_id, card.id);
});

test("a person's comment is filed under their profile member", { skip }, async () => {
  const card = await newCard();
  const dylan = await newMember(A, "Dylan", "human");
  await setProfile(A, 7, dylan.id);

  const r = await post(card.id, { body: "Looks right to me." }, asUser(7));
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.author_id, dylan.id);
  assert.equal(r.data.author_name, "Dylan");
  assert.equal(r.data.author_type, "human");
  assert.equal(r.data.author_color, dylan.color);
});

test("an agent's own credential names the author, not the X-Agent-Name claim", { skip }, async () => {
  const card = await newCard();
  const remy = await newMember(A, "Remy", "agent");
  const r = await post(card.id, { body: "Progress." }, {
    headers: { "x-test-member": String(remy.id), "x-agent-name": "Somebody Else" },
  });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.author_id, remy.id);
  assert.equal(r.data.author_name, "Remy");
  const { rows } = await db.query("SELECT 1 FROM members WHERE team_id = $1 AND name = 'Somebody Else'", [A.id]);
  assert.equal(rows.length, 0, "the claimed name was not registered");
});

test("an agent name outranks the signed-in person, as on card writes", { skip }, async () => {
  const card = await newCard();
  const dylan = await newMember(A, "Dylan", "human");
  await setProfile(A, 8, dylan.id);
  const r = await post(card.id, { body: "From a script." }, { headers: { "x-test-user": "8", "x-agent-name": "Atlas" } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.author_name, "Atlas");
  assert.equal(r.data.author_type, "agent");
});

test("with no one to file it under, a comment is refused and nothing is stored", { skip }, async () => {
  const card = await newCard();
  // An API key with no agent and no person behind it.
  const noOne = await post(card.id, { body: "Who am I?" });
  expectError(noOne, 400, /X-Agent-Name|AGENTBOARD_AGENT_NAME/);
  // A signed-in person who hasn't set up a profile yet.
  const noProfile = await post(card.id, { body: "Who am I?" }, asUser(99));
  expectError(noProfile, 400, /profile/i);
  // A blank agent name is no name.
  const blank = await post(card.id, { body: "Who am I?" }, asAgent("   "));
  expectError(blank, 400);
  assert.deepEqual(await stored(card.id), []);
});

test("a profile that points at another team's member, or a removed one, doesn't count", { skip }, async () => {
  const card = await newCard();
  const theirs = await newMember(B, "Outsider", "human");
  await setProfile(A, 11, theirs.id);
  expectError(await post(card.id, { body: "hi" }, asUser(11)), 400, /profile/i);

  await db.query(
    `INSERT INTO user_preferences (team_id, user_id, key, value) VALUES ($1, 12, $2, 'not a number')`,
    [A.id, PROFILE_KEY],
  );
  expectError(await post(card.id, { body: "hi" }, asUser(12)), 400, /profile/i);
  assert.deepEqual(await stored(card.id), []);
});

test("the body must be non-blank text without NUL, up to the limit", { skip }, async () => {
  const card = await newCard();
  const bad = [
    [{}, /body/],
    [{ body: null }, /body/],
    [{ body: 42 }, /body must be a string/],
    [{ body: true }, /body must be a string/],
    [{ body: "" }, /empty/],
    [{ body: "  \n\t " }, /empty/],
    [{ body: "a\u0000b" }, /NUL/],
    [{ body: "x".repeat(50001) }, /50000/],
    [[], /JSON object/],
    ["not json{", /JSON/],
  ];
  for (const [body, pattern] of bad) {
    expectError(await post(card.id, body, asAgent("Nova")), 400, pattern);
  }
  assert.deepEqual(await stored(card.id), []);
  const { rows } = await db.query("SELECT 1 FROM members WHERE team_id = $1 AND LOWER(name) = 'nova'", [A.id]);
  assert.ok(rows.length <= 1, "a refused comment registers nobody new");

  const atLimit = await post(card.id, { body: "x".repeat(50000) }, asAgent("Nova"));
  assert.equal(atLimit.status, 201, JSON.stringify(atLimit.data));
  const markdown = "  indented first line\n\n- a list\n";
  const kept = await post(card.id, { body: markdown }, asAgent("Nova"));
  assert.equal(kept.data.body, markdown, "the text is stored as sent");
});

test("a card that doesn't exist, or is another team's, is a 404 and nothing is stored", { skip }, async () => {
  const theirs = await newCard(B);
  for (const ref of [theirs.id, "999999", "ZZ-999"]) {
    expectError(await list(ref), 404);
    expectError(await post(ref, { body: "hi" }, asAgent("Nova")), 404);
  }
  expectError(await list("12abc"), 404);
  assert.deepEqual(await stored(theirs.id), []);
  const { rows } = await db.query("SELECT 1 FROM members WHERE team_id = $1 AND name = 'Nova'", [B.id]);
  assert.equal(rows.length, 0, "no agent was registered in the other team");
});

test("one team never sees another team's comments", { skip }, async () => {
  const theirs = await newCard(B);
  assert.equal((await post(theirs.id, { body: "team B only" }, { team: B, headers: { "x-agent-name": "Bee" } })).status, 201);
  expectError(await list(theirs.id, { team: A }), 404);
  const r = await list(theirs.id, { team: B });
  assert.deepEqual(r.data.map((c) => c.body), ["team B only"]);
});

test("a comment still says who wrote it after that member is removed", { skip }, async () => {
  const card = await newCard();
  const temp = await newMember(A, "Temp Agent", "agent");
  assert.equal((await post(card.id, { body: "before removal" }, { headers: { "x-test-member": String(temp.id) } })).status, 201);
  const removed = await call(api.member.DELETE, { method: "DELETE", id: temp.id, path: `/api/members/${temp.id}` });
  assert.equal(removed.status, 200, JSON.stringify(removed.data));

  const r = await list(card.id);
  assert.equal(r.data.length, 1);
  assert.equal(r.data[0].author_id, null);
  assert.equal(r.data[0].author_name, "Temp Agent");
  assert.equal(r.data[0].author_type, "agent");
});

test("a renamed member's comments show the new name", { skip }, async () => {
  const card = await newCard();
  const m = await newMember(A, "Old Name", "agent");
  await post(card.id, { body: "hello" }, { headers: { "x-test-member": String(m.id) } });
  const renamed = await call(api.member.PATCH, {
    method: "PATCH", id: m.id, path: `/api/members/${m.id}`, body: { name: "New Name" },
  });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));
  assert.equal((await list(card.id)).data[0].author_name, "New Name");
});

test("deleting a card deletes its comments", { skip }, async () => {
  const card = await newCard();
  await post(card.id, { body: "gone soon" }, asAgent("Nova"));
  const r = await call(api.card.DELETE, { method: "DELETE", id: card.id, path: `/api/cards/${card.id}` });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(await stored(card.id), []);
});

test("a card says how many comments it has", { skip }, async () => {
  const card = await newCard();
  const show = async () => (await call(api.card.GET, { id: card.id, path: `/api/cards/${card.id}` })).data;
  assert.equal((await show()).comment_total, 0);
  await post(card.id, { body: "one" }, asAgent("Nova"));
  await post(card.id, { body: "two" }, asAgent("Nova"));
  assert.equal((await show()).comment_total, 2);
});

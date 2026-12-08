// What a comment's body may be, and how a stored profile preference reads
// (AB-83). The route tests (comments-db.test.mjs) cover the same rules end to
// end; these pin the edges without a database.
//
//   node --test test/

import { test } from "node:test";
import assert from "node:assert/strict";
import { checkCommentBody, MAX_COMMENT_CHARACTERS } from "../src/lib/comment-text.js";
import { profileMemberIdFrom } from "../src/lib/profile-key.js";

test("text is accepted and kept exactly as sent", () => {
  for (const body of ["Done.", "  indented\n", "line one\n\nline two", "émoji 🚀"]) {
    assert.deepEqual(checkCommentBody({ body }), { ok: true, body });
  }
});

test("anything but non-blank text is refused with a reason", () => {
  const cases = [
    [null, /JSON object/],
    [[], /JSON object/],
    ["text", /JSON object/],
    [{}, /required/],
    [{ body: null }, /required/],
    [{ body: 1 }, /must be a string, got number/],
    [{ body: ["a"] }, /must be a string, got array/],
    [{ body: "" }, /empty/],
    [{ body: " \n\t" }, /empty/],
    [{ body: "a\u0000" }, /NUL/],
  ];
  for (const [payload, pattern] of cases) {
    const r = checkCommentBody(payload);
    assert.equal(r.ok, false, JSON.stringify(payload));
    assert.match(r.error, pattern);
  }
});

test("the limit counts characters as people do, not UTF-16 units", () => {
  // Each rocket is two UTF-16 code units but one character.
  const rockets = "🚀".repeat(MAX_COMMENT_CHARACTERS);
  assert.equal(checkCommentBody({ body: rockets }).ok, true);
  const over = checkCommentBody({ body: rockets + "!" });
  assert.equal(over.ok, false);
  assert.match(over.error, new RegExp(`${MAX_COMMENT_CHARACTERS + 1} characters`));
});

test("a stored profile is a positive whole member id, or none", () => {
  assert.equal(profileMemberIdFrom("42"), 42);
  assert.equal(profileMemberIdFrom(42), 42);
  for (const stored of [undefined, null, "", "null", "0", "-3", "4.5", "\"42\"", "abc", "{}", 9007199254740993]) {
    assert.equal(profileMemberIdFrom(stored), null, String(stored));
  }
});

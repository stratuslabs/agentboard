// The comments feed on a card (AB-83), built to Dylan's design
// (card-detail-activity-feed.pen, comments part only):
//
// - Comments read oldest first, newest just above the composer.
// - People and agents share one layout. An agent's comment adds a bot icon
//   and a mono source tag, "via CLI" or "via API"; a person's has neither.
// - Times read "10:41 AM" today, "Yesterday", then "Sep 23", with the full
//   date and time on hover.
// - A comment you send shows at once as Sending. If it fails it stays in the
//   feed with what went wrong, Retry and Discard: the text is never lost.
// - Loading shows a skeleton only once the fetch has taken 200ms, so a fast
//   load never flashes. A failed load is said inline with Try again, and the
//   composer still works. No comments shows an empty state.
// - Where someone can't comment, the composer is replaced by a line saying
//   why, not disabled.
//
//   node --test test/

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./support/ts-loader.mjs", import.meta.url);

const { createElement: h } = await import("react");
const { renderToStaticMarkup } = await import("react-dom/server");
const feed = await import("../src/lib/comment-feed.ts");
const { CommentFeed, CommentComposer } = await import("../src/components/CardComments.tsx");
const { default: CardDetail } = await import("../src/components/CardDetail.tsx");

const nova = {
  id: 11, card_id: 7, body: "Found it: the session cookie expired early. See https://example.com/log",
  created_at: "2026-12-08T19:40:00.000Z", author_id: 3, author_name: "Nova", author_type: "agent",
  author_color: "#3B82F6", author_avatar_url: null, source: "cli",
};
const sable = { ...nova, id: 12, body: "Picked up the docs follow-up.", author_id: 4, author_name: "Sable", source: "api" };
const dylan = {
  ...nova, id: 13, body: "Nice. Ship it.", author_id: 1, author_name: "Dylan", author_type: "human",
  author_color: "#EF4444", source: "web",
};

const ready = (comments, pending = []) => ({ status: "ready", comments, pending });
const noop = () => {};

function renderFeed(state, extra = {}) {
  return renderToStaticMarkup(
    h(CommentFeed, { state, showSkeleton: false, onRetry: noop, onDiscard: noop, onReload: noop, ...extra }),
  );
}

/** The markup of the row for comment `id`. */
function row(html, id) {
  const start = html.indexOf(`data-comment-id="${id}"`);
  assert.ok(start >= 0, `no row for comment ${id}`);
  const next = html.indexOf("data-comment-id=", start + 1);
  return html.slice(start, next < 0 ? undefined : next);
}

// --- Who wrote it ---

test("an agent's comment is tagged with where it came from; a person's isn't", () => {
  assert.equal(feed.sourceTag(nova), "via CLI");
  assert.equal(feed.sourceTag(sable), "via API");
  assert.equal(feed.sourceTag({ ...sable, source: null }), "via API", "a comment from before sources is from the API");
  assert.equal(feed.sourceTag(dylan), null);
  assert.equal(feed.sourceTag({ ...dylan, source: "cli" }), null, "people never get a tag");
});

test("agent and person rows share a layout; only the agent's has the bot icon and source tag", () => {
  const html = renderFeed(ready([nova, sable, dylan]));
  const agent = row(html, 11);
  assert.match(agent, />Nova</);
  assert.match(agent, /aria-label="Agent"/);
  assert.match(agent, />via CLI</);
  assert.match(row(html, 12), />via API</);

  const person = row(html, 13);
  assert.match(person, />Dylan</);
  assert.doesNotMatch(person, /aria-label="Agent"/);
  assert.doesNotMatch(person, /via (CLI|API)/);
});

test("comments read oldest first, with their light formatting", () => {
  const html = renderFeed(feed.feedReducer(feed.INITIAL_FEED, { type: "loaded", comments: [dylan, nova] }));
  assert.ok(html.indexOf('data-comment-id="11"') < html.indexOf('data-comment-id="13"'), "oldest first");
  assert.match(row(html, 11), /<a [^>]*href="https:\/\/example.com\/log"/, "links are links");
});

// --- Times ---

test("times read as a time today, Yesterday, then a date", () => {
  const now = new Date(2026, 11, 12, 15, 0);
  assert.equal(feed.commentTime(new Date(2026, 11, 12, 10, 41).toISOString(), now), "10:41 AM");
  assert.equal(feed.commentTime(new Date(2026, 11, 12, 0, 5).toISOString(), now), "12:05 AM");
  assert.equal(feed.commentTime(new Date(2026, 11, 11, 23, 59).toISOString(), now), "Yesterday");
  assert.equal(feed.commentTime(new Date(2026, 8, 23, 9, 0).toISOString(), now), "Sep 23");
  assert.equal(feed.commentTime(new Date(2025, 8, 23, 9, 0).toISOString(), now), "Sep 23, 2025");
});

test("each time carries the full date and time for hover and machines", () => {
  const html = renderFeed(ready([nova]));
  assert.match(row(html, 11), /<time [^>]*dateTime="2026-12-08T19:40:00.000Z"[^>]*title="Dec 8, 2026[^"]*"|<time [^>]*title="Dec 8, 2026[^"]*"[^>]*dateTime="2026-12-08T19:40:00.000Z"/);
});

// --- Sending ---

test("a comment being sent shows at once, marked Sending", () => {
  const state = feed.feedReducer(ready([nova]), { type: "send", key: "p1", body: "On it." });
  assert.deepEqual(state.pending, [{ key: "p1", body: "On it.", status: "sending" }]);
  const html = renderFeed(state);
  const pending = html.slice(html.indexOf('data-pending-key="p1"'));
  assert.match(pending, /On it\./);
  assert.match(pending, /Sending…/);
  assert.match(pending, /aria-busy="true"/);
});

test("a sent comment replaces its pending row once, even if a refresh brought it in first", () => {
  const sent = { ...dylan, id: 14, body: "On it." };
  let state = feed.feedReducer(ready([nova]), { type: "send", key: "p1", body: "On it." });
  state = feed.feedReducer(state, { type: "loaded", comments: [nova, sent] }); // the board's refresh won the race
  state = feed.feedReducer(state, { type: "sent", key: "p1", comment: sent });
  assert.deepEqual(state.comments.map((c) => c.id), [11, 14]);
  assert.deepEqual(state.pending, []);
});

test("a send that finishes after its row was discarded doesn't bring the row back", () => {
  let state = feed.feedReducer(ready([nova]), { type: "send", key: "p1", body: "Never mind." });
  state = feed.feedReducer(state, { type: "discard", key: "p1" });
  const after = feed.feedReducer(state, { type: "sent", key: "p1", comment: { ...dylan, id: 15 } });
  assert.deepEqual(after.comments.map((c) => c.id), [11, 15], "it was saved, so it shows as a comment");
  assert.deepEqual(after.pending, []);
});

test("a refresh that left before your comment was saved doesn't drop it", () => {
  const sent = { ...dylan, id: 14, body: "On it." };
  let state = feed.feedReducer(ready([nova]), { type: "send", key: "p1", body: "On it." });
  state = feed.feedReducer(state, { type: "sent", key: "p1", comment: sent });
  state = feed.feedReducer(state, { type: "loaded", comments: [nova] }); // asked before the save
  assert.deepEqual(state.comments.map((c) => c.id), [11, 14]);
});

test("a refresh that saw a later comment, but not yours yet, doesn't drop yours", () => {
  // Ids are handed out before commit: yours (14) can commit after someone
  // else's (15), so a list read in between has 15 but not 14.
  const sent = { ...dylan, id: 14, body: "On it." };
  const later = { ...sable, id: 15 };
  let state = feed.feedReducer(ready([nova]), { type: "send", key: "p1", body: "On it." });
  state = feed.feedReducer(state, { type: "sent", key: "p1", comment: sent });
  state = feed.feedReducer(state, { type: "loaded", comments: [nova, later] });
  assert.deepEqual(state.comments.map((c) => c.id), [11, 14, 15]);
});

test("a refresh updates comments it has, such as a renamed author", () => {
  let state = ready([nova, sable]);
  state = feed.feedReducer(state, { type: "loaded", comments: [{ ...nova, author_name: "Nova Prime" }, sable] });
  assert.deepEqual(state.comments.map((c) => c.author_name), ["Nova Prime", "Sable"]);
});

test("a comment that fails to send keeps its text, says why, and offers Retry and Discard", () => {
  let state = feed.feedReducer(ready([nova]), { type: "send", key: "p1", body: "Budget check is fine." });
  state = feed.feedReducer(state, { type: "failed", key: "p1", error: "Check your connection." });
  assert.deepEqual(state.pending, [{ key: "p1", body: "Budget check is fine.", status: "failed", error: "Check your connection." }]);

  const html = renderFeed(state);
  const failed = html.slice(html.indexOf('data-pending-key="p1"'));
  assert.match(failed, /Budget check is fine\./);
  assert.match(failed, /Not sent\. Check your connection\./);
  assert.match(failed, /<button[^>]*>Retry<\/button>/);
  assert.match(failed, /<button[^>]*>Discard<\/button>/);

  const retried = feed.feedReducer(state, { type: "retry", key: "p1" });
  assert.equal(retried.pending[0].status, "sending");
  assert.equal(retried.pending[0].error, undefined);
  assert.deepEqual(feed.feedReducer(state, { type: "discard", key: "p1" }).pending, []);
});

test("why a send failed: the server's reason when it gives one, else the connection", () => {
  assert.equal(feed.sendErrorMessage(null, null), "Check your connection.");
  assert.equal(feed.sendErrorMessage(500, { error: "boom" }), "Something went wrong on the server. Try again.");
  assert.equal(
    feed.sendErrorMessage(400, { error: "body is 50001 characters; a comment holds at most 50000." }),
    "body is 50001 characters; a comment holds at most 50000.",
  );
  assert.equal(feed.sendErrorMessage(404, { error: "Card not found" }), "This card no longer exists.");
  assert.equal(feed.sendErrorMessage(400, "not json"), "Something went wrong on the server. Try again.");
});

// --- Loading, empty, error ---

test("loading shows nothing until 200ms, then a skeleton in the rows' shape", () => {
  const loading = { status: "loading", comments: [], pending: [] };
  const early = renderFeed(loading, { showSkeleton: false });
  assert.doesNotMatch(early, /No comments yet/, "no false empty state while loading");
  assert.doesNotMatch(early, /data-skeleton/);

  const late = renderFeed(loading, { showSkeleton: true });
  assert.match(late, /data-skeleton/);
  assert.match(late, /Loading comments/, "screen readers hear it's loading");
  assert.equal(feed.SKELETON_DELAY_MS, 200);
});

test("a card with no comments says so", () => {
  const html = renderFeed(ready([]));
  assert.match(html, /No comments yet/);
});

test("a failed load says so inline, with Try again", () => {
  const html = renderFeed({ status: "error", comments: [], pending: [] });
  assert.match(html, /Couldn(&#x27;|')t load comments\./);
  assert.match(html, /<button[^>]*>Try again<\/button>/);
  assert.doesNotMatch(html, /No comments yet/);
});

test("a failed refresh keeps the comments already shown", () => {
  const state = feed.feedReducer(ready([nova]), { type: "loadFailed" });
  assert.equal(state.status, "ready");
  assert.deepEqual(state.comments, [nova]);
  assert.equal(feed.feedReducer({ status: "loading", comments: [], pending: [] }, { type: "loadFailed" }).status, "error");
});

test("a comment being sent shows even before the feed has loaded", () => {
  const state = feed.feedReducer({ status: "error", comments: [], pending: [] }, { type: "send", key: "p1", body: "Still works." });
  const html = renderFeed(state);
  assert.match(html, /Still works\./);
});

// --- Composer ---

test("the composer is a labelled box whose Send waits for text", () => {
  const html = renderToStaticMarkup(h(CommentComposer, { onSend: noop }));
  assert.match(html, /<textarea[^>]*aria-label="Comment"/);
  assert.match(html, /<button[^>]*aria-label="Send comment"[^>]*disabled=""|<button[^>]*disabled=""[^>]*aria-label="Send comment"/);
});

test("where someone can't comment, the composer is replaced by why", () => {
  const html = renderToStaticMarkup(h(CommentComposer, { onSend: noop, readOnly: "You have view access to this board." }));
  assert.doesNotMatch(html, /<textarea/);
  assert.doesNotMatch(html, /Send comment/);
  assert.match(html, /You have view access to this board\./);
});

test("both card layouts have the comments feed and a composer", () => {
  const card = {
    id: 7, column_id: 1, title: "Fix the thing", description: "Short summary.", assignee: null, assignee_id: null,
    assignee_name: null, assignee_type: null, assignee_color: null, priority: "medium", labels: "",
    github_issue_url: null, github_pr_url: null, due_date: null, position: 0,
    created_at: "2026-11-14T00:00:00Z", updated_at: "2026-11-14T00:00:00Z", number: 7, key: "AB-7",
  };
  for (const mode of ["panel", "page"]) {
    const html = renderToStaticMarkup(h(CardDetail, {
      card, mode, columns: [{ id: 1, board_id: 1, name: "Todo", slug: "todo", position: 0 }],
      context: { productName: "AgentBoard", productKey: "AB" },
      onNavigate: noop, onClose: noop, onToggleMode: noop, onUpdate: noop, onDelete: noop,
    }));
    assert.match(html, />Activity</, `${mode}: the feed's heading`);
    assert.match(html, /<textarea[^>]*aria-label="Comment"/, `${mode}: the composer`);
  }
});

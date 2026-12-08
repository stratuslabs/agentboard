// What a new comment's body may be (AB-83). Checked before anything is
// written, so a bad request stores nothing and registers no agent.
//
// Plain JavaScript with JSDoc types so `node --test` can run it without a
// build step.

/** The longest comment, in characters as people count them. */
export const MAX_COMMENT_CHARACTERS = 50000;

/** @param {unknown} value */
function kind(value) {
  if (value === null) return "null";
  return Array.isArray(value) ? "array" : typeof value;
}

/**
 * Check a comment create body. The text is stored exactly as sent, so
 * Markdown that starts with indentation or ends with a newline keeps it.
 *
 * @param {unknown} payload the parsed JSON request body
 * @returns {{ ok: true, body: string } | { ok: false, error: string }}
 */
export function checkCommentBody(payload) {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { ok: false, error: "Request body must be a JSON object with the comment's text in body" };
  }
  const body = /** @type {Record<string, unknown>} */ (payload).body;
  if (body === undefined || body === null) {
    return { ok: false, error: "body is required: the comment's text" };
  }
  if (typeof body !== "string") {
    return { ok: false, error: `body must be a string, got ${kind(body)}` };
  }
  if (body.trim() === "") {
    return { ok: false, error: "body is empty; a comment needs some text" };
  }
  if (body.includes("\u0000")) {
    return { ok: false, error: "body can't contain a NUL character (\\u0000)" };
  }
  const length = Array.from(body).length;
  if (length > MAX_COMMENT_CHARACTERS) {
    return {
      ok: false,
      error: `body is ${length} characters; a comment holds at most ${MAX_COMMENT_CHARACTERS}. Attach longer text to the card instead`,
    };
  }
  return { ok: true, body };
}

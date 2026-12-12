import { sql, db } from "./sql";
import { resolveAgentMember } from "./members";
import { PROFILE_MEMBER_KEY, profileMemberIdFrom } from "./profile-key";
import type { TenantContext } from "./tenant";

// Comments on cards (AB-83): a feed under the description, so updates from
// people and agents stop piling into it.
//
// Who wrote a comment is decided here, from the request's credentials, never
// from the body. A comment keeps its author's name and type as they were when
// it was written, so it still says who wrote it, agent or person, after that
// member is removed; while the member exists, its current name and look win.

export type CommentAuthor = { id: number; name: string; type: "human" | "agent" };

/** Where a comment was written: the web app, the CLI, or anything else on the API. */
export type CommentSource = "web" | "cli" | "api";

/**
 * Where a comment came from, from the X-AgentBoard-Client header the web app
 * and the CLI send. It only labels the comment ("via CLI"); who wrote it
 * comes from the credentials, so an unknown or missing value is just "api".
 */
export function commentSource(header: string | null): CommentSource {
  const client = header?.trim().toLowerCase();
  return client === "web" || client === "cli" ? client : "api";
}

/** Why a comment has no author, for the 400. */
export const NO_AUTHOR =
  "Comments need an author. Agents: send an X-Agent-Name header (the CLI sends AGENTBOARD_AGENT_NAME) " +
  "or use the agent's own API key. People: set up your profile in the app first";

async function teamMember(teamId: number, id: number): Promise<CommentAuthor | null> {
  const { rows } = await sql`SELECT id, name, type FROM members WHERE id = ${id} AND team_id = ${teamId}`;
  return rows[0] ? { id: rows[0].id, name: rows[0].name, type: rows[0].type } : null;
}

/**
 * The member a new comment is filed under, or null when the request names
 * no one.
 *
 * In order, as card writes have it:
 * 1. The agent the caller's credential belongs to (the hosted edition's
 *    per-agent keys). X-Agent-Name is only a claim and doesn't override it.
 * 2. The agent X-Agent-Name names, registered on first use.
 * 3. The signed-in person's profile member, from their preferences. A
 *    profile that names no member of this team counts as none.
 *
 * Call it only once the comment is known to be valid: step 2 may register a
 * new agent.
 */
export async function resolveCommentAuthor(
  ctx: TenantContext,
  agentHeader: string | null,
): Promise<CommentAuthor | null> {
  const { teamId, userId, memberId } = ctx;
  if (memberId !== undefined && memberId !== null) {
    return teamMember(teamId, memberId);
  }
  const agentName = agentHeader?.trim();
  if (agentName) {
    return teamMember(teamId, await resolveAgentMember(teamId, agentName));
  }
  if (userId !== null) {
    const { rows } = await sql`
      SELECT value FROM user_preferences
      WHERE team_id = ${teamId} AND user_id = ${userId} AND key = ${PROFILE_MEMBER_KEY}
    `;
    const profile = profileMemberIdFrom(rows[0]?.value);
    if (profile !== null) return teamMember(teamId, profile);
  }
  return null;
}

/**
 * The columns every comment is returned with. Its author's current name,
 * type and look while the member exists; the name and type it was written
 * under once they're gone.
 */
const COMMENT_COLUMNS = `
  cm.id, cm.card_id, cm.body, cm.source, cm.created_at, cm.author_id,
  COALESCE(m.name, cm.author_name) AS author_name,
  COALESCE(m.type, cm.author_type) AS author_type,
  m.color AS author_color,
  m.avatar_url AS author_avatar_url
`;

/** A card's comments, oldest first. */
export async function listComments(cardId: number) {
  const { rows } = await db.query(
    `SELECT ${COMMENT_COLUMNS} FROM comments cm LEFT JOIN members m ON m.id = cm.author_id
     WHERE cm.card_id = $1 ORDER BY cm.id`,
    [cardId],
  );
  return rows;
}

/**
 * Add a comment and bump the card in one statement, so board deltas and the
 * realtime stream see it, and a comment never lands without the bump. Null
 * when the card is gone by the time it's written. The description is never
 * touched.
 */
export async function addComment(cardId: number, author: CommentAuthor, body: string, source: CommentSource = "api") {
  try {
    const { rows } = await db.query(
      `WITH added AS (
         INSERT INTO comments (card_id, author_id, author_name, author_type, body, source)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *
       ), touched AS (
         UPDATE cards SET updated_at = NOW() WHERE id = $1
       )
       SELECT ${COMMENT_COLUMNS} FROM added cm LEFT JOIN members m ON m.id = cm.author_id`,
      [cardId, author.id, author.name, author.type, body, source],
    );
    return rows[0] ?? null;
  } catch (e) {
    // The card was deleted between the route's check and the insert.
    const err = e as { code?: string; constraint?: string };
    if (err.code === "23503" && err.constraint === "comments_card_id_fkey") return null;
    throw e;
  }
}

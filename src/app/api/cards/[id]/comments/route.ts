import { initDb } from "../../../../../lib/db";
import { NextRequest, NextResponse } from "next/server";
import { sql } from "../../../../../lib/sql";
import { boardIdForCard, notifyBoard } from "../../../../../lib/realtime/notify";
import { cardIdFromRef } from "../../../../../lib/card-location";
import { checkCommentBody } from "../../../../../lib/comment-text";
import { NO_AUTHOR, addComment, commentSource, listComments, resolveCommentAuthor } from "../../../../../lib/comments";
import { withTenantParams } from "../../../../../lib/tenant";

// Comments on a card (AB-83). GET lists them oldest first; POST adds one,
// filed under whoever the request's credentials say is writing. There is no
// editing or deleting in v1.

async function cardExists(id: number): Promise<boolean> {
  const { rows } = await sql`SELECT 1 FROM cards WHERE id = ${id}`;
  return rows.length > 0;
}

const notFound = () => NextResponse.json({ error: "Card not found" }, { status: 404 });

export const GET = withTenantParams<{ id: string }>(async (_request, { teamId }, { params }) => {
  await initDb();
  const id = await cardIdFromRef(teamId, (await params).id);
  if (id === null || !(await cardExists(id))) return notFound();
  return NextResponse.json(await listComments(id));
});

export const POST = withTenantParams<{ id: string }>(async (request: NextRequest, ctx, { params }) => {
  await initDb();
  const id = await cardIdFromRef(ctx.teamId, (await params).id);
  if (id === null) return notFound();

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body must be JSON with the comment's text in body" }, { status: 400 });
  }
  const checked = checkCommentBody(payload);
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });

  // Checked before the author is resolved: X-Agent-Name registers an agent
  // on first use, and a comment on no card shouldn't.
  if (!(await cardExists(id))) return notFound();

  const author = await resolveCommentAuthor(ctx, request.headers.get("x-agent-name"));
  if (!author) return NextResponse.json({ error: NO_AUTHOR }, { status: 400 });

  const comment = await addComment(id, author, checked.body, commentSource(request.headers.get("x-agentboard-client")));
  if (!comment) return notFound();

  await notifyBoard(ctx.teamId, await boardIdForCard(id));
  return NextResponse.json(comment, { status: 201 });
});

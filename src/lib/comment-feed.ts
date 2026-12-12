import { formatDateTime } from "./cards";

// The comments feed on a card (AB-83): what the feed shows and how it changes,
// kept apart from React so it can be tested on its own.

export interface CardComment {
  id: number;
  card_id: number;
  body: string;
  created_at: string;
  author_id: number | null;
  author_name: string;
  author_type: "human" | "agent";
  author_color: string | null;
  author_avatar_url: string | null;
  /** Where it was written. Absent on servers from before sources. */
  source?: "web" | "cli" | "api" | null;
}

/** A comment you've sent that the server hasn't confirmed yet, or refused. */
export type PendingComment =
  | { key: string; body: string; status: "sending" }
  | { key: string; body: string; status: "failed"; error: string };

export interface FeedState {
  /** "loading" until the first answer; a failed refresh after that stays "ready". */
  status: "loading" | "ready" | "error";
  /** Oldest first, one per id. */
  comments: CardComment[];
  /** Your own sends, in the order you sent them, shown after the comments. */
  pending: PendingComment[];
}

export type FeedAction =
  | { type: "loaded"; comments: CardComment[] }
  | { type: "loadFailed" }
  | { type: "reload" }
  | { type: "send"; key: string; body: string }
  | { type: "sent"; key: string; comment: CardComment }
  | { type: "failed"; key: string; error: string }
  | { type: "retry"; key: string }
  | { type: "discard"; key: string };

export const INITIAL_FEED: FeedState = { status: "loading", comments: [], pending: [] };

/** How long a load may take before the skeleton shows, so a fast one never flashes. */
export const SKELETON_DELAY_MS = 200;

function oldestFirst(comments: CardComment[]): CardComment[] {
  const byId = new Map<number, CardComment>();
  for (const c of comments) byId.set(c.id, c);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

export function feedReducer(state: FeedState, action: FeedAction): FeedState {
  switch (action.type) {
    case "loaded":
      // Comments can't be deleted, so one this feed has already seen is still
      // there even when the list doesn't have it: the list was read before it
      // committed. Ids don't tell you that (one handed out earlier can commit
      // later), so keep everything and let the list's copy win.
      // Edit/delete (AB-178) has to replace this with tombstones.
      return { ...state, status: "ready", comments: oldestFirst([...state.comments, ...action.comments]) };
    case "loadFailed":
      // Comments already on screen stay; only a feed that never loaded is an error.
      return state.status === "loading" ? { ...state, status: "error" } : state;
    case "reload":
      return state.status === "error" ? { ...state, status: "loading" } : state;
    case "send":
      return { ...state, pending: [...state.pending, { key: action.key, body: action.body, status: "sending" }] };
    case "sent":
      // It's saved, so it's a comment now, whether or not its row is still
      // here and whether or not a refresh already brought it in.
      return {
        ...state,
        comments: oldestFirst([...state.comments, action.comment]),
        pending: state.pending.filter((p) => p.key !== action.key),
      };
    case "failed":
      return {
        ...state,
        pending: state.pending.map((p) =>
          p.key === action.key ? { key: p.key, body: p.body, status: "failed", error: action.error } : p),
      };
    case "retry":
      return {
        ...state,
        pending: state.pending.map((p) => (p.key === action.key ? { key: p.key, body: p.body, status: "sending" } : p)),
      };
    case "discard":
      return { ...state, pending: state.pending.filter((p) => p.key !== action.key) };
  }
}

/** "via CLI" or "via API" for an agent's comment; people's comments get no tag. */
export function sourceTag(comment: Pick<CardComment, "author_type" | "source">): "via CLI" | "via API" | null {
  if (comment.author_type !== "agent") return null;
  return comment.source === "cli" ? "via CLI" : "via API";
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/** "10:41 AM" today, "Yesterday", then "Sep 23", with the year once it isn't this one. */
export function commentTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (sameDay(at, now)) {
    // ICU puts a narrow no-break space before AM; the meta row doesn't wrap anyway.
    return at.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(/ /g, " ");
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(at, yesterday)) return "Yesterday";
  return at.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    ...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** The full date and time, for hover. */
export function commentTimeTitle(iso: string): string {
  return formatDateTime(iso).replace(/ /g, " ");
}

/**
 * Why a send failed, for "Not sent. <reason>": the server's own reason for a
 * request it refused, a plain sentence otherwise. `status` is null when the
 * request never got an answer.
 */
export function sendErrorMessage(status: number | null, data: unknown): string {
  if (status === null) return "Check your connection.";
  if (status === 404) return "This card no longer exists.";
  const error = typeof data === "object" && data !== null ? (data as { error?: unknown }).error : undefined;
  if (status >= 400 && status < 500 && typeof error === "string" && error.trim()) return error;
  return "Something went wrong on the server. Try again.";
}

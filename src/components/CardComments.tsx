"use client";

import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ArrowUp, Bot, CircleAlert, LoaderCircle, Lock } from "lucide-react";
import { Avatar, Button, cx } from "./ui";
import RichText from "./RichText";
import {
  type CardComment,
  type FeedAction,
  type FeedState,
  type PendingComment,
  INITIAL_FEED,
  SKELETON_DELAY_MS,
  commentTime,
  commentTimeTitle,
  feedReducer,
  sendErrorMessage,
  sourceTag,
} from "../lib/comment-feed";

// Comments on a card (AB-83), to Dylan's design: one ascending feed under
// the description, newest just above the composer. The card panel pins the
// composer below its scroll area and the full page puts it at the end of the
// feed, so the feed and the composer are separate pieces sharing one store.

// --- The store ---
//
// One feed per card, kept outside React. A send outlives the panel that
// started it: close the card or step to the next one and the result still
// lands on the right card, and a comment that failed is still there, with its
// text, when you come back.

const feeds = new Map<number, FeedState>();
const listeners = new Map<number, Set<() => void>>();
const loadSeq = new Map<number, number>();

function readFeed(cardId: number): FeedState {
  return feeds.get(cardId) ?? INITIAL_FEED;
}

function update(cardId: number, action: FeedAction) {
  feeds.set(cardId, feedReducer(readFeed(cardId), action));
  listeners.get(cardId)?.forEach((notify) => notify());
}

async function load(cardId: number) {
  // Only the newest load for a card may land: an older answer could be
  // missing a comment a newer one has.
  const seq = (loadSeq.get(cardId) ?? 0) + 1;
  loadSeq.set(cardId, seq);
  try {
    const res = await fetch(`/api/cards/${cardId}/comments`);
    if (!res.ok) throw new Error(String(res.status));
    const comments = await res.json();
    if (!Array.isArray(comments)) throw new Error("not a list");
    if (loadSeq.get(cardId) === seq) update(cardId, { type: "loaded", comments });
  } catch {
    if (loadSeq.get(cardId) === seq) update(cardId, { type: "loadFailed" });
  }
}

async function deliver(cardId: number, key: string, body: string): Promise<boolean> {
  let res: Response;
  try {
    res = await fetch(`/api/cards/${cardId}/comments`, {
      method: "POST",
      // The client header only labels the comment; who wrote it comes from the session.
      headers: { "Content-Type": "application/json", "X-AgentBoard-Client": "web" },
      body: JSON.stringify({ body }),
    });
  } catch {
    update(cardId, { type: "failed", key, error: sendErrorMessage(null, null) });
    return false;
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    // An answer that isn't JSON is reported by status below.
  }
  if (res.ok && typeof data === "object" && data !== null && typeof (data as CardComment).id === "number") {
    update(cardId, { type: "sent", key, comment: data as CardComment });
    return true;
  }
  update(cardId, { type: "failed", key, error: sendErrorMessage(res.status, data) });
  return false;
}

let nextKey = 0;

export interface CardCommentsApi {
  state: FeedState;
  /** True once a load has taken longer than SKELETON_DELAY_MS. */
  showSkeleton: boolean;
  send: (body: string) => Promise<boolean>;
  retry: (key: string) => void;
  discard: (key: string) => void;
  reload: () => void;
}

/**
 * A card's comments. Loads when the card opens and again whenever the card
 * changes, since every comment, from anywhere, bumps the card's updated_at.
 */
export function useCardComments(cardId: number, cardUpdatedAt: string): CardCommentsApi {
  const subscribe = useCallback((notify: () => void) => {
    let set = listeners.get(cardId);
    if (!set) {
      set = new Set();
      listeners.set(cardId, set);
    }
    set.add(notify);
    return () => { set.delete(notify); };
  }, [cardId]);
  const state = useSyncExternalStore(subscribe, () => readFeed(cardId), () => INITIAL_FEED);

  useEffect(() => { void load(cardId); }, [cardId, cardUpdatedAt]);

  // The skeleton waits, so a fast load never flashes one.
  const loading = state.status === "loading";
  const [slowFor, setSlowFor] = useState<number | null>(null);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => setSlowFor(cardId), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loading, cardId]);

  const send = useCallback((body: string) => {
    const key = `c${cardId}-${++nextKey}`;
    update(cardId, { type: "send", key, body });
    return deliver(cardId, key, body);
  }, [cardId]);

  const retry = useCallback((key: string) => {
    const pending = readFeed(cardId).pending.find((p) => p.key === key);
    if (!pending || pending.status !== "failed") return;
    update(cardId, { type: "retry", key });
    void deliver(cardId, key, pending.body);
  }, [cardId]);

  const discard = useCallback((key: string) => update(cardId, { type: "discard", key }), [cardId]);

  const reload = useCallback(() => {
    update(cardId, { type: "reload" });
    void load(cardId);
  }, [cardId]);

  return { state, showSkeleton: loading && slowFor === cardId, send, retry, discard, reload };
}

// --- The feed ---

/** The person writing, for their own comments while they send. */
export interface CommentAuthorLook {
  name: string;
  color?: string | null;
}

const META = "flex min-w-0 items-center gap-1.5";
const NAME = "truncate text-[13px] font-semibold text-text-1";
const MUTED = "whitespace-nowrap text-xs text-text-3";
const BUBBLE = "rounded-lg border bg-surface-2 px-3 py-2.5 text-[13.5px] leading-[1.55] text-text-1";

function CommentRow({ comment, cardKeys }: { comment: CardComment; cardKeys?: string[] }) {
  const agent = comment.author_type === "agent";
  const tag = sourceTag(comment);
  return (
    <li data-comment-id={comment.id} className="flex gap-2.5">
      <Avatar name={comment.author_name} color={comment.author_color} size={22} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className={META}>
          <span className={NAME}>{comment.author_name}</span>
          {agent && <Bot role="img" aria-label="Agent" className="h-3 w-3 shrink-0 text-silver" />}
          {tag && <span className="font-mono text-[10.5px] whitespace-nowrap text-text-3">{tag}</span>}
          <time dateTime={comment.created_at} title={commentTimeTitle(comment.created_at)} className={MUTED}>
            {commentTime(comment.created_at)}
          </time>
        </div>
        <div className={cx(BUBBLE, "border-border")}>
          <RichText text={comment.body} cardKeys={cardKeys} />
        </div>
      </div>
    </li>
  );
}

function PendingRow({
  pending,
  me,
  cardKeys,
  onRetry,
  onDiscard,
}: {
  pending: PendingComment;
  me?: CommentAuthorLook | null;
  cardKeys?: string[];
  onRetry: (key: string) => void;
  onDiscard: (key: string) => void;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const sending = pending.status === "sending";
  // Your comment comes into view as you send it, and again if it fails, so
  // what went wrong and Retry aren't left below the fold.
  useLayoutEffect(() => {
    ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [sending]);
  return (
    <li ref={ref} data-pending-key={pending.key} aria-busy={sending} className="flex gap-2.5">
      <Avatar name={me?.name ?? "You"} color={me?.color} size={22} className={sending ? "opacity-60" : undefined} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className={cx(META, sending && "opacity-60")}>
          <span className={NAME}>{me?.name ?? "You"}</span>
          {sending && (
            <span className={cx(MUTED, "flex items-center gap-1")}>
              <LoaderCircle aria-hidden className="h-3 w-3 animate-spin motion-reduce:animate-none" />
              Sending…
            </span>
          )}
        </div>
        <div className={cx(BUBBLE, sending ? "border-border opacity-60" : "border-danger/70")}>
          <RichText text={pending.body} cardKeys={cardKeys} />
        </div>
        {pending.status === "failed" && (
          <div className="flex flex-wrap items-center gap-x-1 gap-y-0.5">
            <p role="alert" className="mr-1 flex items-center gap-1.5 text-xs text-danger">
              <CircleAlert aria-hidden className="h-3.5 w-3.5 shrink-0" />
              Not sent. {pending.error}
            </p>
            <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs text-text-1" onClick={() => onRetry(pending.key)}>Retry</Button>
            <Button variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={() => onDiscard(pending.key)}>Discard</Button>
          </div>
        )}
      </div>
    </li>
  );
}

/** Rows in the shape of real comments, while a slow load runs. */
function Skeleton() {
  return (
    <>
      <p role="status" className="sr-only">Loading comments</p>
      <div data-skeleton aria-hidden className="flex flex-col gap-3.5 motion-safe:animate-pulse">
        {[68, 44].map((w, i) => (
          <div key={i} className="flex gap-2.5">
            <span className="h-[22px] w-[22px] shrink-0 rounded-full bg-surface-3" />
            <div className="flex flex-1 flex-col gap-2">
              <span className="mt-1 h-2.5 w-24 rounded-sm bg-surface-3" />
              <span className="flex flex-col gap-2 rounded-lg border border-border bg-surface-2 px-3 py-3">
                <span className="h-2.5 rounded-sm bg-surface-3" style={{ width: `${w}%` }} />
                {i === 0 && <span className="h-2.5 w-2/5 rounded-sm bg-surface-3" />}
              </span>
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

export function CommentFeed({
  state,
  showSkeleton,
  me,
  cardKeys,
  onRetry,
  onDiscard,
  onReload,
}: {
  state: FeedState;
  showSkeleton: boolean;
  me?: CommentAuthorLook | null;
  cardKeys?: string[];
  onRetry: (key: string) => void;
  onDiscard: (key: string) => void;
  onReload: () => void;
}) {
  const { status, comments, pending } = state;
  const hasRows = comments.length > 0 || pending.length > 0;
  return (
    <div className="flex flex-col gap-3.5">
      {status === "loading" && showSkeleton && <Skeleton />}
      {status === "error" && (
        <div className="flex items-center gap-2 rounded-lg border border-border bg-surface-1 py-1.5 pr-1.5 pl-3 text-[13px] text-text-2">
          <CircleAlert aria-hidden className="h-3.5 w-3.5 shrink-0 text-danger" />
          <p role="alert" className="flex-1">Couldn&apos;t load comments.</p>
          <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={onReload}>Try again</Button>
        </div>
      )}
      {status === "ready" && !hasRows && (
        <div className="flex flex-col gap-0.5 py-1 pl-8">
          <p className="text-[13px] text-text-2">No comments yet</p>
          <p className="text-[12.5px] text-text-3">Leave a note for the team. Agents post their updates here too.</p>
        </div>
      )}
      {hasRows && (
        <ol aria-label="Comments" className="flex flex-col gap-3.5">
          {comments.map((c) => <CommentRow key={c.id} comment={c} cardKeys={cardKeys} />)}
          {pending.map((p) => (
            <PendingRow key={p.key} pending={p} me={me} cardKeys={cardKeys} onRetry={onRetry} onDiscard={onDiscard} />
          ))}
        </ol>
      )}
    </div>
  );
}

// --- The composer ---

const MAX_LINES = 8;
const LINE_HEIGHT = 19; // 13px at 1.45

const noSubscribe = () => () => {};

function sendShortcut(): string {
  if (typeof navigator === "undefined") return "⌘ Enter";
  return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘ Enter" : "Ctrl Enter";
}

/**
 * The box to write a comment in. Send waits for text; ⌘/Ctrl Enter sends.
 * While a comment sends the box holds it, read-only; then it clears, the
 * comment already in the feed (or there, failed, with its text and Retry).
 * Where someone can't comment, `readOnly` says why in place of the box.
 */
export function CommentComposer({
  onSend,
  readOnly,
  className,
}: {
  onSend: (body: string) => Promise<unknown> | void;
  readOnly?: string | null;
  className?: string;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [focused, setFocused] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const hintId = useId();
  // The server can't know the platform; the client corrects it after hydrating.
  const shortcut = useSyncExternalStore(noSubscribe, sendShortcut, () => "⌘ Enter");

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "0px";
    const max = MAX_LINES * LINE_HEIGHT;
    el.style.height = `${Math.min(el.scrollHeight, max)}px`;
    el.style.overflowY = el.scrollHeight > max ? "auto" : "hidden";
  }, [text]);

  if (readOnly) {
    return (
      <p className={cx("flex min-h-11 items-center gap-2 rounded-[10px] border border-border bg-surface-1 px-3 text-[13px] text-text-3", className)}>
        <Lock aria-hidden className="h-3.5 w-3.5 shrink-0 text-text-4" />
        {readOnly}
      </p>
    );
  }

  const ready = text.trim() !== "" && !sending;

  async function submit() {
    if (!ready) return;
    setSending(true);
    try {
      await onSend(text);
    } finally {
      setSending(false);
      setText("");
    }
  }

  return (
    <form
      className={cx("relative", className)}
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
    >
      <div
        className={cx(
          "flex min-h-11 items-end gap-2.5 rounded-[10px] border bg-surface-1 py-[7px] pr-[7px] pl-3 transition-colors",
          focused ? "border-ivory/40" : "border-border-strong hover:border-text-4",
        )}
      >
        <textarea
          ref={ref}
          rows={1}
          value={text}
          readOnly={sending}
          aria-label="Comment"
          aria-describedby={hintId}
          placeholder="Leave a comment…"
          onChange={(e) => setText(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              void submit();
            }
          }}
          className="mb-[3px] block min-w-0 flex-1 resize-none bg-transparent py-0 text-[13px] leading-[19px] text-text-1 placeholder:text-text-3 focus:outline-none"
        />
        <button
          type="submit"
          aria-label="Send comment"
          title="Send"
          disabled={!ready}
          className={cx(
            "flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors",
            "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ivory/40",
            ready ? "bg-ivory text-on-ivory hover:bg-ivory-hover" : "bg-surface-3 text-text-3",
            sending && "cursor-progress",
          )}
        >
          {sending
            ? <LoaderCircle aria-hidden className="h-[15px] w-[15px] animate-spin motion-reduce:animate-none" />
            : <ArrowUp aria-hidden className="h-[15px] w-[15px]" />}
        </button>
      </div>
      {/* Shown on focus only, over the space below the box: if it took room,
          leaving the box (to click Retry, say) would move what you're clicking. */}
      <p
        id={hintId}
        className={cx(
          "pointer-events-none absolute top-full left-0 mt-0.5 px-1 text-[11.5px] leading-[14px] whitespace-nowrap text-text-3 transition-opacity duration-150",
          focused ? "opacity-100" : "opacity-0",
        )}
      >
        {shortcut} to send <span aria-hidden>·</span> Markdown supported
      </p>
    </form>
  );
}

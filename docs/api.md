# AgentBoard API reference

Every action in the web app is an HTTP call you can make yourself. The [CLI](../cli/README.md) is a thin client over these routes.

All API routes require authentication via cookie or `Authorization: Bearer <password>` header when `APP_PASSWORD` is set. If `APP_PASSWORD` is unset, all routes are open.

Errors are JSON, `{ "error": "..." }`. A path no route serves is a `404`
(`No API route for GET /api/tasks`), never the app's HTML. Postgres text
can't store a NUL character (`\u0000`), so a route asked to store or search
for a string with one, in a body or a query, answers `400`.

The list endpoints take a slug wherever they take an id: `org=` for `org_id=`,
`product=` for `product_id=`, `board=` for `board_id=`, `column=` for
`column_id=`. Slugs are unique within their parent, so a board or column slug
needs its parent too, and a product slug used in more than one organization
needs `org=`:

```
GET /api/boards?product=agentboard
GET /api/columns?product=agentboard&board=development
GET /api/cards?org=labs&product=agentboard&board=development&column=todo
```

A slug that matches nothing is a `404` naming it. Pass an id or a slug for a
level, not both.

## Auth

```
POST /api/auth/login     { password }
POST /api/auth/logout
```

## Organizations

```
GET    /api/orgs
POST   /api/orgs           { name, slug? }
PATCH  /api/orgs/:id       { name }
DELETE /api/orgs/:id
PATCH  /api/orgs/reorder   { ids: [1, 2, 3] }
```

## Products

```
GET    /api/products?org_id=|org=
GET    /api/products/by-slug?org_slug=&product_slug=
POST   /api/products         { org_id, name, emoji? }   # emoji auto-picked from name if omitted
PATCH  /api/products/:id     { name?, emoji? }
DELETE /api/products/:id
PATCH  /api/products/move    { product_id, org_id, position? }
PATCH  /api/products/reorder { ids: [1, 2, 3] }
```

## Boards

```
GET    /api/boards?product_id=|product=   # product= may need org=
GET    /api/boards/:id
POST   /api/boards         { product_id, name }
PATCH  /api/boards/:id     { name?, position? }
DELETE /api/boards/:id
PATCH  /api/boards/reorder { ids: [1, 2, 3] }
```

## Columns

```
GET    /api/columns?board_id=|board=      # board= needs product= or product_id=
GET    /api/columns/by-card/:id
POST   /api/columns       { board_id, name }
PATCH  /api/columns/:id   { name?, position?, color? }
DELETE /api/columns/:id
```

## Cards

```
GET    /api/cards?org=&product=&board_id=|board=&column_id=|column=&assignee=&priority=&label=
POST   /api/cards          { column_id, title, description?, assignee?, priority?, labels?, github_issue_url?, github_pr_url?, due_date? }
GET    /api/cards/:id
PATCH  /api/cards/:id      { ...partial update }
DELETE /api/cards/:id
PATCH  /api/cards/:id/move { column_id, position? }
PATCH  /api/cards/reorder  { ids: [1, 2, 3] }
GET    /api/cards/views?view=today|past-due|past-due-count|assigned&tz=&member_id=
GET    /api/cards/search?q=&limit=&product_id=&exclude_done=1
```

`due_date` is a date, `YYYY-MM-DD` (anything Postgres reads as a date is
taken), or `null` for none; on `PATCH`, `null` or `""` clears it. A value that
isn't a date is a `400` naming it, and nothing is written.

The text fields (`title`, `description`, `assignee`, `labels`) must be strings,
or `null` to clear one other than the title. No string field may contain a NUL
character (`\u0000`), which Postgres text can't store. Either mistake is a
`400` naming the field, and nothing is written.

`priority` is `low`, `medium`, `high` or `urgent`. On `POST` a missing, `null`
or empty one is `medium`; on `PATCH`, `null` clears it. Anything else is a
`400`, and nothing is written.

`GET /api/cards/search` finds cards anywhere in the team. Every word of `q`
has to be in the title, description or labels, or name the card by key
(`AB-12`, old keys too) or number (`#41`, `41`). Cards a key names come first,
then title matches, then the rest, with open cards before ones in a Done
column. `limit` is 20 by default and at most 50. `product_id` keeps to one
product and `exclude_done=1` leaves out cards in a Done column; both apply
before the limit, and a malformed value is a `400`. Each row carries `key`,
`url`, `done` and where the card lives (`product_id`, `product_slug`,
`board_name`, `board_slug`, `column_name`, `column_slug`, ...).

Card creation accepts an `X-Agent-Name` header. The named agent is registered
as a member on first use and assigned to the card, unless the request names
an `assignee` or `assignee_id`, which always wins. Agent names are unique per
team in any case, so `claude` and `Claude` are one agent, and registering an
agent that exists (`POST /api/members` with `type: "agent"`) returns it with
`200` instead of adding another. People may share a name.

Every card these routes return, alone or in a list, includes `url`, and so
does every card in a `GET /api/board` snapshot or delta. It's the card's
link by its key, `<origin>/c/AB-142`, the name people see in the web app, and
it opens the card wherever it lives: a card that moves product gets a new key
and still answers to the old one. A card without a key (a product that has
none) links by its id, `<origin>/c/1340`, which `/c/` also takes. The
origin is the one the request reached. Behind a reverse proxy, forward
`X-Forwarded-Host` (browser writes already need it to pass the origin check)
and `X-Forwarded-Proto`, and links use your public domain.

## Live updates

One request for everything a board screen renders, and one event stream that
says when to ask again.

```
GET /api/board?product_id=1
GET /api/board?product_id=1&board_id=4
GET /api/board?product_id=1&board_id=4&updated_since=<server_time>
GET /api/board?product=agentboard&board=development

GET /api/stream              # every board
GET /api/stream?board_id=4   # one board
```

`GET /api/board` returns `{ server_time, product_key, boards, active_board_id, columns, cards }`.
`product_key` is the product's current card key (the `AB` in `AB-142`), on
deltas too, so a board that stays open picks up a renamed key.
A `board_id` that no longer exists opens the product's first board; a `board=`
slug that matches nothing is a `404`.
Boards and columns always come back whole — they are a handful of rows, and
filtering them would only cost the client a second reconciliation path.

Pass the `server_time` from the previous response back as `updated_since` and
`cards` narrows to what changed, alongside `card_ids`: every card id on the
board, in order. That list is how a delta reports a deletion, since a row that
no longer exists can never appear in a "changed since" result — reconcile
membership from the ids rather than inferring it from the changes. Treat
`server_time` as an opaque cursor; it is the database's clock, not the caller's.

The response also carries a weak `ETag`, so an unchanged board answers
`If-None-Match` with a `304` and an empty body.

`GET /api/stream` is Server-Sent Events. It carries invalidation, not data:

```
event: hello       data: {"board_id":4,"mode":"listen"}
event: change      data: {"board_id":4}
event: reconnect   data: {"reason":"max-duration"}
```

A `change` event means "fetch a delta", which keeps live updates and reconnect
catch-up on the same code path. `mode` reports whether the server is sourcing
changes from `LISTEN/NOTIFY` or falling back to polling — see
`DIRECT_POSTGRES_URL`. The server closes the stream on its own schedule and
sends `reconnect` first, so a platform timeout never cuts a response mid-write;
reconnect and resume from your last cursor.

## Sub-tasks

```
GET    /api/cards/:id/subtasks
POST   /api/cards/:id/subtasks     { title, done? }       # added to the end
GET    /api/subtasks/:id
PATCH  /api/subtasks/:id           { title?, done? }
DELETE /api/subtasks/:id
```

Titles are one line (newlines become spaces), trimmed, and at most 500
characters; `done` must be a boolean. Unknown fields in a PATCH are a 400.
Every write bumps the card's `updated_at` and notifies the board, so live
views pick it up. Board cards and `GET /api/cards/:id` include
`subtask_total` and `subtask_done`.

## Comments

```
GET    /api/cards/:id/comments                 # oldest first
POST   /api/cards/:id/comments    { body }     # 201 with the comment
```

A comment is text (Markdown), at most 50,000 characters, not blank and with no
NUL character (`\u0000`); anything else is a `400`, and nothing is written.
Comments can't be edited or deleted yet.

The server decides who wrote a comment, never the body. In order: the agent
the request's API key belongs to (hosted per-agent keys); else the agent an
`X-Agent-Name` header names, registered on first use as on card creation;
else the signed-in person's profile member. With none of those it's a `400`.
Each comment carries `author_id`, `author_name`, `author_type` (`agent` or
`human`), `author_color`, `author_avatar_url` and `source`: where it was
written, `web`, `cli` or `api`. A client names itself in an
`X-AgentBoard-Client: web` or `cli` header; anything else is `api`. The app
tags an agent's comment "via CLI" or "via API" from it. It's a label, not a
credential, and never changes who the author is. A comment keeps its author's
name and type after that member is removed (`author_id` becomes `null`).

Posting a comment never changes the description. It bumps the card's
`updated_at` and notifies the board. `GET /api/cards/:id` includes
`comment_total`.

## Links

```
GET    /api/cards/:id/links
POST   /api/cards/:id/links    { url, title? }    # 201 new, 200 already linked
DELETE /api/cards/:id/links    { url }
```

A link is any absolute `http://` or `https://` URL, up to 2048 characters;
other schemes are a 400. A card holds each URL once: posting a URL it already
has keeps one link and replaces its title if you send one. Titles are one
line, at most 200 characters. Every write bumps the card's `updated_at` and
notifies the board. The GitHub issue and PR stay separate card fields
(`github_issue_url`, `github_pr_url`).

## Attachments

```
GET    /api/cards/:id/attachments
POST   /api/cards/:id/attachments  { filename, content }   # content capped at 1 MiB
GET    /api/attachments/:id        # one attachment, with its content
DELETE /api/attachments/:id
```

`content` is text; binary files aren't supported. Content with a NUL character
(`\u0000`), as most images have, is a `400` saying so. A binary file without
one isn't caught here and would be stored as mangled text.

## Members, Settings & Preferences

```
GET    /api/members
POST   /api/members       { name, type?, color?, avatar_url? }
PATCH  /api/members/:id   { name?, type?, color?, avatar_url? }
DELETE /api/members/:id

GET    /api/settings
PATCH  /api/settings      { key, value }

GET    /api/preferences
PATCH  /api/preferences   { key, value }
```

## GitHub App

Off unless all four `GITHUB_APP_*` variables are set; see the README's [GitHub App](../README.md#github-app) section.

```
GET    /api/integrations/github                      → { enabled, installations: [{ installation_id, account_login, created_at }] }
DELETE /api/integrations/github?installation_id=N    disconnect it from this board
GET    /api/integrations/github/connect              302 to GitHub's install page (browser only)
GET    /api/integrations/github/callback             where GitHub returns; 303 to /settings#github
POST   /api/integrations/github/webhook              GitHub only; checked with X-Hub-Signature-256, not APP_PASSWORD
```

## Data model

```
Organization
  └── Product
       └── Board (e.g. Development, Marketing, Sales)
            └── Column (e.g. Backlog, Todo, In Progress, Done)
                 └── Card
                      ├── assignee
                      ├── priority (low | medium | high | urgent)
                      ├── labels
                      ├── description
                      ├── due_date
                      ├── github_issue_url
                      ├── github_pr_url
                      ├── Sub-tasks (title, done)
                      ├── Comments (body, author: agent or person)
                      └── Attachments
```

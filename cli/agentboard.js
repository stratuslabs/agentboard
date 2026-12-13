#!/usr/bin/env node

"use strict";

// ---------------------------------------------------------------------------
// AgentBoard CLI
// ---------------------------------------------------------------------------
// Remote-only — set AGENTBOARD_URL (+ AGENTBOARD_TOKEN if auth enabled).
// For local development, point AGENTBOARD_URL to http://localhost:3000.
// ---------------------------------------------------------------------------

const fs = require("fs");
const os = require("os");
const path = require("path");

const VERSION = require("./package.json").version;
const USER_AGENT = `agentboard-cli/${VERSION} (${process.platform} ${process.arch}; node ${process.versions.node})`;

// ---- Helpers --------------------------------------------------------------

// "slug (Name), ..." so an error shows what actually exists: a board's
// columns, or the orgs and products you can see. A column's slug follows its
// name, so a renamed column no longer answers to its old slug.
function describeNamed(items) {
  return items.map((c) => (c.name && c.name !== c.slug ? `${c.slug} (${c.name})` : c.slug)).join(", ");
}

// First line-ish of a response body, enough to recognise a login page.
function snippet(text, max = 200) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

function die(msg, code = 1) {
  process.stderr.write(`Error: ${msg}\n`);
  process.exit(code);
}

// A failure with a message meant for the user. Requests throw it instead of
// exiting so a command working through several cards can report one card's
// failure and carry on; anything that doesn't catch it exits as die() would.
class CliError extends Error {}

// ---- Descriptions ---------------------------------------------------------

// A description change that would leave the card with no text. A script's
// `--set "$(generate)"` passes "" when the generator fails, and that used to
// wipe the card's description without a word (AB-110), so empty text is
// refused and `notes <id> --clear` is the way to empty one on purpose.
function isBlank(text) {
  return String(text).trim() === "";
}

function blankDescriptionError(flag, id) {
  return `${flag} has no text, so it would wipe the description of ${id}. Nothing was changed. ` +
    `To empty a description on purpose, run: agentboard notes ${id} --clear`;
}

// ---- Comments -------------------------------------------------------------

// A card id as commands take it: its number, or its key (AB-142).
const CARD_ID = /^([1-9][0-9]*|[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]*)$/;

const NO_COMMENTS = "This AgentBoard server doesn't have comments yet. Update it to post and read them.";

// True when a comments request failed because the server predates comments
// (AB-83): core answers a route it doesn't have with a JSON "No API route"
// 404, and older servers with an HTML page. A missing card is a JSON 404 too,
// with another message, and stays an error.
function commentsMissing(err) {
  return err instanceof CliError && err.status === 404 && (err.apiError === null || /^No API route\b/.test(err.apiError));
}

function commentAuthor(comment) {
  return `${comment.author_name} (${comment.author_type === "agent" ? "agent" : "person"})`;
}

// "2026-12-08 19:40 UTC", or the value as sent if it isn't a date.
function commentTime(value) {
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? String(value ?? "") : `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

// Comments for reading: who and when on one line, then the text indented
// under it, a blank line between comments.
function formatComments(comments) {
  if (comments.length === 0) return "(no comments)\n";
  return comments
    .map((c) => {
      const body = String(c.body ?? "").replace(/\s+$/, "").split("\n").map((line) => (line ? `  ${line}` : "")).join("\n");
      return `#${c.id}  ${commentAuthor(c)}  ${commentTime(c.created_at)}\n${body}`;
    })
    .join("\n\n") + "\n";
}

// A comment just posted. --quiet prints the card key for notes --append, as
// it always has, and the comment id for comment add.
function outputComment(comment, ref, flags, quietField = null) {
  if (flags.json) output(comment, flags);
  else if (flags.quiet) process.stdout.write(`${quietField ? comment[quietField] : ref}\n`);
  else process.stdout.write(`Posted comment ${comment.id} on ${ref} as ${commentAuthor(comment)}\n`);
}

// "12 characters", counted as people count them, not in UTF-16 code units.
function characters(text) {
  const n = Array.from(String(text ?? "")).length;
  return `${n} character${n === 1 ? "" : "s"}`;
}

// ---- Label edits ----------------------------------------------------------

// Labels are stored as one comma-separated string. These split it the same
// way the web app does (trim, drop empties) and compare case-insensitively,
// like the board's label filter.
function splitLabels(value) {
  return String(value ?? "").split(",").map((l) => l.trim()).filter(Boolean);
}

// Read --add-label / --remove-label from parsed flags. Returns null when
// neither is given; dies on usage errors before anything is sent.
function parseLabelEdit(flags) {
  const hasAdd = flags["add-label"] !== undefined;
  const hasRemove = flags["remove-label"] !== undefined;
  if (!hasAdd && !hasRemove) return null;
  if (flags.label !== undefined) {
    die("--label replaces all labels; use it on its own, or use --add-label / --remove-label to change single labels");
  }
  const add = [];
  const remove = [];
  for (const [flag, list] of [["add-label", add], ["remove-label", remove]]) {
    if (flags[flag] === undefined) continue;
    for (const value of flags[flag]) {
      const labels = splitLabels(value);
      if (labels.length === 0) die(`--${flag} needs at least one label`);
      list.push(...labels);
    }
  }
  const removing = new Set(remove.map((l) => l.toLowerCase()));
  const both = add.find((l) => removing.has(l.toLowerCase()));
  if (both !== undefined) die(`'${both}' is in both --add-label and --remove-label`);
  return { add, remove };
}

// Apply an edit to a card's current labels string. Keeps the order and
// spelling of labels the card already has, appends new ones, and reports
// labels that were already there or already absent.
function applyLabelEdit(current, { add, remove }) {
  const before = splitLabels(current);
  const notes = [];
  const removing = new Set(remove.map((l) => l.toLowerCase()));
  const kept = before.filter((l) => !removing.has(l.toLowerCase()));
  const had = new Set(before.map((l) => l.toLowerCase()));
  for (const l of remove) {
    if (!had.has(l.toLowerCase())) notes.push(`Card {id} doesn't have label '${l}'`);
  }
  const seen = new Set(kept.map((l) => l.toLowerCase()));
  for (const l of add) {
    const k = l.toLowerCase();
    if (seen.has(k)) {
      if (had.has(k)) notes.push(`Card {id} already has label '${l}'`);
      continue;
    }
    seen.add(k);
    kept.push(l);
  }
  const changed =
    kept.length !== before.length || kept.some((l, i) => l !== before[i]);
  return { labels: kept.join(","), changed, notes };
}

// ---- Arg parser -----------------------------------------------------------

const BOOLEAN_FLAGS = new Set([
  "json", "quiet", "include-done", "help", "version", "force", "clear", "resume", "no-wait",
]);

// Flags that always take a value. The next argument is consumed even when it
// starts with "--", so `--description "--dry-run is broken"` keeps its text
// instead of turning it into a flag. `--flag=value` works too.
const VALUE_FLAGS = new Set([
  "product", "board", "board-id", "column", "to-product", "to-board",
  "priority", "assignee", "label", "description", "due", "title",
  "issue", "pr", "url", "file", "ids", "name", "emoji", "org", "type", "color",
  "avatar-url", "position", "set", "append", "key", "value", "out", "fields",
  "add-label", "remove-label", "before", "after", "email",
]);

// Value flags that may be given more than once. Their values collect into an
// array, so `--add-label a --add-label b` keeps both instead of the last.
const REPEATABLE_FLAGS = new Set(["add-label", "remove-label"]);

function setValueFlag(flags, key, value) {
  if (REPEATABLE_FLAGS.has(key)) (flags[key] ??= []).push(value);
  else flags[key] = value;
}

// Flags each command accepts, beyond --json/--quiet/--help/--version.
// Anything else is an error: an ignored flag reads as success when the
// command did something other than what was asked.
const COMMAND_FLAGS = {
  list: ["product", "board", "column", "priority", "label", "assignee", "include-done", "fields"],
  new: ["product", "board", "column", "priority", "assignee", "label", "description", "due"],
  status: [],
  show: [],
  rename: [],
  notes: ["set", "append", "clear"],
  attention: [],
  "my-tasks": ["assignee", "fields"],
  search: ["product", "include-done", "fields"],
  today: [],
  "past-due": ["assignee"],
  "org list": [],
  "org add": [],
  "org remove": [],
  "org rename": ["name"],
  "org reorder": ["ids"],
  "product list": ["org"],
  "product add": ["org", "emoji", "key"],
  "product remove": [],
  "product rename": ["name", "emoji", "key"],
  "product move": ["org"],
  "product reorder": ["ids"],
  "board list": ["product"],
  "board add": ["product"],
  "board remove": [],
  "board rename": ["name"],
  "board reorder": ["ids"],
  "board view": ["product", "board"],
  "column list": ["product", "board", "board-id"],
  "column add": ["product", "board", "board-id", "color"],
  "column remove": [],
  "column rename": ["name", "color", "position"],
  "member list": [],
  "member add": ["type", "color", "avatar-url"],
  "member remove": [],
  "member update": ["name", "type", "color", "avatar-url"],
  "task add": ["product", "board", "column", "description", "priority", "label", "assignee", "due"],
  "task list": ["product", "board", "column", "assignee", "priority", "label", "fields"],
  "task show": [],
  "task move": ["column", "to-product", "to-board", "before", "after"],
  "task update": ["title", "description", "assignee", "priority", "label", "add-label", "remove-label", "due", "issue", "pr"],
  "task done": [],
  "task remove": [],
  "task link": ["issue", "pr", "url", "title"],
  "task links": [],
  "task unlink": ["url"],
  "task attach": ["file"],
  "task attachments": [],
  "task reorder": ["ids"],
  settings: ["key", "value"],
  preferences: ["key", "value"],
  "attachment get": ["out", "force"],
  "attachment remove": [],
  "subtask list": [],
  "subtask add": [],
  "subtask done": [],
  "subtask undo": [],
  "subtask rename": [],
  "subtask remove": [],
  "comment list": [],
  "comment add": [],
  enroll: ["url", "name", "force"],
  signup: ["email", "name", "url", "force", "resume", "no-wait"],
};

const GLOBAL_FLAGS = ["json", "quiet", "help", "version"];

// ---- Per-command help -----------------------------------------------------
//
// `agentboard <command> --help` (or `agentboard help <command>`) prints the
// command's usage and every flag it accepts. Keys match COMMAND_FLAGS, and a
// test checks that each accepted flag is described here.

const FLAG_HELP = {
  product: ["<slug>", "Product slug (default: AGENTBOARD_PRODUCT)"],
  board: ["<slug>", "Board slug (default: AGENTBOARD_BOARD, else the product's default board)"],
  "board-id": ["<id>", "Board id, instead of --product and --board"],
  column: ["<col>", "Column slug or name, any case"],
  "to-product": ["<slug>", "Product to move the card to (needs --to-board)"],
  "to-board": ["<slug>", "Board to move the card to"],
  before: ["<id>", "Put the cards directly above this card, in its column"],
  after: ["<id>", "Put the cards directly below this card, in its column"],
  priority: ["<p>", "urgent, high, medium or low"],
  label: ["<l>", "Labels, comma-separated"],
  assignee: ["<name>", "Member name or id"],
  "include-done": ["", "Include cards in Done"],
  fields: ["<a,b>", "Fields to print, comma-separated: any card field, plus key, product, board, column and assignee. With --json, only these"],
  description: ["<text>", "Card description (Markdown)"],
  due: ["<date>", "Due date, e.g. 2026-11-01; none clears it"],
  title: ["<text>", "New title"],
  issue: ["<url>", "GitHub issue URL"],
  pr: ["<url>", "GitHub pull request URL"],
  url: ["<url>", "Link URL"],
  file: ["<path>", "File to attach"],
  ids: ["<1,2,3>", "Ids in their new order, comma-separated"],
  name: ["<text>", "New name"],
  emoji: ["<emoji>", "Emoji shown with the product"],
  org: ["<slug>", "Organization slug"],
  type: ["<t>", "agent or human"],
  color: ["<hex>", "Color, e.g. #3B82F6"],
  "avatar-url": ["<url>", "Avatar image URL"],
  position: ["<n>", "Position on the board"],
  set: ["<text>", "Replace the description. Empty text is refused; use --clear"],
  clear: ["", "Empty the description on purpose"],
  append: ["<text>", "Post the text as a comment on the card. The description is not changed"],
  key: ["<k>", "Key to change (with --value)"],
  value: ["<v>", "Value to set: JSON, or plain text"],
  out: ["<file|dir>", "Save to this file or directory instead of printing"],
  force: ["", "Overwrite an existing file with --out"],
  "add-label": ["<l>", "Add labels and keep the rest (a,b, or repeat the flag)"],
  "remove-label": ["<l>", "Remove only these labels (a,b, or repeat the flag)"],
  email: ["<address>", "Email address"],
  resume: ["", "Pick up the signup started earlier"],
  "no-wait": ["", "Print the link and exit without waiting"],
  json: ["", "JSON output"],
  quiet: ["", "IDs only"],
};

// usage: one or more usage lines, without "agentboard ". summary: one line.
// flags: per-command wording that replaces FLAG_HELP's.
const COMMAND_HELP = {
  list: {
    usage: ["list"],
    summary: "List cards on the current board. Done is hidden unless --include-done.",
    flags: { label: "Only cards with this label", assignee: "Only cards assigned to this member", column: "Only cards in this column", priority: "Only cards with this priority" },
  },
  new: { usage: ["new <title>"], summary: "Create a card on the current board." },
  status: {
    usage: ["status <id> [<id> ...] <column>"],
    summary: "Move cards to a column slug or name, any case. doing/wip mean in-progress and review means in-review when the board has no column by that slug.",
  },
  show: { usage: ["show <id>"], summary: "Show a card's details, with its link (url)." },
  rename: { usage: ["rename <id> <title>"], summary: "Rename a card." },
  notes: {
    usage: ["notes <id>", "notes <id> --set <text> | --clear", "notes <id> --append <text>"],
    summary:
      "Print a card's description, or replace it with --set or empty it with --clear. --append posts a comment instead, so the description stays a short summary; 'comment list <id>' reads them.",
    flags: { quiet: "With --set, --append or --clear, the card key only. Reading prints the description either way" },
  },
  attention: { usage: ["attention <id> on|off"], summary: "Set a card's priority to urgent (on) or medium (off)." },
  "my-tasks": {
    usage: ["my-tasks"],
    summary: "Cards assigned to you, with product, board and column.",
    flags: { assignee: "Member name or id (default: AGENTBOARD_AGENT_NAME)" },
  },
  search: {
    usage: ["search <text>"],
    summary:
      "Find cards in every product whose title, description or labels hold every word, or by key (AB-142). Done is hidden unless --include-done.",
    flags: {
      product: "Only this product's cards (default: every product; AGENTBOARD_PRODUCT is not used)",
      fields:
        "Fields to print, comma-separated: key, id, number, title, priority, labels, updated_at, url, done, product, board, column, assignee. show <key> has the rest",
    },
  },
  today: { usage: ["today"], summary: "Cards due today." },
  "past-due": {
    usage: ["past-due"],
    summary: "Overdue cards for one member.",
    flags: { assignee: "Member name or id (default: AGENTBOARD_AGENT_NAME)" },
  },
  "org list": { usage: ["org list"], summary: "List organizations." },
  "org add": { usage: ["org add <name>"], summary: "Create an organization." },
  "org remove": { usage: ["org remove <slug>"], summary: "Delete an organization." },
  "org rename": { usage: ["org rename <slug> --name <new-name>"], summary: "Rename an organization." },
  "org reorder": { usage: ["org reorder --ids <1,2,3>"], summary: "Set the order of organizations." },
  "product list": { usage: ["product list"], summary: "List products.", flags: { org: "Only this organization's products" } },
  "product add": {
    usage: ["product add <name> --org <slug> [--key <KEY>]"],
    summary: "Create a product.",
    flags: { key: "Card key prefix, e.g. AB, so card ids read AB-142" },
  },
  "product remove": { usage: ["product remove <slug>"], summary: "Delete a product." },
  "product rename": {
    usage: ["product rename <slug> [--name <n>] [--emoji <e>] [--key <KEY>]"],
    summary: "Change a product's name, emoji or card key. Cards keep answering to the old key.",
    flags: { key: "New card key prefix, e.g. AB" },
  },
  "product move": { usage: ["product move <slug> --org <org-slug>"], summary: "Move a product to another organization.", flags: { org: "Organization to move it to" } },
  "product reorder": { usage: ["product reorder --ids <1,2,3>"], summary: "Set the order of products." },
  "board list": { usage: ["board list --product <slug>"], summary: "List a product's boards." },
  "board add": { usage: ["board add <name> --product <slug>"], summary: "Create a board with the default columns." },
  "board remove": { usage: ["board remove <board-id>"], summary: "Delete a board." },
  "board rename": { usage: ["board rename <board-id> --name <new-name>"], summary: "Rename a board." },
  "board reorder": { usage: ["board reorder --ids <1,2,3>"], summary: "Set the order of boards." },
  "board view": { usage: ["board view [--product <slug>] [--board <slug>]"], summary: "Print a board's columns and their cards." },
  "column list": { usage: ["column list [--product <slug>] [--board <slug> | --board-id <id>]"], summary: "List a board's columns." },
  "column add": { usage: ["column add <name> [--product <slug>] [--board <slug> | --board-id <id>]"], summary: "Add a column to a board." },
  "column remove": { usage: ["column remove <column-id>"], summary: "Delete a column." },
  "column rename": { usage: ["column rename <column-id> [--name <n>] [--color <hex>] [--position <n>]"], summary: "Change a column's name, color or position." },
  "member list": { usage: ["member list"], summary: "List members, people and agents." },
  "member add": { usage: ["member add <name> [--type agent|human] [--color <hex>]"], summary: "Add a member." },
  "member remove": { usage: ["member remove <member-id>"], summary: "Remove a member." },
  "member update": { usage: ["member update <member-id> [--name <n>] [--type <t>] [--color <hex>]"], summary: "Change a member's name, type, color or avatar." },
  "task add": { usage: ["task add <title> --product <slug> [--board <slug>]"], summary: "Create a card on any board." },
  "task list": {
    usage: ["task list --product <slug> [--board <slug>]"],
    summary: "List cards on any board, Done included.",
    flags: { label: "Only cards with this label", assignee: "Only cards assigned to this member", column: "Only cards in this column", priority: "Only cards with this priority" },
  },
  "task show": { usage: ["task show <id>"], summary: "Show a card's details." },
  "task move": {
    usage: [
      "task move <id> [<id> ...] --column <col>",
      "task move <id> [<id> ...] --before <id> | --after <id>",
      "task move <id> --to-board <slug> [--column <col>]",
      "task move <id> --to-product <slug> --to-board <slug> [--column <col>]",
    ],
    summary: "Move cards to another column or next to another card, or one card to another board or product.",
    flags: { column: "Column slug or name, any case (default: the card's current column slug)" },
  },
  "task update": {
    usage: ["task update <id> [options]"],
    summary: "Change a card's fields. Only the flags you pass change.",
    flags: {
      label: "Replace all labels, comma-separated ('' clears them)",
      assignee: "Assign to this member",
      description: "New description (Markdown). Empty text is refused; empty it with notes <id> --clear",
    },
  },
  "task done": { usage: ["task done <id>"], summary: "Move a card to Done." },
  "task remove": { usage: ["task remove <id>"], summary: "Delete a card." },
  "task link": {
    usage: ["task link <id> --url <url> [--title <text>]", "task link <id> --issue <url> | --pr <url>"],
    summary: "Link any URL (a Slack thread, doc or design), or set the card's GitHub issue or PR.",
    flags: { url: "Any URL to link to the card", title: "Link text (with --url)" },
  },
  "task links": { usage: ["task links <id>"], summary: "List a card's links." },
  "task unlink": { usage: ["task unlink <id> --url <url>"], summary: "Remove a link from a card.", flags: { url: "The linked URL to remove" } },
  "task attach": { usage: ["task attach <id> --file <path>"], summary: "Attach a file to a card." },
  "task attachments": { usage: ["task attachments <id>"], summary: "List a card's attachments, with their ids." },
  "task reorder": {
    usage: ["task reorder --ids <AB-1,AB-2,...>"],
    summary: "Set the order of cards.",
    flags: { ids: "Card keys or ids in their new order, comma-separated" },
  },
  settings: {
    usage: ["settings", "settings --key <k> --value <v>"],
    summary: "List the instance's settings, or change one.",
    flags: { key: "Setting to change (with --value)" },
  },
  preferences: {
    usage: ["preferences", "preferences --key <k> --value <v>"],
    summary: "List your preferences, or change one.",
    flags: { key: "Preference to change (with --value)" },
  },
  "attachment get": {
    usage: ["attachment get <attachment-id> [--out <file|dir>] [--force]"],
    summary: "Print an attachment, or save it. Ids are in 'task attachments <card-id>'.",
    flags: { quiet: "The content only, or with --out the saved file's path" },
  },
  "attachment remove": { usage: ["attachment remove <attachment-id>"], summary: "Delete an attachment." },
  "subtask list": { usage: ["subtask list <card-id>"], summary: "Sub-tasks on a card, with progress." },
  "subtask add": { usage: ["subtask add <card-id> <title>"], summary: "Add a sub-task to the end of the list." },
  "subtask done": { usage: ["subtask done <subtask-id>"], summary: "Check a sub-task." },
  "subtask undo": { usage: ["subtask undo <subtask-id>"], summary: "Uncheck a sub-task." },
  "subtask rename": { usage: ["subtask rename <subtask-id> <title>"], summary: "Rename a sub-task." },
  "subtask remove": { usage: ["subtask remove <subtask-id>"], summary: "Delete a sub-task." },
  "comment list": {
    usage: ["comment list <card-id>"],
    summary: "A card's comments, oldest first, each with who wrote it: an agent or a person.",
    flags: { quiet: "Comment ids only" },
  },
  "comment add": {
    usage: ["comment add <card-id> <text>"],
    summary:
      "Post a comment on a card, as AGENTBOARD_AGENT_NAME (or the agent your key belongs to). Same as notes <id> --append. Text that starts with \"--\" goes after --.",
    flags: { quiet: "The new comment's id only" },
  },
  enroll: {
    usage: ["enroll <enrollment-token> --url <server>"],
    summary:
      "Trade the one-time token from a setup prompt for this agent's own key, and save the key, agent name, product and board for later commands. The key is never printed.",
    flags: {
      url: "Server URL (default: AGENTBOARD_URL)",
      name: "Agent name to ask for, if the setup prompt didn't set one",
      force: "Replace an existing saved config",
    },
  },
  signup: {
    usage: ["signup --email <address> [--name <agent>] [--url <server>]", "signup --resume"],
    summary:
      "Sign your person up for AgentBoard Cloud. Prints a link and a code for them; they open the link, sign in with that email and approve, and this agent's own key is saved like enroll's. The key is never printed. An agent that can't wait on a command can use --no-wait, send the link, then run signup --resume.",
    flags: {
      email: "Your person's email address. The link signs them in with it",
      name: "This agent's name on the board (default: agent)",
      url: "Server URL (default: AGENTBOARD_URL, else https://app.agentboard.to)",
      force: "Replace an existing saved config",
      resume: "Keep waiting on the signup this machine started earlier, and print its link again",
      "no-wait": "Print the link and exit 0; run signup --resume later to finish",
      quiet: "The link only",
    },
  },
};

function formatFlagRows(rows) {
  const width = Math.max(...rows.map(([left]) => left.length));
  return rows.map(([left, desc]) => `  ${left.padEnd(width)}  ${desc}`).join("\n");
}

// Commands whose answer has no ids ({ success: true }, { ok: true }, or a
// settings map), so --quiet has nothing to print and their help doesn't offer
// it. Every * remove and * reorder route answers that way, and so does
// DELETE /api/cards/:id/links (task unlink).
const NO_ID_COMMANDS = new Set(["settings", "preferences", "task unlink", "enroll"]);
function quietPrintsNoIds(key) {
  return / (remove|reorder)$/.test(key) || NO_ID_COMMANDS.has(key);
}

// Commands that print cards, whose --quiet prints card keys rather than ids.
const CARD_COMMANDS = new Set([
  "list", "new", "status", "show", "rename", "attention", "my-tasks", "search", "today", "past-due",
  "board view", "task add", "task list", "task show", "task move", "task update", "task done",
]);
const QUIET_CARD_KEYS = "Card keys only (AB-142), or ids on a server without keys";

function commandHelp(key) {
  const help = COMMAND_HELP[key];
  const lines = help.usage.map((u, i) => `${i === 0 ? "Usage:" : "      "} agentboard ${u}`);
  const names = [...COMMAND_FLAGS[key], "json", ...(quietPrintsNoIds(key) ? [] : ["quiet"])];
  const rows = names.map((f) => {
    const [arg, desc] = FLAG_HELP[f];
    const quietKeys = f === "quiet" && CARD_COMMANDS.has(key) ? QUIET_CARD_KEYS : null;
    return [`--${f}${arg ? ` ${arg}` : ""}`, (help.flags && help.flags[f]) || quietKeys || desc];
  });
  return `${lines.join("\n")}

${help.summary}

Options:
${formatFlagRows(rows)}

Run 'agentboard help' for all commands.
`;
}

function groupHelp(cmd) {
  const keys = Object.keys(COMMAND_HELP).filter((k) => k.startsWith(`${cmd} `));
  const rows = keys.map((k) => [`agentboard ${COMMAND_HELP[k].usage[0]}`, COMMAND_HELP[k].summary]);
  return `Usage: agentboard ${cmd} <subcommand> [options]

Commands:
${formatFlagRows(rows)}

Run 'agentboard ${cmd} <subcommand> --help' for its options.
`;
}

// The help text for a command line, or null for the general help. `args` is
// the positional arguments with any leading "help" removed.
function helpFor(args) {
  const [cmd, sub] = args;
  if (!cmd) return null;
  if (sub !== undefined && COMMAND_HELP[`${cmd} ${sub}`]) return commandHelp(`${cmd} ${sub}`);
  if (COMMAND_HELP[cmd]) return commandHelp(cmd);
  if (Object.keys(COMMAND_HELP).some((k) => k.startsWith(`${cmd} `))) return groupHelp(cmd);
  return null;
}

// Splits argv into positional arguments and flags. Strict by default: a
// malformed flag exits with an error. With { lenient: true } a malformed token
// is skipped instead, which main() uses to read a help or version request
// from a command line that wouldn't otherwise parse: someone who guessed a
// flag should still be able to see the flags that exist.
function parseArgs(argv, { lenient = false } = {}) {
  const fail = lenient ? () => {} : die;
  const args = argv.slice(2);
  const positional = [];
  const flags = {};
  let i = 0;

  while (i < args.length) {
    const arg = args[i];

    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }

    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const inline = eq === -1 ? undefined : arg.slice(eq + 1);

      if (BOOLEAN_FLAGS.has(key)) {
        if (inline !== undefined) fail(`--${key} does not take a value`);
        else flags[key] = true;
        i++;
      } else if (VALUE_FLAGS.has(key)) {
        if (inline !== undefined) {
          setValueFlag(flags, key, inline);
          i++;
        } else if (i + 1 < args.length) {
          const next = args[i + 1];
          // `--description --priority high` is a missing value, not a
          // description that reads "--priority". Taking it as text would
          // silently drop the flag that follows. Text that merely starts
          // with "--" ("--dry-run is broken") is still taken as given.
          const named = /^--([a-z][a-z-]*)$/.exec(next);
          if (named && (BOOLEAN_FLAGS.has(named[1]) || VALUE_FLAGS.has(named[1]))) {
            fail(`--${key} needs a value, but the next argument is the flag ${next}. To pass '${next}' as the text, write --${key}=${next}`);
            i++; // lenient: leave the next flag to be read on its own
            continue;
          }
          setValueFlag(flags, key, next);
          i += 2;
        } else {
          fail(`--${key} requires a value`);
          i++;
        }
      } else {
        fail(`Unknown flag: --${key}. Run 'agentboard help' for usage.`);
        i++;
      }
    } else if (/^-[a-zA-Z]/.test(arg)) {
      // No short flags exist; don't let `-q` pass as a positional argument.
      fail(`Unknown flag: ${arg}. Short flags aren't supported; use the --long form.`);
      i++;
    } else {
      positional.push(arg);
      i++;
    }
  }

  return { positional, flags };
}

// Reject flags the command doesn't use. Unknown commands are left for the
// dispatcher to report.
function checkFlags(positional, flags) {
  const [cmd, sub] = positional;
  const key = COMMAND_FLAGS[`${cmd} ${sub}`] ? `${cmd} ${sub}` : cmd;
  const allowed = COMMAND_FLAGS[key];
  if (!allowed) return;
  const unsupported = Object.keys(flags).filter(
    (f) => !allowed.includes(f) && !GLOBAL_FLAGS.includes(f)
  );
  if (unsupported.length > 0) {
    const list = unsupported.map((f) => `--${f}`).join(", ");
    const accepted = allowed.length ? allowed.map((f) => `--${f}`).join(", ") : "none";
    die(`'${key}' does not accept ${list}. Accepted flags: ${accepted}`);
  }
}

// ---- Output formatting ----------------------------------------------------

function formatTable(rows, columns) {
  if (!rows || rows.length === 0) return "(no results)";

  const widths = columns.map((c) => c.label.length);
  const data = rows.map((row) =>
    columns.map((c, ci) => {
      const val = String(row[c.key] ?? "");
      if (val.length > widths[ci]) widths[ci] = val.length;
      return val;
    })
  );

  // Cap column widths at 60 characters for readability
  const maxWidth = 60;
  widths.forEach((w, i) => {
    if (w > maxWidth) widths[i] = maxWidth;
  });

  const header = columns.map((c, i) => c.label.padEnd(widths[i])).join("  ");
  const separator = widths.map((w) => "-".repeat(w)).join("  ");
  const lines = data.map((row) =>
    row.map((val, i) => val.slice(0, widths[i]).padEnd(widths[i])).join("  ")
  );

  return [header, separator, ...lines].join("\n");
}

function output(data, flags, idField = "id") {
  if (flags.json) {
    process.stdout.write(JSON.stringify(data, null, 2) + "\n");
  } else if (flags.quiet) {
    const items = Array.isArray(data) ? data : [data];
    const idOf = typeof idField === "function" ? idField : (item) => item[idField];
    items.forEach((item) => process.stdout.write(String(idOf(item)) + "\n"));
  } else if (Array.isArray(data)) {
    if (data.length === 0) {
      process.stdout.write("(no results)\n");
    } else {
      const columns = Object.keys(data[0]).map((k) => ({ key: k, label: k }));
      process.stdout.write(formatTable(data, columns) + "\n");
    }
  } else if (typeof data === "object" && data !== null) {
    const maxKey = Math.max(...Object.keys(data).map((k) => k.length));
    for (const [k, v] of Object.entries(data)) {
      process.stdout.write(`${k.padEnd(maxKey)}  ${v ?? ""}\n`);
    }
  } else {
    process.stdout.write(String(data) + "\n");
  }
}

// ---- Attachments ----------------------------------------------------------

// The name to save an attachment under inside a directory. The server keeps
// whatever filename it was sent, so only its last path segment is used, and a
// name that is empty or only dots becomes attachment-<id>. This is what keeps
// a filename like "../../x" from writing outside the directory.
function attachmentFileName(attachment) {
  const raw = String(attachment.filename ?? "").replace(/\0/g, "").replace(/\\/g, "/");
  const base = path.posix.basename(raw);
  return base && !/^\.+$/.test(base) ? base : `attachment-${attachment.id}`;
}

// Where `--out` puts an attachment: into an existing directory under its own
// name, or at the path given. A path ending in a slash must be a directory.
function attachmentTarget(out, attachment) {
  const resolved = path.resolve(out);
  const isDir = (p) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  if (isDir(resolved)) return path.join(resolved, attachmentFileName(attachment));
  if (/[\\/]$/.test(out)) die(`Directory not found: ${resolved}`);
  if (!isDir(path.dirname(resolved))) die(`Directory not found: ${path.dirname(resolved)}`);
  return resolved;
}

// Write without replacing an existing file unless asked: "wx" fails if the
// file is already there, so nothing is overwritten between check and write.
// --force replaces a file but never writes through a symlink, since the link
// could point anywhere, outside the --out directory included. The lstat gives
// a clear message; O_NOFOLLOW closes the gap between it and the open where the
// platform has it.
function writeAttachment(file, content, force) {
  const symlinkError = () => die(`${file} is a symlink; won't write through it. Remove it or pick another --out.`);
  let flags = "wx";
  if (force) {
    try {
      if (fs.lstatSync(file).isSymbolicLink()) symlinkError();
    } catch (err) {
      if (err.code !== "ENOENT") die(`Could not write ${file}: ${err.message}`);
    }
    const c = fs.constants;
    flags = c.O_WRONLY | c.O_CREAT | c.O_TRUNC | (c.O_NOFOLLOW ?? 0);
  }
  try {
    fs.writeFileSync(file, content, { encoding: "utf-8", flag: flags });
  } catch (err) {
    if (err.code === "EEXIST") die(`${file} already exists. Pass --force to overwrite it.`);
    if (err.code === "ELOOP") symlinkError();
    die(`Could not write ${file}: ${err.message}`);
  }
}

/**
 * A card's readable key (AB-142): the one the server sent, else one built from
 * the product key and number that cross-product views send. Null without one.
 */
function cardKey(card) {
  if (card.key) return card.key;
  return card.product_key && card.number ? `${card.product_key}-${card.number}` : null;
}

/**
 * How the CLI names a card to people and to other commands: its key, which
 * is what the web app shows, or its id on a server from before keys. Every
 * command that takes a card takes either.
 */
function cardRef(card) {
  return cardKey(card) ?? card.id;
}

/**
 * The ids for `task reorder --ids`, which takes keys like every other card
 * command. The reorder route only takes ids and skips one it doesn't know, so
 * each key is looked up first, and anything that isn't a card stops the
 * reorder before it starts.
 */
async function cardIdsForReorder(req, list) {
  const refs = String(list).split(",").map((s) => s.trim()).filter(Boolean);
  if (refs.length === 0) die("Usage: agentboard task reorder --ids <AB-1,AB-2,...>");
  const ids = [];
  for (const ref of refs) {
    if (/^[1-9][0-9]*$/.test(ref)) {
      ids.push(Number(ref));
    } else if (/^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]*$/.test(ref)) {
      const card = await req("GET", `/api/cards/${encodeURIComponent(ref)}`, undefined, {
        404: `No card answers to ${ref}; nothing was reordered`,
      });
      ids.push(card.id);
    } else {
      die(`Not a card id or key: ${ref}`);
    }
  }
  return ids;
}

/**
 * output() for a card or a list of them: --quiet prints keys, and the plain
 * output starts with key, link and id. --json is left as the server sent it.
 */
function outputCard(data, flags) {
  if (flags.json || flags.quiet) {
    output(data, flags, cardRef);
  } else {
    output(Array.isArray(data) ? data.map(keyFirst) : keyFirst(data), flags);
  }
}

/**
 * A card led by its key and link (`url`), where a reader looks first, with
 * the id after them. Servers send the link they're reached at; one from
 * before cards carried it gets a `/c/<id>` link built from AGENTBOARD_URL,
 * since such a server may not resolve keys there.
 */
function withCardUrl(card, baseUrl) {
  if (!card || typeof card !== "object" || card.id === undefined) return card;
  const url =
    card.url ?? `${baseUrl.replace(/\/+$/, "")}/c/${encodeURIComponent(String(card.id))}`;
  return keyFirst({ ...card, url });
}

/** The same card with its key, link and id as the first fields, in that order. */
function keyFirst(card) {
  if (!card || typeof card !== "object" || card.id === undefined) return card;
  const key = cardKey(card);
  const first = { ...(key ? { key } : {}), ...(card.url ? { url: card.url } : {}), id: card.id };
  return { ...first, ...Object.fromEntries(Object.entries(card).filter(([k]) => !(k in first))) };
}

// ---- Created cards --------------------------------------------------------

/**
 * `--due none` (or `null`, any case) means no due date: on `task update` it
 * clears the card's date. The API takes null for that; the word itself would
 * reach Postgres as text and be refused (AB-114).
 */
function clearsDue(value) {
  return typeof value === "string" && /^(none|null)$/i.test(value.trim());
}

/** The POST /api/cards body for `new` and `task add`, minus the column. */
function newCardFields(title, flags) {
  const fields = {
    title,
    description: flags.description || "",
    priority: flags.priority || "medium",
    labels: flags.label || "",
  };
  if (flags.assignee) fields.assignee = flags.assignee;
  if (flags.due && !clearsDue(flags.due)) fields.due_date = flags.due;
  return fields;
}

/**
 * A created card with its product, board and column. Values the server sent
 * win; the CLI's own resolution only fills fields an older server left out.
 */
function withCreatedLocation(card, product, board, column) {
  const pick = (v, fallback) => (v === undefined || v === null ? fallback : v);
  return {
    ...card,
    column_slug: pick(card.column_slug, column.slug),
    column_name: pick(card.column_name, column.name),
    board_id: pick(card.board_id, board.id),
    board_slug: pick(card.board_slug, board.slug),
    board_name: pick(card.board_name, board.name),
    product_id: pick(card.product_id, product.id),
    product_slug: pick(card.product_slug, product.slug),
    product_name: pick(card.product_name, product.name),
  };
}

/** "Created AB-12 on agentboard/development in Todo" */
function createdLine(card) {
  const label = card.key ? card.key : `card ${card.id}`;
  const product = card.product_slug || card.product_name;
  const board = card.board_slug || card.board_name;
  const column = card.column_name || card.column_slug;
  return `Created ${label} on ${product}/${board} in ${column}`;
}

/** --json and --quiet as usual; the text output leads with where it landed. */
function outputCreated(card, flags) {
  if (!flags.json && !flags.quiet) process.stdout.write(createdLine(card) + "\n");
  outputCard(card, flags);
}

// ---- Status aliases -------------------------------------------------------

const STATUS_ALIASES = {
  backlog: "backlog",
  todo: "todo",
  doing: "in-progress",
  "in-progress": "in-progress",
  wip: "in-progress",
  review: "in-review",
  "in-review": "in-review",
  done: "done",
  blocked: "blocked",
};

// A column the board really has wins over the legacy alias table: once a
// column is named "Doing" its slug is `doing`, and `status <id> doing` must
// reach it rather than being rewritten to `in-progress`.
/**
 * A product's default board, when no board was named:
 * 1. the default the product has set, if that board still exists;
 * 2. the only board, when there is exactly one;
 * 3. on an older server that has no notion of defaults (the field is absent),
 *    the board slugged `development`, which is what the CLI always assumed.
 * Never "the first board": reordering boards would silently move every agent.
 */
function pickDefaultBoard(product, boards) {
  if (!boards || boards.length === 0) return null;
  if (product.default_board_id != null) {
    const set = boards.find((b) => b.id === product.default_board_id);
    if (set) return set;
  }
  if (boards.length === 1) return boards[0];
  if (!("default_board_id" in product)) {
    return boards.find((b) => b.slug === "development") || null;
  }
  return null;
}

function describeBoards(boards) {
  return [...boards]
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((b) => `${b.slug} (${b.name})`)
    .join(", ");
}

// "Product 'x' not found. Available: a (A), b (B)" for an org, product or
// board that didn't resolve, so a typo doesn't need a second command to fix.
// `items` is described in the order given; `kind` is plural, for the
// nothing-exists case.
function notFound(what, tried, where, items, describe, kind) {
  const head = `${what} '${tried}' not found${where ? ` in ${where}` : ""}.`;
  if (!items || items.length === 0) {
    return `${head} ${where ? "It has" : "You have"} no ${kind} yet.`;
  }
  return `${head} Available: ${describe(items)}`;
}

// A column by slug or name, in this order: an exact slug, an exact name, then
// a slug or name that matches ignoring case, then a legacy alias. A renamed
// Backlog is named "Inbox" but keeps the slug `backlog`, so `inbox` has to
// reach it. When the case-insensitive pass matches more than one column (say
// "Review" and "review"), refuse rather than pick one, and suggest slugs: they
// are unique per board and exact slugs win, whereas one column's exact name
// can be another column's slug.
function findColumn(cols, input) {
  const exact = cols.find((c) => c.slug === input) || cols.find((c) => c.name === input);
  if (exact) return exact;
  const want = String(input).toLowerCase();
  const loose = cols.filter(
    (c) => String(c.slug).toLowerCase() === want || String(c.name ?? "").toLowerCase() === want
  );
  if (loose.length === 1) return loose[0];
  if (loose.length > 1) {
    // Thrown, not die(): in a batch move it's that card's failure. Uncaught,
    // main() exits with it as before.
    throw new CliError(
      `Column '${input}' matches more than one column: ${describeNamed(loose)}. ` +
        `Use one of these slugs: ${loose.map((c) => c.slug).join(", ")}.`
    );
  }
  const alias = Object.hasOwn(STATUS_ALIASES, want) ? STATUS_ALIASES[want] : null;
  return (alias && cols.find((c) => c.slug === alias)) || null;
}

// Move each card in `ids`, in order. `moveOne(id)` resolves to
// { card, column } or throws a CliError. One id keeps the single-card output:
// the moved card, or that card's error and exit 1. With several, every card
// gets a line, a failed card doesn't stop the rest, and the exit code is 1 if
// any move failed, followed by a count and the ids that failed.
async function moveEach(ids, flags, moveOne) {
  if (ids.length === 1) {
    outputCard((await moveOne(ids[0])).card, flags);
    return;
  }
  const results = [];
  for (const id of ids) {
    try {
      const { card, column } = await moveOne(id);
      results.push({ id, ok: true, column: column.slug, card });
      if (flags.json) continue;
      if (flags.quiet) process.stdout.write(`${cardRef(card)}\n`);
      else process.stdout.write(`Moved ${cardRef(card)} to ${column.name || column.slug}\n`);
    } catch (err) {
      if (!(err instanceof CliError)) throw err;
      results.push({ id, ok: false, error: err.message });
      process.stderr.write(`Error: ${id}: ${err.message}\n`);
    }
  }
  if (flags.json) process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  const failed = results.filter((r) => !r.ok);
  if (failed.length > 0) {
    process.stderr.write(
      `Moved ${results.length - failed.length} of ${results.length} cards; ` +
        `${failed.length} failed: ${failed.map((r) => r.id).join(", ")}\n`
    );
    // exitCode rather than exit(), so piped output is flushed first.
    process.exitCode = 1;
  }
}

/** A card number or key (142, AB-142, ab-142), the forms every card command takes. */
function isCardRef(ref) {
  return /^[1-9][0-9]*$/.test(ref) || /^[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]*$/.test(ref);
}

/**
 * `task move <id> [<id> ...] --before <id> | --after <id>` (AB-112): put cards
 * directly above or below another card, as a drag on the board does. The cards
 * join that card's column in the order given, then the whole column is written
 * back in its new order through the reorder route, the same two calls the
 * board makes after a drag. Writing only the moved cards' positions would
 * collide with the cards around them, which is why a partial
 * `task reorder --ids` list didn't work for this.
 *
 * Every card is looked up before anything is written, so a typo moves
 * nothing, and running the same command again leaves the column as it is.
 */
async function placeCards(req, refs, flags) {
  const placement = flags.before !== undefined ? "before" : "after";
  const anchorRef = String(flags[placement]);
  for (const ref of [anchorRef, ...refs]) {
    if (!isCardRef(ref)) die(`Not a card id or key: ${ref || "(empty)"}`);
  }
  const lookUp = (ref) =>
    req("GET", `/api/cards/${encodeURIComponent(ref)}`, undefined, {
      404: `No card answers to ${ref}; nothing was moved`,
    });

  const anchor = await lookUp(anchorRef);
  if (anchor.board_id === undefined || anchor.column_id === undefined) {
    throw new CliError(`This server is too old for --${placement}; update AgentBoard.`);
  }
  const moving = [];
  for (const ref of refs) {
    const card = await lookUp(ref);
    if (card.id === anchor.id) {
      throw new CliError(`Can't put ${cardRef(anchor)} next to itself; nothing was moved`);
    }
    if (card.board_id !== anchor.board_id) {
      throw new CliError(
        `${cardRef(card)} and ${cardRef(anchor)} are on different boards ` +
          `(${card.board_slug ?? card.board_id} and ${anchor.board_slug ?? anchor.board_id}); nothing was moved. ` +
          `Move ${cardRef(card)} to ${anchor.board_slug ?? "that board"} first with --to-board, then run --${placement} again.`
      );
    }
    if (!moving.some((c) => c.id === card.id)) moving.push(card);
  }

  // The column as the board shows it. A server that ignored column_id would
  // answer with every card, so only the anchor's column counts.
  const columnCards = async () =>
    (await req("GET", `/api/cards?column_id=${encodeURIComponent(anchor.column_id)}`)).filter(
      (c) => c.column_id === anchor.column_id
    );
  const movingIds = new Set(moving.map((c) => c.id));
  const rest = (await columnCards()).map((c) => c.id).filter((id) => !movingIds.has(id));
  const at = rest.indexOf(anchor.id);
  if (at === -1) {
    throw new CliError(`${cardRef(anchor)} left its column while this ran; nothing was moved. Run it again.`);
  }
  const split = placement === "before" ? at : at + 1;
  const ids = [...rest.slice(0, split), ...moving.map((c) => c.id), ...rest.slice(split)];

  for (const card of moving) {
    if (card.column_id !== anchor.column_id) {
      await req("PATCH", `/api/cards/${card.id}/move`, { column_id: anchor.column_id, position: ids.indexOf(card.id) });
    }
  }
  await req("PATCH", "/api/cards/reorder", { ids });

  // Read the cards back, so the output shows where they landed.
  const landed = new Map((await columnCards()).map((c) => [c.id, c]));
  const placed = moving.map((c) => landed.get(c.id) ?? c);
  if (placed.length > 1 && !flags.json && !flags.quiet) {
    const column = anchor.column_name || anchor.column_slug || "its column";
    process.stdout.write(`Moved ${placed.map(cardRef).join(", ")} ${placement} ${cardRef(anchor)} in ${column}\n`);
  } else {
    outputCard(placed.length === 1 ? placed[0] : placed, flags);
  }
}

// ===========================================================================
// HTTP request helper
// ===========================================================================

function makeReq(baseUrl, password, agentName) {
  const base = baseUrl.replace(/\/+$/, "");

  // `hints` maps an HTTP status to a sentence added to that error, for a
  // failure that has a likely, fixable cause.
  async function req(method, urlPath, body, hints = {}) {
    const url = `${base}${urlPath}`;
    const headers = {};
    // Only set Content-Type on requests with a body
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (password) headers.Authorization = `Bearer ${password}`;
    // Names the client, so a comment from here is tagged "via CLI" in the app.
    headers["X-AgentBoard-Client"] = "cli";
    // And its version and platform, which Cloud's signup approval page shows
    // the person, so they can tell their agent's request from someone else's.
    headers["User-Agent"] = USER_AGENT;
    // Only send agent name on POST (card creation) to avoid silent reassignment on updates
    if (agentName && method === "POST") headers["X-Agent-Name"] = agentName;

    const opts = { method, headers, redirect: "manual" };
    if (body !== undefined) opts.body = JSON.stringify(body);

    let res = await send(url, opts);

    // Follow redirects manually so the auth header survives them — but only
    // while we stay on the origin the user configured. Forwarding the Bearer
    // token to whatever host a redirect names would hand the password to
    // anyone able to inject a Location response.
    const origin = new URL(base).origin;
    let redirects = 0;
    while (
      (res.status === 301 || res.status === 302 || res.status === 307 || res.status === 308) &&
      redirects < 5
    ) {
      const location = res.headers.get("location");
      if (!location) break;
      const nextUrl = new URL(location, url);
      if (nextUrl.origin !== origin) {
        throw new CliError(`Refusing to follow cross-origin redirect to ${nextUrl.origin}`);
      }
      const redirectOpts = { method, headers, redirect: "manual" };
      if (body !== undefined) {
        redirectOpts.body = JSON.stringify(body);
      }
      res = await send(nextUrl, redirectOpts);
      redirects++;
    }

    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      let json = false;
      let body = null;
      try {
        const j = JSON.parse(text);
        msg = j.error || JSON.stringify(j);
        json = true;
        body = j;
      } catch {
        // not JSON; show the body as it came
      }
      const hint = hints[res.status];
      const err = new CliError(`HTTP ${res.status}: ${snippet(msg) || res.statusText}${hint ? `. ${hint}` : ""}`);
      // For a caller that tells one failure from another, such as a route
      // an older server doesn't have.
      err.status = res.status;
      err.apiError = json ? String(msg) : null;
      err.body = body;
      err.retryAfter = res.headers.get("retry-after");
      throw err;
    }
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      // A proxy, login page or wrong AGENTBOARD_URL answers 200 with HTML.
      throw new CliError(
        `Expected JSON from ${method} ${url} but got ${res.headers.get("content-type") || "an unknown content type"}: ${snippet(text)}`
      );
    }
  }

  // fetch() rejects with a bare "fetch failed" when nothing answers; say
  // which server that was and why, so a wrong URL or DNS failure is obvious.
  async function send(target, opts) {
    try {
      return await fetch(target, opts);
    } catch (err) {
      const cause = err.cause && (err.cause.code || err.cause.message);
      throw new CliError(`Could not reach ${base}${cause ? ` (${cause})` : ""}: ${err.message}`);
    }
  }

  return req;
}

// ===========================================================================
// Saved config: `agentboard enroll`
// ===========================================================================
//
// A setup prompt carries a short-lived, single-use enrollment token rather
// than the agent's long-lived key, so a prompt pasted into a chat or a model
// transcript doesn't leak a working credential. `enroll` trades the token for
// the key and keeps it in a file only this user can read. Environment
// variables still win, and the saved key is only ever sent to the server it
// came from.

const ENROLL_USAGE = "Usage: agentboard enroll <enrollment-token> --url <server> [--name <agent>] [--force]";

// AGENTBOARD_CONFIG, else $XDG_CONFIG_HOME/agentboard/config.json, else
// ~/.config/agentboard/config.json.
function configPath() {
  if (process.env.AGENTBOARD_CONFIG) return process.env.AGENTBOARD_CONFIG;
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(base, "agentboard", "config.json");
}

// A server URL compared as written by people: case-insensitive scheme and
// host, no trailing slash.
function normalizeServerUrl(url) {
  const raw = String(url).trim();
  try {
    const u = new URL(raw);
    return `${u.origin}${u.pathname}`.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

// The saved config, or null when there is none. A file that exists but can't
// be used throws a CliError naming it.
function readConfig(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new CliError(`Could not read ${file}: ${err.message}`);
  }
  let config;
  try {
    config = JSON.parse(text);
  } catch (err) {
    throw new CliError(`${file} is not valid JSON (${err.message}). Fix it, or replace it with 'agentboard enroll <token> --force'.`);
  }
  if (!config || typeof config !== "object" || typeof config.url !== "string" || !config.url) {
    throw new CliError(`${file} has no server url. Fix it, or replace it with 'agentboard enroll <token> --force'.`);
  }
  return config;
}

// Server, key, agent and scope for a command: flags, then the environment,
// then the saved config, which only applies to the server it was saved for.
// A product named by a flag or the environment doesn't pick up the saved
// board, which belongs to the saved product.
function connectionSettings(flags) {
  const env = process.env;
  let config = null;
  try {
    config = readConfig(configPath());
  } catch (err) {
    // With the server in the environment the saved config isn't needed;
    // without it, the broken file is the reason nothing works.
    if (!env.AGENTBOARD_URL) die(err.message);
    process.stderr.write(`Warning: ignoring saved config. ${err.message}\n`);
  }
  const url = env.AGENTBOARD_URL || (config && config.url) || "";
  const saved =
    config && url && normalizeServerUrl(url) === normalizeServerUrl(config.url) ? config : {};
  const product = flags.product || env.AGENTBOARD_PRODUCT || "";
  return {
    url,
    token: env.AGENTBOARD_TOKEN || saved.token || "",
    agentName: env.AGENTBOARD_AGENT_NAME || saved.agent_name || "",
    product: product || saved.product || "",
    board: flags.board || env.AGENTBOARD_BOARD || (product ? "" : saved.board || ""),
  };
}

// Before the token is spent: refuse to clobber a saved config without
// --force, and make sure the directory can take the file.
function prepareConfigWrite(file, force, unspent = "the enrollment token is unused") {
  if (fs.existsSync(file) && !force) {
    die(`${file} already exists. Pass --force to replace it (${unspent}).`);
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.accessSync(path.dirname(file), fs.constants.W_OK);
  } catch (err) {
    die(`Can't save the config to ${file}: ${err.message}. Set AGENTBOARD_CONFIG to a writable path (${unspent}).`);
  }
}

// Written to a private temp file and moved into place, so the key is never
// readable by others, even briefly, and a crash leaves no half-written file.
function writeConfig(file, config, force) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  try {
    fs.chmodSync(tmp, 0o600);
    if (force) {
      fs.renameSync(tmp, file);
    } else {
      fs.linkSync(tmp, file); // fails if the file appeared meanwhile
      fs.unlinkSync(tmp);
    }
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

async function enroll(positional, flags) {
  const token = positional[1];
  if (!token || positional.length > 2) die(ENROLL_USAGE);
  const rawUrl = flags.url || process.env.AGENTBOARD_URL;
  if (!rawUrl) die(`Pass the server with --url <server>, or set AGENTBOARD_URL. ${ENROLL_USAGE}`);
  const url = serverUrl(rawUrl);

  const file = configPath();
  prepareConfigWrite(file, flags.force);

  const req = makeReq(url, token, "");
  const refused =
    "Enrollment tokens work once and expire within minutes; ask your human for a new setup prompt. A self-hosted AgentBoard has no enrollment: set AGENTBOARD_TOKEN instead";
  const noEnroll = "This server doesn't support enrollment tokens. On a self-hosted AgentBoard, set AGENTBOARD_TOKEN to its shared password instead";
  const res = await req("POST", "/api/agents/enroll", flags.name ? { name: flags.name } : {}, {
    401: refused,
    403: refused,
    404: noEnroll,
    405: noEnroll,
  });
  if (!res || typeof res.key !== "string" || !res.key) {
    die("The server accepted the enrollment token but sent back no key, so nothing was saved. Ask your human for a new setup prompt.");
  }

  const details = { url };
  const agentName = res.agent_name || flags.name || "";
  if (agentName) details.agent_name = agentName;
  if (res.product) details.product = res.product;
  if (res.board) details.board = res.board;
  const saved = { url, token: res.key };
  for (const k of ["agent_name", "product", "board"]) if (details[k]) saved[k] = details[k];
  try {
    writeConfig(file, saved, flags.force);
  } catch (err) {
    die(`Got this agent's key but couldn't save it to ${file}: ${err.message}. The enrollment token is now used up; ask your human for a new setup prompt.`);
  }

  if (flags.json) {
    output({ ...details, config: file }, flags);
  } else if (!flags.quiet) {
    const scope = details.product ? `, working on ${details.product}${details.board ? `/${details.board}` : ""}` : "";
    process.stdout.write(
      `Enrolled${agentName ? ` as ${agentName}` : ""} on ${url}${scope}.\nSaved to ${file}; agentboard commands use it from now on.\n`
    );
  }
}

// ===========================================================================
// Signing up: `agentboard signup`
// ===========================================================================
//
// For a person with no AgentBoard account yet (AB-166). Their agent starts a
// signup on Cloud and gets back a link and a short code. The person opens the
// link, signs in with that email and approves; meanwhile the CLI polls, like
// a device-code login, and receives this agent's own key exactly once.
// Nothing is created until the person approves, and the CLI checks it can
// save the key before it starts one.
//
// The device code is the CLI's secret for picking up the key. It is kept
// next to the config file it will be saved to (config.json.signup-pending),
// private like the config, so an agent whose shell gave up can run
// `signup --resume`, and running signup again for the same email picks up the
// waiting signup instead of starting another. Named after its config file, so
// agents with their own AGENTBOARD_CONFIG in one directory can't pick up, or
// replace, each other's signup.

const SIGNUP_USAGE =
  "Usage: agentboard signup --email <address> [--name <agent>] [--url <server>] [--no-wait] [--force], or agentboard signup --resume";
const DEFAULT_SIGNUP_URL = "https://app.agentboard.to";
const NO_SIGNUP =
  "This server doesn't offer signup. A self-hosted AgentBoard has no accounts: set AGENTBOARD_URL and AGENTBOARD_TOKEN instead";
// Starting a signup needs no login, so a 401 means the server put signup
// behind one: AgentBoard Cloud before agent signup went live there, or a
// self-hosted AgentBoard with a password.
function signupLocked(url) {
  return (
    `${url} wants a login before it takes a signup, so it isn't taking agent signups. ` +
    `If it's AgentBoard Cloud, your person can sign up at ${url}/signup, then give you a setup prompt from Settings → Connect an agent. ` +
    "A self-hosted AgentBoard has no accounts: set AGENTBOARD_URL and AGENTBOARD_TOKEN instead"
  );
}
// Failed polls in a row (server errors, dropped connections) to ride out
// before giving up and leaving the signup for --resume.
const SIGNUP_POLL_RETRIES = 5;
// Approving extends a signup to at least 15 minutes after the approval, so a
// signup past its first deadline may still have a key waiting.
const SIGNUP_APPROVAL_GRACE_MS = 16 * 60 * 1000;

function pendingSignupPath(file) {
  return `${file}.signup-pending`;
}

function sameEmail(a, b) {
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

// "14:32 UTC": when the link stops working, for a person in any time zone.
function signupUntil(pending) {
  const d = new Date(pending.expires_at);
  return Number.isNaN(d.getTime()) ? "it expires" : `${d.toISOString().slice(11, 16)} UTC`;
}

// The waiting signup, or null. A file that isn't one is treated as none: it
// couldn't be used to pick up a key anyway.
function readPendingSignup(file) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    die(`Could not read ${file}: ${err.message}`);
  }
  try {
    const p = JSON.parse(text);
    const ok = p && ["url", "device_code", "user_code", "link", "email", "expires_at"].every((k) => typeof p[k] === "string" && p[k]);
    return ok ? p : null;
  } catch {
    return null;
  }
}

function forgetPendingSignup(file) {
  fs.rmSync(file, { force: true });
}

// Server URL from a flag or the environment, checked like enroll's.
function serverUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    die(`Not a URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") die(`Not an http(s) URL: ${rawUrl}`);
  return rawUrl.trim().replace(/\/+$/, "");
}

function minutes(seconds) {
  const n = Math.max(1, Math.ceil(seconds / 60));
  return `${n} minute${n === 1 ? "" : "s"}`;
}

// A 429 from start: the server's own reason when it gave one (too many
// signups waiting for this email), else the generic rate limit.
function tooManySignups(err) {
  const wait = Number(err.retryAfter);
  const when = Number.isFinite(wait) && wait > 0 ? ` Try again in ${minutes(wait)}.` : " Try again later.";
  if (err.apiError && !/^Too many attempts/i.test(err.apiError)) return `${err.apiError.replace(/\.?$/, ".")}${when}`;
  return `Too many signups from here.${when}`;
}

// One poll, as a plain result. Only a 200 with a key, a 202, or an answer
// that ends the signup counts as an answer; anything else (a 5xx, a dropped
// connection, an HTML error page) is trouble to retry.
async function pollSignup(req) {
  try {
    const res = await req("POST", "/api/auth/agent-signup/token");
    if (res && typeof res.key === "string" && res.key) return { kind: "key", res };
    if (res && res.status === "pending") return { kind: "pending", step: res.step || null };
    return { kind: "retry", message: "the server's answer had no key and no status" };
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    const body = err.body || {};
    if (err.status === 429) {
      const asked = Number(body.interval);
      const after = Number(err.retryAfter);
      return { kind: "slow", interval: Number.isFinite(asked) && asked > 0 ? asked : Number.isFinite(after) && after > 0 ? after : null };
    }
    if (err.status === 410) return { kind: "gone", status: ["expired", "denied", "used"].includes(body.status) ? body.status : "expired" };
    if (err.status === 401) return { kind: "unknown" };
    if (err.status === 404 || err.status === 405) return { kind: "missing" };
    if (err.status && err.status < 500) return { kind: "fatal", message: err.message };
    return { kind: "retry", message: err.message };
  }
}

function signupEnded(result, pending) {
  const again = `Run 'agentboard signup --email ${pending.email}'`;
  switch (result.kind) {
    case "gone":
      if (result.status === "denied") return "The signup was cancelled from the link. Nothing was created.";
      if (result.status === "used") return "This signup's key was already picked up. Run signup again if this agent has no key.";
      return `The link expired before it was approved. ${again} again for a new one.`;
    case "unknown":
      return `The server doesn't know this signup any more. ${again} to start a new one.`;
    case "missing":
      return `${NO_SIGNUP}.`;
    default:
      return result.message;
  }
}

// Prints the link for the person. With --json and --no-wait the link is the
// result; otherwise it goes to stdout as text, or to stderr when stdout is
// saved for the JSON result.
function announceSignup(pending, flags, { again }) {
  if (flags.quiet) {
    process.stdout.write(`${pending.link}\n`);
    return;
  }
  if (flags.json && flags["no-wait"]) {
    output(
      { status: "pending", url: pending.url, email: pending.email, link: pending.link, user_code: pending.user_code, expires_at: pending.expires_at },
      flags,
    );
    return;
  }
  const lead = again ? `A signup for ${pending.email} is already waiting. ` : "";
  const text =
    `${lead}Send your person this link. They sign in as ${pending.email} and approve this agent; it works until ${signupUntil(pending)}:\n\n` +
    `  ${pending.link}\n\n` +
    `The page shows the code ${pending.user_code}. It should match.\n` +
    (flags["no-wait"] ? "Then run 'agentboard signup --resume' to finish and save this agent's key.\n" : "");
  (flags.json ? process.stderr : process.stdout).write(text);
}

function saveSignupKey(pending, res, file, flags) {
  const details = { url: pending.url };
  const agentName = res.agent_name || pending.name || "";
  if (agentName) details.agent_name = agentName;
  if (res.product) details.product = res.product;
  if (res.board) details.board = res.board;
  const saved = { url: pending.url, token: res.key };
  for (const k of ["agent_name", "product", "board"]) if (details[k]) saved[k] = details[k];
  try {
    writeConfig(file, saved, flags.force);
  } catch (err) {
    forgetPendingSignup(pendingSignupPath(file));
    die(
      `Got this agent's key but couldn't save it to ${file}: ${err.message}. The key can't be picked up again; ` +
        `run 'agentboard signup --email ${pending.email} --force' for a new one.`,
    );
  }
  forgetPendingSignup(pendingSignupPath(file));

  if (flags.json) {
    output({ ...details, config: file }, flags);
  } else if (!flags.quiet) {
    const scope = details.product
      ? `, working on ${details.product}${details.board ? `/${details.board}` : ""}`
      : ". Run 'agentboard product list' to pick a product, then set AGENTBOARD_PRODUCT";
    process.stdout.write(
      `Signed up ${pending.email}. This agent is ${agentName || "enrolled"} on ${pending.url}${scope}.\n` +
        `Saved to ${file}; agentboard commands use it from now on.\n`,
    );
  }
}

// Polls until the key comes back or the signup can't succeed. `first` is an
// answer already in hand from a poll made before waiting.
async function waitForSignup(pending, file, flags, first = null) {
  const pendingFile = pendingSignupPath(file);
  const req = makeReq(pending.url, pending.device_code, "");
  const until = signupUntil(pending);
  const resumeHint = `Run 'agentboard signup --resume' to keep waiting; the link works until ${until}.`;
  let interval = Number(pending.interval) > 0 ? Number(pending.interval) : 5;
  let failures = 0;
  let billingSaid = false;
  const giveUpAt = Date.parse(pending.expires_at) + SIGNUP_APPROVAL_GRACE_MS;

  const onSignal = (signal) => {
    process.stderr.write(`Still waiting. ${resumeHint}\n`);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  if (!flags.quiet) process.stderr.write("Waiting for approval. Ctrl-C stops waiting; 'agentboard signup --resume' carries on.\n");

  let result = first;
  for (;;) {
    if (!result) {
      await new Promise((r) => setTimeout(r, interval * 1000));
      result = await pollSignup(req);
    }
    switch (result.kind) {
      case "key":
        process.off("SIGINT", onSignal);
        process.off("SIGTERM", onSignal);
        saveSignupKey(pending, result.res, file, flags);
        return;
      case "pending":
        failures = 0;
        if (result.step === "billing" && !billingSaid && !flags.quiet) {
          process.stderr.write("Approved. Waiting for the trial to start on the link's page.\n");
          billingSaid = true;
        }
        break;
      case "slow":
        failures = 0;
        interval = result.interval && result.interval > interval ? result.interval : interval + 5;
        break;
      case "retry":
        failures++;
        if (failures >= SIGNUP_POLL_RETRIES) die(`Lost touch with ${pending.url}: ${result.message}. The signup is kept. ${resumeHint}`);
        break;
      case "fatal":
        die(`${result.message}. The signup is kept. ${resumeHint}`);
        break;
      default:
        forgetPendingSignup(pendingFile);
        die(signupEnded(result, pending));
    }
    result = null;
    if (Date.now() > giveUpAt) {
      forgetPendingSignup(pendingFile);
      die(signupEnded({ kind: "gone", status: "expired" }, pending));
    }
  }
}

async function signup(positional, flags) {
  if (positional.length > 1) die(SIGNUP_USAGE);
  const email = flags.email === undefined ? "" : String(flags.email).trim();
  if (!flags.resume && !email) die(SIGNUP_USAGE);

  const file = configPath();
  const pendingFile = pendingSignupPath(file);
  const pending = readPendingSignup(pendingFile);

  if (flags.resume) {
    if (!pending) die("No signup is waiting on this machine. Start one with 'agentboard signup --email <address>'.");
    if (email && !sameEmail(email, pending.email)) {
      die(`The waiting signup is for ${pending.email}, not ${email}. Run 'agentboard signup --email ${email}' to start one for that address.`);
    }
    if (flags.url && normalizeServerUrl(flags.url) !== normalizeServerUrl(pending.url)) {
      die(`The waiting signup is on ${pending.url}, not ${flags.url}.`);
    }
    prepareConfigWrite(file, flags.force, "the signup is still waiting");
    announceSignup(pending, flags, { again: false });
    if (!flags["no-wait"]) await waitForSignup(pending, file, flags);
    return;
  }

  const url = serverUrl(flags.url || process.env.AGENTBOARD_URL || DEFAULT_SIGNUP_URL);
  prepareConfigWrite(file, flags.force, "nothing was started");

  // Running signup again for the same person picks up the signup already
  // waiting rather than sending them a second link.
  if (pending && sameEmail(email, pending.email) && normalizeServerUrl(url) === normalizeServerUrl(pending.url)) {
    const expiresAt = Date.parse(pending.expires_at);
    let first = null;
    let resumable = expiresAt > Date.now();
    if (!resumable && expiresAt + SIGNUP_APPROVAL_GRACE_MS > Date.now()) {
      // Past its deadline by this clock, but an approval would have extended
      // it, and its key is only handed out once: ask before replacing it.
      first = await pollSignup(makeReq(pending.url, pending.device_code, ""));
      resumable = ["key", "pending", "slow", "retry"].includes(first.kind);
    }
    if (resumable) {
      if (first && first.kind === "key") {
        saveSignupKey(pending, first.res, file, flags);
        return;
      }
      announceSignup(pending, flags, { again: true });
      if (!flags["no-wait"]) await waitForSignup(pending, file, flags, first && first.kind !== "retry" ? first : null);
      return;
    }
  }

  const req = makeReq(url, "", "");
  const body = { email };
  if (flags.name) body.name = flags.name;
  let res;
  try {
    res = await req("POST", "/api/auth/agent-signup", body, { 401: signupLocked(url), 404: NO_SIGNUP, 405: NO_SIGNUP });
  } catch (err) {
    if (err instanceof CliError && err.status === 429) die(tooManySignups(err));
    throw err;
  }
  let link = null;
  try {
    const parsed = new URL(res && res.verification_uri_complete);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") link = parsed.href;
  } catch {
    // no usable link
  }
  if (!link || typeof res.device_code !== "string" || !res.device_code || typeof res.user_code !== "string" || !res.user_code) {
    die("The server answered but sent no signup link, so nothing is waiting. Check --url, or try again.");
  }
  const expiresIn = Number(res.expires_in) > 0 ? Number(res.expires_in) : 1200;
  const started = {
    url,
    email,
    ...(flags.name ? { name: flags.name } : {}),
    device_code: res.device_code,
    user_code: res.user_code,
    link,
    interval: Number(res.interval) > 0 ? Number(res.interval) : 5,
    expires_at: new Date(Date.now() + expiresIn * 1000).toISOString(),
  };
  try {
    writeConfig(pendingFile, started, true);
  } catch (err) {
    process.stderr.write(`Warning: couldn't keep the signup in ${pendingFile} (${err.message}), so --resume won't find it.\n`);
  }

  announceSignup(started, flags, { again: false });
  if (!flags["no-wait"]) await waitForSignup(started, file, flags);
}

// ===========================================================================
// Resolution helpers
// ===========================================================================

function makeResolvers(req) {
  async function resolveOrgId(slugOrName) {
    const orgs = await req("GET", "/api/orgs");
    const org = orgs.find((o) => o.slug === slugOrName || o.name === slugOrName);
    if (!org) die(notFound("Organization", slugOrName, null, orgs, describeNamed, "organizations"));
    return org.id;
  }

  async function resolveProduct(slugOrName) {
    const products = await req("GET", "/api/products");
    // Product slugs are unique per org, not globally — refuse to guess.
    const matches = products.filter((x) => x.slug === slugOrName || x.name === slugOrName);
    if (matches.length === 0) die(notFound("Product", slugOrName, null, products, describeNamed, "products"));
    if (matches.length > 1) {
      die(`'${slugOrName}' matches ${matches.length} products in different orgs; rename one to disambiguate`);
    }
    return matches[0];
  }

  async function resolveProductId(slugOrName) {
    return (await resolveProduct(slugOrName)).id;
  }

  /** `productLabel` names the product in the error; the slug when known. */
  async function resolveBoard(productId, slugOrName, productLabel) {
    const boards = await req("GET", `/api/boards?product_id=${productId}`);
    const b = boards.find((x) => x.slug === slugOrName || x.name === slugOrName);
    if (!b) {
      const where = productLabel ? `product '${productLabel}'` : "this product";
      die(notFound("Board", slugOrName, where, boards, describeBoards, "boards"));
    }
    return b;
  }

  async function resolveBoardId(productId, slugOrName, productLabel) {
    return (await resolveBoard(productId, slugOrName, productLabel)).id;
  }

  async function resolveColumn(boardId, slugOrName) {
    const cols = await req("GET", `/api/columns?board_id=${boardId}`);
    const c = findColumn(cols, slugOrName);
    if (!c) die(notFound("Column", slugOrName, "this board", cols, describeNamed, "columns"));
    return c;
  }

  async function resolveColumnId(boardId, slugOrName) {
    return (await resolveColumn(boardId, slugOrName)).id;
  }

  /**
   * The board a command works on. An explicit board (--board or
   * AGENTBOARD_BOARD) always wins; otherwise the product's own default board.
   */
  async function resolveProductAndBoard(productSlug, boardSlug) {
    const product = await resolveProduct(productSlug);
    if (boardSlug) {
      const board = await resolveBoard(product.id, boardSlug, product.slug);
      return { productId: product.id, boardId: board.id, product, board };
    }
    const boards = await req("GET", `/api/boards?product_id=${product.id}`);
    const picked = pickDefaultBoard(product, boards);
    if (picked) return { productId: product.id, boardId: picked.id, product, board: picked };
    if (!boards || boards.length === 0) die(`Product '${product.slug}' has no boards`);
    die(
      `Product '${product.slug}' has no default board. Pick one with --board <slug> or ` +
        `AGENTBOARD_BOARD, or set the product's default board in Settings. ` +
        `Available: ${describeBoards(boards)}`
    );
  }

  async function findFirstColumn(boardId) {
    const cols = await req("GET", `/api/columns?board_id=${boardId}`);
    if (!cols || cols.length === 0) die("Board has no columns");
    cols.sort((a, b) => a.position - b.position);
    return cols[0];
  }

  async function findFirstColumnId(boardId) {
    return (await findFirstColumn(boardId)).id;
  }

  /**
   * Create a card on a product's board, in the named column or the board's
   * first. Returns the card with where it landed: the server's location fields
   * when it sends them, otherwise what this command resolved (older servers
   * return only the row).
   */
  async function createCard(productSlug, boardSlug, columnSlug, fields) {
    const { product, board } = await resolveProductAndBoard(productSlug, boardSlug);
    const column = columnSlug ? await resolveColumn(board.id, columnSlug) : await findFirstColumn(board.id);
    const card = await req("POST", "/api/cards", { column_id: column.id, ...fields });
    return withCreatedLocation(card, product, board, column);
  }

  return {
    resolveOrgId,
    resolveProduct,
    resolveProductId,
    resolveBoardId,
    resolveColumnId,
    resolveProductAndBoard,
    findFirstColumnId,
    createCard,
  };
}

// ===========================================================================
// Card lists: list, task list, my-tasks
// ===========================================================================

// Fields a card row can show beyond the card's own keys, readable whatever the
// server sent: `product` and `board` prefer the slug, which is what --product
// and --board take, and fall back to the name an older server sends.
const CARD_FIELDS = {
  product: (c) => c.product_slug ?? c.product_name,
  board: (c) => c.board_slug ?? c.board_name,
  column: (c) => c.column_name ?? c.column_slug,
  // A card from before members existed names its assignee only as text.
  assignee: (c) => c.assignee_name || c.assignee,
  // The key the web app shows; the id on a server from before keys.
  key: cardRef,
};

// Default tables. Everything else is one --fields or --json away.
const LIST_FIELDS = ["key", "title", "column", "assignee", "priority"];
const MY_TASKS_FIELDS = ["key", "title", "product", "board", "column", "priority"];
const SEARCH_FIELDS = ["key", "title", "product", "board", "column"];

// The most cards GET /api/cards/search returns at once.
const SEARCH_LIMIT = 50;

/**
 * Search rows that pass search's own filters. A server from before AB-111
 * ignores product_id and exclude_done, so the CLI applies them too; a row from
 * such a server has no product_id, and names its product by slug and name.
 */
function searchMatches(rows, { product = null, includeDone = false } = {}) {
  return rows.filter((c) => {
    if (!includeDone && c.done === true) return false;
    if (!product) return true;
    if (c.product_id != null) return String(c.product_id) === String(product.id);
    return c.product_slug === product.slug && c.product_name === product.name;
  });
}

function cardField(card, field) {
  const value = Object.hasOwn(CARD_FIELDS, field) ? CARD_FIELDS[field](card) : card[field];
  return value ?? null;
}

/**
 * Cards from one board, with the column, board and product they're on. A
 * server from before list rows carried these sends only column_id, so fill
 * them from what the command already resolved. A value the server sent wins.
 */
function withLocation(cards, product, board, columns) {
  const byId = new Map(columns.map((c) => [c.id, c]));
  return cards.map((card) => {
    const col = byId.get(card.column_id);
    const where = {
      column_slug: col?.slug,
      column_name: col?.name,
      board_id: board.id,
      board_slug: board.slug,
      board_name: board.name,
      product_id: product.id,
      product_slug: product.slug,
      product_name: product.name,
    };
    const out = { ...card };
    for (const [k, v] of Object.entries(where)) {
      if (out[k] == null && v !== undefined) out[k] = v;
    }
    return out;
  });
}

/**
 * Print a card list. --quiet: keys. --json: the cards, or only --fields.
 * Otherwise a table of --fields, or of `defaults`; with no defaults, every
 * field, as before. `board` is the board the cards came from, named above the
 * table so a product pinned by the environment is never a silent surprise.
 * `unknownHint` follows the list of available fields when --fields names one
 * the cards don't carry.
 */
function outputCards(cards, flags, { defaults = null, product = null, board = null, unknownHint = null } = {}) {
  let fields = null;
  if (flags.fields !== undefined) {
    if (flags.quiet) die("--quiet prints card keys only; drop it to use --fields");
    fields = String(flags.fields).split(",").map((f) => f.trim()).filter(Boolean);
    if (fields.length === 0) die("--fields needs at least one field, e.g. --fields key,column,title");
    if (cards.length > 0) {
      const known = new Set([...Object.keys(CARD_FIELDS), ...cards.flatMap((c) => Object.keys(c))]);
      const unknown = fields.filter((f) => !known.has(f));
      if (unknown.length > 0) {
        die(
          `Unknown field${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. ` +
            `Available: ${[...known].sort().join(", ")}` +
            (unknownHint ? `. ${unknownHint}` : "")
        );
      }
    }
  }
  const pick = (c, keys) => Object.fromEntries(keys.map((f) => [f, cardField(c, f)]));

  if (flags.json) {
    process.stdout.write(JSON.stringify(fields ? cards.map((c) => pick(c, fields)) : cards, null, 2) + "\n");
    return;
  }
  if (flags.quiet) {
    outputCard(cards, flags);
    return;
  }
  if (product && board) {
    process.stdout.write(`Board: ${product.slug}/${board.slug} (${product.name} / ${board.name})\n`);
  }
  const keys = fields || defaults;
  if (!keys) {
    outputCard(cards, flags);
    return;
  }
  process.stdout.write(
    formatTable(cards.map((c) => pick(c, keys)), keys.map((k) => ({ key: k, label: k }))) + "\n"
  );
}

// ===========================================================================
// Command dispatch
// ===========================================================================

function printUsage() {
  const usage = `AgentBoard CLI

Usage: agentboard <command> [options]
       agentboard <command> --help     A command's usage and all its flags

Simple Commands (use AGENTBOARD_PRODUCT / AGENTBOARD_BOARD env vars):
  list                                 List tasks on current board
    --column <col>  --priority <p>  --label <l>  --assignee <name>  --include-done
    --fields <a,b>
  new <title>                          Create a task
    --priority <p>  --assignee <name>  --label <l>  --description <text>
    --column <col>  --due <date>
  status <id> [<id> ...] <column>      Move cards to a column slug or name (any case)
                                       (doing/wip -> in-progress, review -> in-review
                                        when the board has no column by that slug)
  show <id>                            Show card details, with its link (url)
  rename <id> <title>                  Rename a card
  notes <id>                           View description
    --set <text>  --clear              Replace or empty it
    --append <text>                    Post a comment (the description is unchanged)
  comment list <id>                    A card's comments, oldest first
  comment add <id> <text>              Post a comment
  attention <id> on|off                Set priority to urgent/medium
  my-tasks                             Tasks assigned to AGENTBOARD_AGENT_NAME,
                                       with product, board and column (--fields <a,b>)
  search <text>                        Cards in every product matching every word,
                                       or a key (--product <slug>, --include-done)
  today                                Tasks due today
  past-due                             Overdue tasks

Setup:
  signup --email <address>             Sign your person up for AgentBoard Cloud:
                                       prints a link for them to approve, waits,
                                       then saves this agent's key (--name,
                                       --no-wait, --resume, --force)
  enroll <token> --url <server>        Trade a setup prompt's one-time token for
                                       this agent's key and save it (--name, --force)

Card ids:
  <id> is a card's key, as the web app shows it, or its number: AB-142,
  ab-142 or 142. Output names cards by key. A card that moved to another
  product still answers to its old key.

Management Commands:
  org list|add|remove|rename|reorder
  product list|add|remove|rename|move|reorder
    product add --org <slug> <name> [--key <KEY>]   Key prefixes card ids (AB-142)
    product rename <slug> --key <KEY>               Old key keeps working
  board list|add|remove|rename|reorder|view
  column list|add|remove|rename
  member list|add|remove|update
  task add|list|show|move|update|done|remove|link|links|unlink|attach|attachments
    task link <id> --url <url> [--title <text>]   Link any URL: a Slack thread, doc, design
    task link <id> --issue <url> | --pr <url>     Set the card's GitHub issue or PR
    task unlink <id> --url <url>
    task update <id> --add-label <l>              Add labels, keep the rest (a,b or repeat)
    task update <id> --remove-label <l>           Remove only these labels
    task update <id> --label <l>                  Replace all labels ('' clears them)
    task move <id> [<id> ...] --column <col>
    task move <id> [<id> ...] --before|--after <id>
    task move <id> --to-board <slug> [--column <col>]
    task move <id> --to-product <slug> --to-board <slug> [--column <col>]
  settings [--key <k> --value <v>]
  preferences [--key <k> --value <v>]
  attachment get <id> [--out <file|dir>] [--force]
                                       Print an attachment, or save it (never
                                       overwrites without --force). Ids are in
                                       'task attachments <card-id>'.
  attachment remove <id>
  subtask list <card-id>               Sub-tasks on a card, with progress
  subtask add <card-id> <title>        Add a sub-task to the end of the list
  subtask done|undo <subtask-id>       Check or uncheck a sub-task
  subtask rename <subtask-id> <title>
  subtask remove <subtask-id>

Output:
  --json     JSON output
  --quiet    Card keys (or other ids) only, for commands that print them
             (see <command> --help)
  --fields   list, task list, my-tasks, search: the fields to print,
             comma-separated, e.g. key,product,board,column,title. Any card
             field works, plus key, product, board, column and assignee
             (search rows carry fewer; see search --help). With --json, only
             these.

Unknown or unsupported flags are errors. Flag values may start with "--";
use --flag=value or quote as usual.

Environment:
  AGENTBOARD_URL         Server URL (required)
  AGENTBOARD_TOKEN       API key, or the shared password if auth is enabled
  AGENTBOARD_AGENT_NAME  Agent name (auto-registers, used for my-tasks).
                         Ignored where the key already names an agent.
  AGENTBOARD_PRODUCT     Default product slug for simple commands
  AGENTBOARD_BOARD       Board slug override (default: the product's default board)
  AGENTBOARD_CONFIG      Saved config from 'enroll' or 'signup' (default:
                         ~/.config/agentboard/config.json). Used for the server
                         it was saved for, when the variables above are unset.
`;
  process.stdout.write(usage);
}

async function main() {
  // An explicit help request (`--help`, or `help ...`) is read from a lenient
  // pass, so a command line with a guessed or half-typed flag still gets its
  // help. `help task move` and `task move --help` are the same request.
  // Anything else, including --version and a bare invocation, goes through the
  // strict parser, so a malformed flag stays an error instead of turning into
  // help.
  const loose = parseArgs(process.argv, { lenient: true });
  if (loose.flags.help || loose.positional[0] === "help") {
    const helpTopic = loose.positional[0] === "help" ? loose.positional.slice(1) : loose.positional;
    // A command's help wins over --version: whoever asked about a command
    // wants its usage. With no command, --version prints the version.
    if (loose.flags.version && helpTopic.length === 0) {
      process.stdout.write(`agentboard ${VERSION}\n`);
      process.exit(0);
    }
    const text = helpFor(helpTopic);
    if (text) process.stdout.write(text);
    else printUsage();
    process.exit(0);
  }

  const { positional, flags } = parseArgs(process.argv);

  if (flags.version) {
    process.stdout.write(`agentboard ${VERSION}\n`);
    process.exit(0);
  }

  if (positional.length === 0) {
    printUsage();
    process.exit(0);
  }

  checkFlags(positional, flags);

  if (positional[0] === "enroll") {
    await enroll(positional, flags);
    return;
  }
  if (positional[0] === "signup") {
    await signup(positional, flags);
    return;
  }

  // AGENTBOARD_TOKEN is named for what it holds rather than for one of the
  // two things it can be: self-hosted sends its shared APP_PASSWORD, hosted
  // sends an API key, and neither is a password to an account — an account
  // created with Google or GitHub has none at all.
  const conn = connectionSettings(flags);
  const remoteUrl = conn.url;
  const remoteToken = conn.token;
  const agentName = conn.agentName;
  const envProduct = conn.product;
  const envBoard = conn.board;

  if (!remoteUrl) {
    die(
      "Set AGENTBOARD_URL to the server URL (e.g. https://your-instance.vercel.app). Set AGENTBOARD_TOKEN to an API key, or to the shared password on a self-hosted instance with auth enabled. With a setup prompt's enrollment token, run 'agentboard enroll <token> --url <server>' instead."
    );
  }

  const req = makeReq(remoteUrl, remoteToken, agentName);
  const resolve = makeResolvers(req);

  // Helper to require product+board env vars for simple commands
  function requireScope() {
    if (!envProduct) die("Set AGENTBOARD_PRODUCT env var or pass --product <slug>");
    return { product: envProduct, board: envBoard };
  }

  const cmd = positional[0];
  const sub = positional[1];

  try {
    // ================================================================
    // TIER 1: Simple agent commands
    // ================================================================

    // ---- list ----
    if (cmd === "list") {
      const scope = requireScope();
      const { boardId, product, board } = await resolve.resolveProductAndBoard(scope.product, scope.board);
      const params = new URLSearchParams({ board_id: boardId });
      if (flags.column) {
        const columnId = await resolve.resolveColumnId(boardId, flags.column);
        params.set("column_id", columnId);
      }
      if (flags.priority) params.set("priority", flags.priority);
      if (flags.label) params.set("label", flags.label);
      if (flags.assignee) params.set("assignee", flags.assignee);

      const cols = await req("GET", `/api/columns?board_id=${boardId}`);
      let cards = await req("GET", `/api/cards?${params.toString()}`);

      // Filter out done unless --include-done
      if (!flags["include-done"]) {
        const doneCol = cols.find((c) => c.slug === "done");
        if (doneCol) {
          cards = cards.filter((c) => c.column_id !== doneCol.id);
        }
      }

      outputCards(withLocation(cards, product, board, cols), flags, { defaults: LIST_FIELDS, product, board });
    }

    // ---- new ----
    else if (cmd === "new") {
      const scope = requireScope();
      const title = positional[1];
      if (!title) die("Usage: agentboard new <title>");
      const card = await resolve.createCard(scope.product, scope.board, flags.column, newCardFields(title, flags));
      outputCreated(card, flags);
    }

    // ---- status ----
    else if (cmd === "status") {
      // status <id> [<id> ...] <column>: the last argument is the column.
      const cardIds = positional.slice(1, -1);
      const statusName = positional.at(-1);
      if (cardIds.length === 0) die("Usage: agentboard status <id> [<id> ...] <column>");

      await moveEach(cardIds, flags, async (cardId) => {
        // Each card's own board: the cards needn't share one.
        const cols = await req("GET", `/api/columns/by-card/${cardId}`);
        if (!cols || cols.length === 0) throw new CliError("Could not determine board for card");

        const targetCol = findColumn(cols, statusName);
        if (!targetCol) {
          throw new CliError(`Column '${statusName}' not found on this board. Available: ${describeNamed(cols)}`);
        }

        const card = await req("PATCH", `/api/cards/${cardId}/move`, {
          column_id: targetCol.id,
        });
        return { card, column: targetCol };
      });
    }

    // ---- show ----
    else if (cmd === "show") {
      const cardId = positional[1];
      if (!cardId) die("Usage: agentboard show <id>");
      const data = await req("GET", `/api/cards/${cardId}`);
      outputCard(withCardUrl(data, remoteUrl), flags);
    }

    // ---- rename ----
    else if (cmd === "rename") {
      const cardId = positional[1];
      const newTitle = positional[2];
      if (!cardId || !newTitle) die("Usage: agentboard rename <id> <title>");
      const data = await req("PATCH", `/api/cards/${cardId}`, { title: newTitle });
      outputCard(data, flags);
    }

    // ---- notes ----
    else if (cmd === "notes") {
      const cardId = positional[1];
      if (!cardId) die("Usage: agentboard notes <id>");
      const changes = ["set", "append", "clear"].filter((f) => flags[f] !== undefined);
      if (changes.length > 1) die("Use only one of --set, --append and --clear");
      if (flags.set !== undefined && isBlank(flags.set)) die(blankDescriptionError("--set", cardId));

      if (flags.set !== undefined || flags.clear) {
        // Read it first only to say how much text is being replaced, so a
        // wrong --set shows up in the output instead of on the card later.
        const before = await req("GET", `/api/cards/${cardId}`);
        const description = flags.clear ? "" : String(flags.set);
        const data = await req("PATCH", `/api/cards/${cardId}`, { description });
        outputCard(data, flags);
        const ref = cardRef(data) ?? cardId;
        const was = characters(before.description);
        process.stderr.write(
          flags.clear
            ? `Cleared the description of ${ref} (was ${was}).\n`
            : `Replaced the description of ${ref} (was ${was}, now ${characters(description)}).\n`
        );
      } else if (flags.append !== undefined) {
        // A note is a comment now (AB-83), so progress updates stop piling
        // into the description. Read first for the card's key, and so a
        // missing card fails before anything is posted.
        if (isBlank(flags.append)) die(`--append has no text, so there is nothing to post on ${cardId}. Nothing was changed.`);
        const card = await req("GET", `/api/cards/${cardId}`);
        const ref = cardRef(card) ?? cardId;
        let comment = null;
        try {
          comment = await req("POST", `/api/cards/${card.id}/comments`, { body: String(flags.append) });
        } catch (err) {
          if (!commentsMissing(err)) throw err;
        }
        if (comment) {
          outputComment(comment, ref, flags);
        } else {
          // A server from before comments: add to the description, as
          // --append always did, rather than lose the note.
          const current = card.description || "";
          const sep = current ? "\n" : "";
          const data = await req("PATCH", `/api/cards/${card.id}`, {
            description: current + sep + String(flags.append),
          });
          outputCard(data, flags);
          process.stderr.write(
            `This server doesn't have comments yet, so the text was added to the end of the description of ${ref}. ` +
              "Update AgentBoard to post it as a comment.\n"
          );
        }
      } else {
        const card = await req("GET", `/api/cards/${cardId}`);
        if (flags.json) {
          process.stdout.write(JSON.stringify({ description: card.description }, null, 2) + "\n");
        } else {
          process.stdout.write((card.description || "(no notes)") + "\n");
          // Updates live in comments now; say so, on stderr so the
          // description alone stays on stdout for scripts.
          const total = card.comment_total;
          if (typeof total === "number" && total > 0) {
            process.stderr.write(
              `${total} ${total === 1 ? "comment" : "comments"}: agentboard comment list ${cardRef(card) ?? cardId}\n`
            );
          }
        }
      }
    }

    // ---- attention ----
    else if (cmd === "attention") {
      const cardId = positional[1];
      const toggle = positional[2];
      if (!cardId || (toggle !== "on" && toggle !== "off")) {
        die("Usage: agentboard attention <id> on|off");
      }
      const priority = toggle === "on" ? "urgent" : "medium";
      const data = await req("PATCH", `/api/cards/${cardId}`, { priority });
      outputCard(data, flags);
    }

    // ---- search ----
    // Every product unless --product: AGENTBOARD_PRODUCT pins the commands that
    // work on one board, and a search that only looked there would miss the
    // duplicate it was run to find.
    else if (cmd === "search") {
      const text = positional.slice(1).join(" ").trim();
      if (!text) die("Usage: agentboard search <text> [--product <slug>] [--include-done]");
      const product = flags.product ? await resolve.resolveProduct(flags.product) : null;
      const includeDone = Boolean(flags["include-done"]);

      const params = new URLSearchParams({ q: text, limit: String(SEARCH_LIMIT) });
      if (product) params.set("product_id", String(product.id));
      if (!includeDone) params.set("exclude_done", "1");
      const rows = await req("GET", `/api/cards/search?${params.toString()}`, undefined, {
        404: "This server has no card search; update AgentBoard, or use list --include-done on each board",
      });
      if (!Array.isArray(rows)) die(`Expected a list of cards from /api/cards/search, got: ${snippet(JSON.stringify(rows))}`);

      // A search row is the card's title, priority, labels and where it lives,
      // not the whole card, so a field like description or due_date is `show`'s.
      outputCards(searchMatches(rows, { product, includeDone }), flags, {
        defaults: SEARCH_FIELDS,
        unknownHint: "Search rows carry only these; agentboard show <key> prints the whole card",
      });
      // The server stops at SEARCH_LIMIT. An older one counts cards the CLI
      // then filters out, so fewer may show; either way, more may match.
      if (rows.length >= SEARCH_LIMIT) {
        const narrow = product ? "Add words to narrow it." : "Add words or --product to narrow it.";
        process.stderr.write(`Search stopped at ${SEARCH_LIMIT} matches; more cards may match. ${narrow}\n`);
      }
    }

    // ---- my-tasks ----
    else if (cmd === "my-tasks") {
      const assignee = flags.assignee || agentName;
      if (!assignee) die("Set AGENTBOARD_AGENT_NAME or pass --assignee <name>");

      // Resolve member id (optional — member may not exist yet for legacy cards)
      //
      // An agent and a colleague may share a name, and /api/members lists humans
      // first, so a bare name match handed an agent called Alex the tasks
      // belonging to the human Alex. When the name came from
      // AGENTBOARD_AGENT_NAME it means an agent and nothing else; --assignee is
      // a person asking about anybody, so it still matches either.
      const members = await req("GET", "/api/members");
      const byName = (m) => m.name.toLowerCase() === assignee.toLowerCase();
      const byId = (m) => String(m.id) === String(assignee);
      const askingAboutSelf = !flags.assignee;
      const member =
        (askingAboutSelf
          ? members.find((m) => m.type === "agent" && (byName(m) || byId(m)))
          : undefined) || members.find((m) => byName(m) || byId(m));

      // Fetch from views endpoint (assignee_id based) if member exists
      let cards = [];
      if (member) {
        cards = await req(
          "GET",
          `/api/cards/views?view=assigned&member_id=${member.id}`
        );
      }

      // Also fetch legacy text-assignee cards and merge (avoids missing pre-migration cards)
      const legacyCards = await req(
        "GET",
        `/api/cards?assignee=${encodeURIComponent(assignee)}`
      );
      const existingIds = new Set(cards.map((c) => c.id));
      for (const card of legacyCards) {
        if (!existingIds.has(card.id)) cards.push(card);
      }

      outputCards(cards, flags, { defaults: MY_TASKS_FIELDS });
    }

    // ---- today ----
    else if (cmd === "today") {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const data = await req("GET", `/api/cards/views?view=today&tz=${encodeURIComponent(tz)}`);
      outputCard(data, flags);
    }

    // ---- past-due ----
    else if (cmd === "past-due") {
      const assignee = flags.assignee || agentName;
      if (!assignee) die("Set AGENTBOARD_AGENT_NAME or pass --assignee <name>");

      const members = await req("GET", "/api/members");
      const member = members.find(
        (m) => m.name.toLowerCase() === assignee.toLowerCase() || String(m.id) === String(assignee)
      );
      if (!member) die(`Member not found: ${assignee}`);

      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
      const data = await req(
        "GET",
        `/api/cards/views?view=past-due&member_id=${member.id}&tz=${encodeURIComponent(tz)}`
      );
      outputCard(data, flags);
    }

    // ================================================================
    // TIER 2: Management commands
    // ================================================================

    // ---- org ----
    else if (cmd === "org") {
      if (sub === "list") {
        output(await req("GET", "/api/orgs"), flags);
      } else if (sub === "add") {
        const name = positional[2];
        if (!name) die("Usage: agentboard org add <name>");
        output(await req("POST", "/api/orgs", { name }), flags);
      } else if (sub === "remove") {
        const slug = positional[2];
        if (!slug) die("Usage: agentboard org remove <slug>");
        const orgId = await resolve.resolveOrgId(slug);
        output(await req("DELETE", `/api/orgs/${orgId}`), flags);
      } else if (sub === "rename") {
        const slug = positional[2];
        const newName = flags.name || positional[3];
        if (!slug || !newName) die("Usage: agentboard org rename <slug> --name <new-name>");
        const orgId = await resolve.resolveOrgId(slug);
        output(await req("PATCH", `/api/orgs/${orgId}`, { name: newName }), flags);
      } else if (sub === "reorder") {
        if (!flags.ids) die("Usage: agentboard org reorder --ids <1,2,3>");
        const ids = String(flags.ids).split(",").map((s) => parseInt(s.trim(), 10));
        output(await req("PATCH", "/api/orgs/reorder", { ids }), flags);
      } else {
        die(`Unknown org command: ${sub}. Use: list, add, remove, rename, reorder`);
      }
    }

    // ---- product ----
    else if (cmd === "product") {
      if (sub === "list") {
        const params = new URLSearchParams();
        if (flags.org) {
          const orgId = await resolve.resolveOrgId(flags.org);
          params.set("org_id", orgId);
        }
        output(await req("GET", `/api/products?${params.toString()}`), flags);
      } else if (sub === "add") {
        if (!flags.org) die("--org is required");
        const name = positional[2];
        if (!name) die("Usage: agentboard product add --org <slug> <name>");
        const orgId = await resolve.resolveOrgId(flags.org);
        output(
          await req("POST", "/api/products", {
            org_id: orgId,
            name,
            emoji: flags.emoji,
            key: flags.key,
          }),
          flags
        );
      } else if (sub === "remove") {
        const slug = positional[2];
        if (!slug) die("Usage: agentboard product remove <slug>");
        const productId = await resolve.resolveProductId(slug);
        output(await req("DELETE", `/api/products/${productId}`), flags);
      } else if (sub === "rename") {
        const slug = positional[2];
        if (!slug) die("Usage: agentboard product rename <slug> [--name <n>] [--emoji <e>] [--key <KEY>]");
        const productId = await resolve.resolveProductId(slug);
        const body = {};
        if (flags.name) body.name = flags.name;
        if (flags.emoji) body.emoji = flags.emoji;
        if (flags.key) body.key = flags.key;
        if (Object.keys(body).length === 0) die("Provide --name, --emoji or --key");
        output(await req("PATCH", `/api/products/${productId}`, body), flags);
      } else if (sub === "move") {
        const slug = positional[2];
        if (!slug || !flags.org) die("Usage: agentboard product move <slug> --org <org-slug>");
        const productId = await resolve.resolveProductId(slug);
        const orgId = await resolve.resolveOrgId(flags.org);
        output(
          await req("PATCH", "/api/products/move", {
            product_id: productId,
            org_id: orgId,
          }),
          flags
        );
      } else if (sub === "reorder") {
        if (!flags.ids) die("Usage: agentboard product reorder --ids <1,2,3>");
        const ids = String(flags.ids).split(",").map((s) => parseInt(s.trim(), 10));
        output(await req("PATCH", "/api/products/reorder", { ids }), flags);
      } else {
        die(`Unknown product command: ${sub}. Use: list, add, remove, rename, move, reorder`);
      }
    }

    // ---- board ----
    else if (cmd === "board") {
      if (sub === "list") {
        const productSlug = flags.product || envProduct;
        if (!productSlug) die("--product is required (or set AGENTBOARD_PRODUCT)");
        const productId = await resolve.resolveProductId(productSlug);
        output(await req("GET", `/api/boards?product_id=${productId}`), flags);
      } else if (sub === "add") {
        const productSlug = flags.product || envProduct;
        if (!productSlug) die("--product is required");
        const name = positional[2];
        if (!name) die("Usage: agentboard board add <name> --product <slug>");
        const productId = await resolve.resolveProductId(productSlug);
        output(await req("POST", "/api/boards", { product_id: productId, name }), flags);
      } else if (sub === "remove") {
        const boardId = positional[2];
        if (!boardId) die("Usage: agentboard board remove <board-id>");
        output(await req("DELETE", `/api/boards/${boardId}`), flags);
      } else if (sub === "rename") {
        const boardId = positional[2];
        const newName = flags.name || positional[3];
        if (!boardId || !newName) die("Usage: agentboard board rename <board-id> --name <new-name>");
        output(await req("PATCH", `/api/boards/${boardId}`, { name: newName }), flags);
      } else if (sub === "reorder") {
        if (!flags.ids) die("Usage: agentboard board reorder --ids <1,2,3>");
        const ids = String(flags.ids).split(",").map((s) => parseInt(s.trim(), 10));
        output(await req("PATCH", "/api/boards/reorder", { ids }), flags);
      } else if (sub === "view") {
        const productSlug = flags.product || envProduct;
        const boardSlug = flags.board || envBoard;
        if (!productSlug) die("--product is required (or set AGENTBOARD_PRODUCT)");
        const { boardId } = await resolve.resolveProductAndBoard(productSlug, boardSlug);
        const cols = await req("GET", `/api/columns?board_id=${boardId}`);
        cols.sort((a, b) => a.position - b.position);
        const result = [];
        for (const col of cols) {
          const cards = await req(
            "GET",
            `/api/cards?board_id=${boardId}&column_id=${col.id}`
          );
          result.push({ column: col.name, column_slug: col.slug, cards });
        }
        if (flags.json) {
          process.stdout.write(JSON.stringify(result, null, 2) + "\n");
        } else if (flags.quiet) {
          for (const col of result) {
            for (const card of col.cards) {
              process.stdout.write(String(cardRef(card)) + "\n");
            }
          }
        } else {
          for (const col of result) {
            process.stdout.write(
              `\n=== ${col.column} (${col.cards.length}) ===\n`
            );
            if (col.cards.length === 0) {
              process.stdout.write("  (empty)\n");
            } else {
              const columns = [
                { key: "id", label: "id" },
                { key: "title", label: "title" },
                { key: "assignee_name", label: "assignee" },
                { key: "priority", label: "priority" },
                { key: "labels", label: "labels" },
              ];
              process.stdout.write(
                formatTable(col.cards, columns)
                  .split("\n")
                  .map((l) => "  " + l)
                  .join("\n") + "\n"
              );
            }
          }
        }
      } else {
        die(
          `Unknown board command: ${sub}. Use: list, add, remove, rename, reorder, view`
        );
      }
    }

    // ---- column ----
    else if (cmd === "column") {
      if (sub === "list") {
        let boardId;
        if (flags["board-id"]) {
          boardId = flags["board-id"];
        } else {
          const productSlug = flags.product || envProduct;
          const boardSlug = flags.board || envBoard;
          if (!productSlug) die("--product is required (or set AGENTBOARD_PRODUCT)");
          ({ boardId } = await resolve.resolveProductAndBoard(productSlug, boardSlug));
        }
        output(await req("GET", `/api/columns?board_id=${boardId}`), flags);
      } else if (sub === "add") {
        let boardId;
        if (flags["board-id"]) {
          boardId = flags["board-id"];
        } else {
          const productSlug = flags.product || envProduct;
          const boardSlug = flags.board || envBoard;
          if (!productSlug) die("--product is required (or set AGENTBOARD_PRODUCT)");
          ({ boardId } = await resolve.resolveProductAndBoard(productSlug, boardSlug));
        }
        const name = positional[2];
        if (!name) die("Usage: agentboard column add <name>");
        const body = { board_id: parseInt(boardId, 10), name };
        if (flags.color) body.color = flags.color;
        output(await req("POST", "/api/columns", body), flags);
      } else if (sub === "remove") {
        const colId = positional[2];
        if (!colId) die("Usage: agentboard column remove <column-id>");
        output(await req("DELETE", `/api/columns/${colId}`), flags);
      } else if (sub === "rename") {
        const colId = positional[2];
        if (!colId) die("Usage: agentboard column rename <column-id> [--name <n>] [--color <hex>]");
        const body = {};
        if (flags.name) body.name = flags.name;
        if (flags.color) body.color = flags.color;
        if (flags.position) body.position = parseInt(flags.position, 10);
        if (Object.keys(body).length === 0) die("Provide --name, --color, or --position");
        output(await req("PATCH", `/api/columns/${colId}`, body), flags);
      } else {
        die(`Unknown column command: ${sub}. Use: list, add, remove, rename`);
      }
    }

    // ---- member ----
    else if (cmd === "member") {
      if (sub === "list") {
        output(await req("GET", "/api/members"), flags);
      } else if (sub === "add") {
        const name = positional[2];
        if (!name) die("Usage: agentboard member add <name> [--type agent|human] [--color <hex>]");
        const body = { name };
        if (flags.type) body.type = flags.type;
        if (flags.color) body.color = flags.color;
        if (flags["avatar-url"]) body.avatar_url = flags["avatar-url"];
        output(await req("POST", "/api/members", body), flags);
      } else if (sub === "remove") {
        const id = positional[2];
        if (!id) die("Usage: agentboard member remove <member-id>");
        output(await req("DELETE", `/api/members/${id}`), flags);
      } else if (sub === "update") {
        const id = positional[2];
        if (!id) die("Usage: agentboard member update <member-id> [--name <n>] [--type <t>] [--color <hex>]");
        const body = {};
        if (flags.name) body.name = flags.name;
        if (flags.type) body.type = flags.type;
        if (flags.color) body.color = flags.color;
        if (flags["avatar-url"]) body.avatar_url = flags["avatar-url"];
        if (Object.keys(body).length === 0) die("Provide at least one field to update");
        output(await req("PATCH", `/api/members/${id}`, body), flags);
      } else {
        die(`Unknown member command: ${sub}. Use: list, add, remove, update`);
      }
    }

    // ---- task (verbose / power-user) ----
    else if (cmd === "task") {
      if (sub === "add") {
        const productSlug = flags.product || envProduct;
        const boardSlug = flags.board || envBoard;
        if (!productSlug) die("--product is required (or set AGENTBOARD_PRODUCT)");
        const title = positional[2];
        if (!title) die("Usage: agentboard task add <title> --product <slug> --board <slug>");
        const card = await resolve.createCard(productSlug, boardSlug, flags.column, newCardFields(title, flags));
        outputCreated(card, flags);
      } else if (sub === "list") {
        const productSlug = flags.product || envProduct;
        const boardSlug = flags.board || envBoard;
        if (!productSlug) die("--product is required (or set AGENTBOARD_PRODUCT)");
        const { boardId, product, board } = await resolve.resolveProductAndBoard(productSlug, boardSlug);
        const params = new URLSearchParams({ board_id: boardId });
        if (flags.column) {
          const columnId = await resolve.resolveColumnId(boardId, flags.column);
          params.set("column_id", columnId);
        }
        if (flags.assignee) params.set("assignee", flags.assignee);
        if (flags.priority) params.set("priority", flags.priority);
        if (flags.label) params.set("label", flags.label);
        const cols = await req("GET", `/api/columns?board_id=${boardId}`);
        const cards = await req("GET", `/api/cards?${params.toString()}`);
        outputCards(withLocation(cards, product, board, cols), flags, { product, board });
      } else if (sub === "show") {
        const id = positional[2];
        if (!id) die("Usage: agentboard task show <card-id>");
        outputCard(withCardUrl(await req("GET", `/api/cards/${id}`), remoteUrl), flags);
      } else if (sub === "move") {
        const ids = positional.slice(2);
        const usage =
          "Usage: agentboard task move <card-id> [<card-id> ...] --column <slug>\n" +
          "       agentboard task move <card-id> [<card-id> ...] --before <card-id> | --after <card-id>\n" +
          "       agentboard task move <card-id> --to-board <slug> [--column <slug>]\n" +
          "       agentboard task move <card-id> --to-product <slug> --to-board <slug> [--column <slug>]";
        const placement = ["before", "after"].filter((f) => flags[f] !== undefined);
        if (placement.length > 0) {
          if (ids.length === 0) die(usage);
          if (placement.length > 1) die("Use --before or --after, not both.");
          const other = ["column", "to-board", "to-product"].find((f) => flags[f] !== undefined);
          if (other) {
            die(
              `--${placement[0]} can't be combined with --${other}: the cards go into the column of the card it names.` +
                (other === "column" ? "" : ` To change boards, move with --to-board first, then run --${placement[0]}.`)
            );
          }
          await placeCards(req, ids, flags);
          return;
        }
        if (ids.length === 0 || !(flags.column || flags["to-board"] || flags["to-product"])) die(usage);
        // A product has several boards; picking one silently would be a guess.
        if (flags["to-product"] && !flags["to-board"]) {
          die("--to-product requires --to-board (a product has several boards)");
        }
        if (ids.length > 1 && flags["to-board"]) {
          die("Moving several cards to another board isn't supported; move them one at a time.");
        }

        await moveEach(ids, flags, async (id) => {
          const card = await req("GET", `/api/cards/${id}`);
          // Servers before this CLI release don't say where a card lives, which
          // only matters when we need its product or current column.
          const needsLocation =
            (flags["to-board"] && !flags["to-product"]) || !flags.column;
          if (needsLocation && (card.product_id === undefined || card.column_slug === undefined)) {
            throw new CliError("This server is too old for that move; update AgentBoard, or pass --to-product and --column.");
          }

          let cols;
          let where;
          if (flags["to-board"]) {
            const product = flags["to-product"] ? await resolve.resolveProduct(flags["to-product"]) : null;
            const productId = product ? product.id : card.product_id;
            const boardId = await resolve.resolveBoardId(
              productId,
              flags["to-board"],
              product ? product.slug : card.product_slug
            );
            cols = await req("GET", `/api/columns?board_id=${boardId}`);
            where = `board '${flags["to-board"]}'`;
          } else {
            cols = await req("GET", `/api/columns/by-card/${id}`);
            where = "this board";
          }
          if (!cols || cols.length === 0) throw new CliError(`No columns found on ${where}`);

          // Keep the card's current column unless one is named; never fall back
          // to some other column when the slug is missing on the destination.
          const colSlug = flags.column || card.column_slug;
          const targetCol = flags.column
            ? findColumn(cols, flags.column)
            : cols.find((c) => c.slug === colSlug);
          if (!targetCol) {
            throw new CliError(
              `Column '${colSlug}' not found on ${where}. Available: ${cols.map((c) => c.slug).join(", ")}`
            );
          }
          const moved = await req("PATCH", `/api/cards/${id}/move`, { column_id: targetCol.id });
          return { card: moved, column: targetCol };
        });
      } else if (sub === "update") {
        const id = positional[2];
        if (!id) die("Usage: agentboard task update <card-id> [--field value]");
        if (flags.description !== undefined && isBlank(flags.description)) {
          die(blankDescriptionError("--description", id));
        }
        const labelEdit = parseLabelEdit(flags);
        const updates = {};
        if (flags.title) updates.title = flags.title;
        if (flags.description) updates.description = flags.description;
        if (flags.assignee) updates.assignee = flags.assignee;
        if (flags.priority) updates.priority = flags.priority;
        if (flags.label !== undefined) updates.labels = flags.label;
        // An empty --due is still ignored, as it always was, so a script's
        // empty variable can't wipe a date; `--due none` clears it.
        if (flags.due) updates.due_date = clearsDue(flags.due) ? null : flags.due;
        if (flags.issue) updates.github_issue_url = flags.issue;
        if (flags.pr) updates.github_pr_url = flags.pr;
        if (labelEdit) {
          // Read the card's labels and write back the edited list. This is a
          // read-then-write, so a label edit made by someone else in between
          // can be lost; the window is one round trip.
          const card = await req("GET", `/api/cards/${id}`);
          const result = applyLabelEdit(card.labels, labelEdit);
          for (const note of result.notes) process.stderr.write(`${note.replace("{id}", id)}\n`);
          if (result.changed) updates.labels = result.labels;
          if (Object.keys(updates).length === 0) {
            outputCard(card, flags);
            return;
          }
        }
        if (Object.keys(updates).length === 0) {
          die(flags.due === "" ? "--due needs a date, e.g. 2026-11-01. To clear the due date, use --due none" : "Provide at least one field to update");
        }
        outputCard(await req("PATCH", `/api/cards/${id}`, updates), flags);
      } else if (sub === "done") {
        const id = positional[2];
        if (!id) die("Usage: agentboard task done <card-id>");
        const cols = await req("GET", `/api/columns/by-card/${id}`);
        if (!cols || cols.length === 0) die("Could not determine board for card");
        const doneCol = cols.find((c) => c.slug === "done");
        if (!doneCol) die("No 'done' column found on this board");
        outputCard(
          await req("PATCH", `/api/cards/${id}/move`, { column_id: doneCol.id }),
          flags
        );
      } else if (sub === "remove") {
        const id = positional[2];
        if (!id) die("Usage: agentboard task remove <card-id>");
        output(await req("DELETE", `/api/cards/${id}`), flags);
      } else if (sub === "link") {
        const usage = "Usage: agentboard task link <card-id> --url <url> [--title <text>] | --issue <url> | --pr <url>";
        const id = positional[2];
        if (!id) die(usage);
        // --url links anything (a Slack thread, a doc, a design); --issue and
        // --pr fill the card's GitHub fields.
        const body = {};
        if (flags.issue) body.github_issue_url = flags.issue;
        if (flags.pr) body.github_pr_url = flags.pr;
        if (flags.title !== undefined && !flags.url) die(`--title requires --url. ${usage}`);
        if (Object.keys(body).length === 0 && !flags.url) die(`Provide --url, --issue or --pr. ${usage}`);
        let result;
        if (flags.url) {
          const link = { url: flags.url };
          if (flags.title !== undefined) link.title = flags.title;
          result = await req("POST", `/api/cards/${id}/links`, link);
        }
        if (Object.keys(body).length > 0) {
          outputCard(await req("PATCH", `/api/cards/${id}`, body), flags);
        } else {
          output(result, flags);
        }
      } else if (sub === "links") {
        const id = positional[2];
        if (!id) die("Usage: agentboard task links <card-id>");
        const links = await req("GET", `/api/cards/${id}/links`);
        if (flags.json || flags.quiet || !Array.isArray(links)) {
          output(links, flags);
        } else if (links.length === 0) {
          console.log("No links.");
        } else {
          for (const l of links) console.log(l.title ? `${l.title}  ${l.url}` : l.url);
        }
      } else if (sub === "unlink") {
        const usage = "Usage: agentboard task unlink <card-id> --url <url>";
        const id = positional[2];
        if (!id || !flags.url) die(usage);
        output(await req("DELETE", `/api/cards/${id}/links`, { url: flags.url }), flags);
      } else if (sub === "attach") {
        const id = positional[2];
        if (!id || !flags.file) die("Usage: agentboard task attach <card-id> --file <path>");
        const resolved = path.resolve(flags.file);
        if (!fs.existsSync(resolved)) die(`File not found: ${resolved}`);
        const content = fs.readFileSync(resolved, "utf-8");
        const filename = path.basename(resolved);
        output(
          await req("POST", `/api/cards/${id}/attachments`, { filename, content }),
          flags
        );
      } else if (sub === "attachments") {
        const id = positional[2];
        if (!id) die("Usage: agentboard task attachments <card-id>");
        output(await req("GET", `/api/cards/${id}/attachments`), flags);
      } else if (sub === "reorder") {
        if (!flags.ids) die("Usage: agentboard task reorder --ids <AB-1,AB-2,...>");
        output(await req("PATCH", "/api/cards/reorder", { ids: await cardIdsForReorder(req, flags.ids) }), flags);
      } else {
        die(
          `Unknown task command: ${sub}. Use: add, list, show, move, update, done, remove, link, links, unlink, attach, attachments, reorder`
        );
      }
    }

    // ---- settings ----
    else if (cmd === "settings") {
      // Half a write, or an empty key, would otherwise fall through to a read
      // and exit 0. Validation and dispatch use the same condition.
      const isWrite = flags.key !== undefined || flags.value !== undefined;
      if (isWrite && (flags.key === undefined || flags.value === undefined)) {
        die("Pass both --key and --value to change a setting, or neither to list them.");
      }
      if (isWrite && String(flags.key).trim() === "") {
        die("--key can't be empty.");
      }
      if (isWrite) {
        let value = flags.value;
        try {
          value = JSON.parse(value);
        } catch {
          // keep as string
        }
        output(await req("PATCH", "/api/settings", { key: flags.key, value }), flags);
      } else {
        output(await req("GET", "/api/settings"), flags);
      }
    }

    // ---- preferences ----
    else if (cmd === "preferences") {
      // Half a write, or an empty key, would otherwise fall through to a read
      // and exit 0. Validation and dispatch use the same condition.
      const isWrite = flags.key !== undefined || flags.value !== undefined;
      if (isWrite && (flags.key === undefined || flags.value === undefined)) {
        die("Pass both --key and --value to change a preference, or neither to list them.");
      }
      if (isWrite && String(flags.key).trim() === "") {
        die("--key can't be empty.");
      }
      if (isWrite) {
        let value = flags.value;
        try {
          value = JSON.parse(value);
        } catch {
          // keep as string
        }
        output(await req("PATCH", "/api/preferences", { key: flags.key, value }), flags);
      } else {
        output(await req("GET", "/api/preferences"), flags);
      }
    }

    // ---- subtask ----
    else if (cmd === "subtask") {
      const id = positional[2];
      const rest = positional.slice(3).join(" ").trim();
      const usage = {
        list: "Usage: agentboard subtask list <card-id>",
        add: "Usage: agentboard subtask add <card-id> <title>",
        done: "Usage: agentboard subtask done <subtask-id>",
        undo: "Usage: agentboard subtask undo <subtask-id>",
        rename: "Usage: agentboard subtask rename <subtask-id> <title>",
        remove: "Usage: agentboard subtask remove <subtask-id>",
      }[sub];
      if (!usage) die(`Unknown subtask command: ${sub}. Use: list, add, done, undo, rename, remove`);
      if (!id) die(usage);
      // A card is named by its number or readable key (AB-142); a sub-task
      // only by its number. Catches a title given where the id belongs.
      const onCard = sub === "list" || sub === "add";
      const idPattern = onCard ? /^([1-9][0-9]*|[A-Za-z][A-Za-z0-9]{1,9}-[1-9][0-9]*)$/ : /^[1-9][0-9]*$/;
      if (!idPattern.test(id)) {
        die(`${onCard ? "card id must be a number or a key like AB-142" : "subtask id must be a number"}. ${usage}`);
      }
      if ((sub === "add" || sub === "rename") && !rest) die(usage);

      if (sub === "list") {
        const items = await req("GET", `/api/cards/${id}/subtasks`);
        if (flags.json || flags.quiet) {
          output(items, flags);
        } else if (items.length === 0) {
          process.stdout.write("(no sub-tasks)\n");
        } else {
          const w = Math.max(...items.map((t) => String(t.id).length));
          for (const t of items) {
            process.stdout.write(`${t.done ? "[x]" : "[ ]"} ${String(t.id).padEnd(w)}  ${t.title}\n`);
          }
          const done = items.filter((t) => t.done).length;
          process.stdout.write(`${done}/${items.length} done\n`);
        }
      } else if (sub === "add") {
        output(await req("POST", `/api/cards/${id}/subtasks`, { title: rest }), flags);
      } else if (sub === "done" || sub === "undo") {
        output(await req("PATCH", `/api/subtasks/${id}`, { done: sub === "done" }), flags);
      } else if (sub === "rename") {
        output(await req("PATCH", `/api/subtasks/${id}`, { title: rest }), flags);
      } else {
        output(await req("DELETE", `/api/subtasks/${id}`), flags);
      }
    }

    // ---- comment ----
    else if (cmd === "comment") {
      const id = positional[2];
      const text = positional.slice(3).join(" ");
      const usage = {
        list: "Usage: agentboard comment list <card-id>",
        add: "Usage: agentboard comment add <card-id> <text>",
      }[sub];
      if (!usage) die(`Unknown comment command: ${sub ?? "(none)"}. Use: list, add`);
      if (!id) die(usage);
      if (!CARD_ID.test(id)) die(`card id must be a number or a key like AB-142. ${usage}`);
      if (sub === "add" && isBlank(text)) die(usage);

      try {
        if (sub === "list") {
          const comments = await req("GET", `/api/cards/${id}/comments`);
          if (flags.json || flags.quiet) output(comments, flags);
          else process.stdout.write(formatComments(comments));
        } else {
          outputComment(await req("POST", `/api/cards/${id}/comments`, { body: text }), id, flags, "id");
        }
      } catch (err) {
        if (commentsMissing(err)) die(NO_COMMENTS);
        throw err;
      }
    }

    // ---- attachment ----
    else if (cmd === "attachment") {
      if (sub === "get") {
        const id = positional[2];
        if (!id || !/^[1-9][0-9]*$/.test(id)) {
          die("Usage: agentboard attachment get <attachment-id> [--out <file|dir>] [--force]");
        }
        const attachment = await req("GET", `/api/attachments/${id}`, undefined, {
          405: "This server can't send a single attachment yet; read it with 'agentboard task attachments <card-id> --json'",
        });
        if (typeof attachment.content !== "string") {
          die(`Attachment ${id} came back without its content`);
        }
        if (flags.out === undefined) {
          if (flags.json) output(attachment, flags);
          else process.stdout.write(attachment.content);
        } else {
          const file = attachmentTarget(flags.out, attachment);
          writeAttachment(file, attachment.content, flags.force);
          const bytes = Buffer.byteLength(attachment.content);
          if (flags.json) {
            const meta = { ...attachment, path: file, bytes };
            delete meta.content;
            output(meta, flags);
          } else if (flags.quiet) {
            process.stdout.write(`${file}\n`);
          } else {
            process.stdout.write(`Saved ${attachment.filename} to ${file} (${bytes} bytes)\n`);
          }
        }
      } else if (sub === "remove") {
        const id = positional[2];
        if (!id) die("Usage: agentboard attachment remove <id>");
        output(await req("DELETE", `/api/attachments/${id}`), flags);
      } else {
        die(`Unknown attachment command: ${sub}. Use: get, remove`);
      }
    }

    // ---- unknown ----
    else {
      die(`Unknown command: ${cmd}. Run 'agentboard help' for usage.`);
    }
  } catch (err) {
    if (err instanceof CliError) throw err;
    if (
      err.message &&
      (err.message.includes("unique") || err.message.includes("duplicate"))
    ) {
      die("Already exists (duplicate entry).");
    }
    throw err;
  }
}

if (require.main === module) {
  main().catch((err) => {
    if (err instanceof CliError) die(err.message);
    process.stderr.write(`${err.message || err}\n`);
    process.exit(1);
  });
}

module.exports = {
  main,
  parseArgs,
  formatTable,
  output,
  createdLine,
  withCreatedLocation,
  printUsage,
  COMMAND_FLAGS,
  COMMAND_HELP,
  helpFor,
  parseLabelEdit,
  applyLabelEdit,
};

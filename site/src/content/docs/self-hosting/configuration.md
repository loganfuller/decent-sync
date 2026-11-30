---
title: Configuration
description: Every configuration setting of the server, in one table.
---

The server reads its configuration only from environment variables. If a
required variable is missing or invalid, it refuses to start and names each
problem.

## The server's settings

| Variable | Default | What it does |
|---|---|---|
| `DATABASE_URL` | required | The PostgreSQL connection URL. |
| `PUBLIC_URL` | required | The `http://` or `https://` origin people and plugins use to reach the server, with no path. |
| `PORT` | `3000` | The port to listen on. |
| `HOST` | `0.0.0.0` | The address to bind to. |
| `WEB_DIST_DIR` | `web/dist` | Where the built management interface is. |
| `SYNC_HELLO_TIMEOUT_SECONDS` | `10` | How long a new plugin connection has to send `hello`. |
| `SYNC_HEARTBEAT_SECONDS` | `30` | How often plugins send a heartbeat. A connection silent for three heartbeats is closed. |
| `DRAIN_GRACE_SECONDS` | `15` | How long a stopping server keeps answering requests while its health check answers 503, so a proxy routing by that check moves traffic elsewhere. The server then finishes the requests under way and exits. The default is a 10 s check interval plus a 5 s timeout. Use `0` with one instance. |
| `LIVE_VIEW_KEEP_ALIVE_SECONDS` | `15` | How long a Live View stream can go with nothing to send before the server sends a comment on it, so a proxy doesn't close it as idle. |
| `CLIENT_ADDRESS_HEADER` | unset | A header, such as `X-Forwarded-For` or `X-Real-IP`, whose last entry, if it is an IP address, is taken as a tablet's address instead of the connection's. Set it only behind a proxy that sets or overwrites it ([Behind a reverse proxy](../../self-hosting/internet/#behind-a-reverse-proxy)). |
| `MCP_ENABLED` | `true` | Whether assistants can connect, through the MCP endpoint and the authorization server that approves them. `false` makes both answer 404 ([Assistants](../../self-hosting/internet/#assistants)). |
| `ANTHROPIC_API_KEY` | unset | The key for the model provider, Anthropic, which the built-in assistant answers Questions through. Unset, no Question is answered, no tablet offers asking, and nothing is sent to the provider ([The built-in assistant](#the-built-in-assistant)). |
| `QUESTIONS_MODEL` | `claude-sonnet-5-5` | The model Questions are put to, by its id. It must be a current Claude model that takes adaptive thinking. |
| `ANTHROPIC_BASE_URL` | Anthropic's API | The `http://` or `https://` address of the provider's API, where it is not Anthropic's own, such as a gateway of yours in front of it. Over `http://`, your key and everything sent with a Question cross that network unencrypted. |
| `QUESTION_TOOL_CALLS` | `12` | How many tool calls the built-in assistant may make to answer one Question, from 0 to 100. At that number it is told to answer from what it has. |
| `QUESTIONS_PER_HOUR` | `30` | How many Questions one Machine may ask in any hour, from 1 to 10000. One over it is refused, and the tablet says so. |
| `QUESTION_TIME_LIMIT_SECONDS` | `120` | How long one Question may take to answer, in whole seconds from 1 to 3600. Past it the Question ends as failed, with what was written, and its Machine can ask again. |

## Docker Compose's settings

With [Docker Compose](../../self-hosting/docker-compose/), set these in
`.env`, next to the Compose file, which reads them:

| Variable | Default | What it does |
|---|---|---|
| `PUBLIC_URL` | `http://localhost:3000` | The `http://` or `https://` address people and tablets use to reach the server, with no path. Tablets can't reach the default. |
| `DECENT_SYNC_VERSION` | `latest` | The image tag to run. Pin a version, such as `1.6.4`, to upgrade deliberately. |
| `DECENT_SYNC_PORT` | `3000` | The host port the server is published on. Change `PUBLIC_URL` to match. |
| `POSTGRES_PASSWORD` | `decent_sync` | The database password. Use letters and digits only, since it goes into a URL. It takes effect only when the database volume is first created. |
| `POSTGRES_PORT` | `5432` | The port PostgreSQL is published on, on `127.0.0.1` only, for backups and inspection. |
| `CLIENT_ADDRESS_HEADER` | unset | Behind a reverse proxy, the header holding each tablet's address. See [Behind a reverse proxy](../../self-hosting/internet/#behind-a-reverse-proxy). |
| `MCP_ENABLED` | `true` | Set to `false` to turn off connecting assistants. See [Assistants](../../self-hosting/internet/#assistants). |
| `ANTHROPIC_API_KEY` | unset | The key for the model provider. Set it to let Locations answer Questions. See [The built-in assistant](#the-built-in-assistant). |
| `QUESTIONS_MODEL` | `claude-sonnet-5-5` | The model Questions are put to. |

## What the server serves

| Path | What |
|---|---|
| `/api` | The REST API. `/api/health` is the health check. |
| `/api/mcp` | The MCP endpoint for assistants. |
| `/sync` | The plugin's WebSocket. |
| `/.well-known/` | The authorization server's metadata. |
| Everything else | The management interface. |

## The built-in assistant

A barista can ask the built-in assistant a Question on a tablet, and the
server answers it by putting it to a language model at Anthropic
([ADR-0039](https://github.com/loganfuller/decent-sync/blob/main/docs/adr/0039-the-built-in-assistant-answers-questions-through-anthropics-api.md)).
It is off until two things are done:

1. You set `ANTHROPIC_API_KEY` to a key from your own Anthropic account, and
   restart the server. The key is sent only to the provider and is never
   logged. Anthropic bills that account for each Question.
2. An Admin switches on **Questions are answered here via AI** for a Location
   ([Answer Questions at a Location](../../get-started/locations-and-machines/#answer-questions-at-a-location)).
   It is off at every Location until then, so an upgrade sends nothing.

Without a key, the feature is absent: no Question is answered, no tablet
offers asking whatever a Location's switch says, the provider is asked
nothing, and a Location's switch is disabled in the management interface,
where the info icon beside it says the server has no key, and the Locations
list shows no Location as answering Questions.

**Questions** shows in the management interface's main nav only once both
are done: a key is set and at least one Location answers Questions. Until
then, or once the last Location is switched off or the key is removed and
the server restarted, no account sees it there, though the
[Questions](../../guide/questions/) page still opens by its address.

- **The server must reach the provider.** It makes HTTPS requests to
  `api.anthropic.com`, or requests to `ANTHROPIC_BASE_URL` where you set
  one. It needs no address of
  its own on the internet for this, so a server on a local network can
  answer Questions while it can reach out.
- **It works with assistants turned off.** The built-in assistant reads
  through the same tools an assistant app uses, inside the server, so
  `MCP_ENABLED=false` doesn't stop it.
- **One Question has a bounded cost.** It makes at most
  `QUESTION_TOOL_CALLS` tool calls, each request to the provider may
  write at most 16,000 output tokens, and it ends as failed once it has
  taken `QUESTION_TIME_LIMIT_SECONDS`. The tokens each Question used are
  stored with it, and the [Questions](../../guide/questions/) page totals
  them for each Location.
- **One Machine has a bounded cost.** A Machine has one Question answered
  at a time, and may ask `QUESTIONS_PER_HOUR` an hour, counted from the
  Questions stored, however they ended, so the limit holds with several
  server instances. A Conversation holds at most 10 Questions, and each
  follow-up sends the earlier Questions and their answers again.
- **Anyone on a tablet's network can ask.** Decaid checks no caller of a
  plugin's endpoints, so anything that reaches a tablet at a Location that
  answers Questions can ask one, and so spend on your key. The two limits
  above are what bound it.
- **A Question the provider declines may be answered by another of its
  models.** The server asks Anthropic for its own fallback: where the model
  in `QUESTIONS_MODEL` has one, a Question its safety checks decline is run
  again by Anthropic on the model it recommends, in the same request, and
  billed at that model's price. Where that declines too, or the model has
  no fallback, the Question ends as failed and the tablet says the provider
  declined.
- **Questions are kept.** Each is stored with its answer, the barista's name
  where the tablet gave one, and the tools the built-in assistant called.
  They are kept without limit, and every account reads them, Staff and
  Viewers included, on the [Questions](../../guide/questions/) page.

### What is sent to the model provider

Nothing, until a key is set and a Location is switched on. From then on,
each Question asked at that Location is sent to Anthropic with:

- **The Question**, as the barista typed it, and the language to answer in.
- **The earlier Questions of its Conversation,** for a follow-up: each one
  that was answered, as the barista typed it, with the answer's text.
- **A snapshot of the asking Machine and its Location:** their names, the
  Location's time zone and local time, the Machine's state and whether it is
  online, its Workflow, its Loaded Recipe with that Recipe's Reference Shot,
  its last 10 Shots, the Location's Bean Batches with their Remaining
  Weight, and the Shot on screen where the tablet named one.
- **Barista names and Shot notes.** The barista's name from the tablet, and
  the barista and note each Shot recorded, are in the snapshot and in what
  the built-in assistant reads.
- **Whatever it reads to answer.** It may read anything a Viewer may: Shots
  and Steam Records with their curves, the Library, Recipes, Machines with
  their settings, activity and Tablet Software, at every Location, not only
  the asking one. What it reads goes to the provider.
- **The Location's House Guidance**, and Decent Sync's own instructions.

Never sent: any account's name or email address, who has access, a Machine's
Token, a password, the values of plugins' settings, or a Draft. The built-in
assistant reads no Draft, and where a record names the account that made a
change it is given no name.

What Anthropic does with what it is sent is under your agreement with them
for that key.

## What the server asks for

The server makes requests of its own to three places, over HTTPS but
where you give `ANTHROPIC_BASE_URL` an `http://` address:

- an assistant app's Client ID Metadata Document, as the app connects
  ([Assistants](../../self-hosting/internet/#assistants));
- GitHub (`api.github.com` and `github.com`), without credentials, when an
  Admin opens the form that changes how a plugin or Skin updates, to find
  the build it is at so that it can be pinned there. Without it the form
  offers the other choices;
- Anthropic's API (`api.anthropic.com`, or `ANTHROPIC_BASE_URL`), with your
  key, each time a Question is asked at a Location that answers them, and
  only once `ANTHROPIC_API_KEY` is set
  ([What is sent to the model provider](#what-is-sent-to-the-model-provider)).

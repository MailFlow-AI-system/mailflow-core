# MailFlow Core

Hono/TypeScript backend with PostgreSQL, an API and a separate worker.
Email delivery uses Resend; private attachments use Cloudflare R2.

## Development

Requires Node.js 24.20.0, Bun 1.4.1 and Infisical CLI.

```bash
bun install --frozen-lockfile
infisical login
infisical init
bun run db:migrate
bun run dev
```

Infisical project: `MailFlow-AI`, environment `dev`, path `/mailflow-core`.
Configuration: [.env.example](.env.example). `.env` files are not loaded.
API: `http://localhost:8080`; API docs: `/docs` outside production.

## Commands

- `bun run check`: lint, formatting, types, tests and build.
- `bun run dev:worker`: start the worker.
- `bun run db:up`: start local PostgreSQL when needed.
- `bun run db:migrate`: apply migrations using non-pooled `DIRECT_URL`.
- `bun run db:seed:mail --workspace-id <existing-workspace-id> --workspace-owner-id <existing-owner-id>`:
  insert development QA Inbox messages and validated image/PDF attachments for that workspace only.
- `bun run db:setup:local` / `bun run dev:workspace-sample`: prepare local workspace fixtures.

Tests require disposable PostgreSQL; see [integration configuration](src/modules/identityWorkspace/workspaces/testDatabase.test-support.ts).
Railway validates migration history before API deployments; see [migration policy](infrastructure/database/migrations.md).
Sending and file access require valid workspace membership, even with workspace UI disabled.

[Architecture](https://mailflow-architecture-hub.vercel.app/) · [R2 setup](infrastructure/r2/README.md)

## Workspace hosting

Each workspace is served only from `{slug}.{host-base}`, where the host base is the exact
`WORKSPACE_WEB_BASE_ORIGIN` (`https://mailflow-ai.online`, `https://staging.mailflow-ai.online`,
`https://dev.mailflow-ai.online`, or `http://localhost:3000` locally). Enable it with
`WORKSPACE_SWITCHING_ENABLED=true` and `WORKSPACE_READ_ENABLED=true`; `WEB_APP_URL` is then ignored.

- Session cookies are host-only (no `Domain`). The Web Worker proxies `/api/auth/*`, so the
  browser only talks to its own workspace host.
- Trusted origins are the Site plus `{slug}.{host-base}` for DNS-safe slugs outside
  [`RESERVED_WORKSPACE_SLUGS`](src/modules/identityWorkspace/onboarding/constants.ts). The bare
  base host, the landing hosts and reserved names never match.
- Switching uses a one-time handoff code. `POST /api/auth/workspace-handoff/issue`
  (`{ workspaceId }`, signed in) returns `https://{slug}.{host-base}/auth/handoff?code=…`.
  `POST /api/auth/workspace-handoff/exchange` (`{ code }`, public, `Origin` must be the target
  host) creates a new session for that host. Codes have 256 bits, expire after 60 seconds, are
  single-use, are stored only as SHA-256 and are never logged. Exchange is limited to 10 requests
  per minute per client IP; issue to 20.
- Password-reset and welcome emails link to the user's workspace host (the requesting host when
  the user belongs to it), or to the Site when the user has no workspace.

Migrations `0012`/`0013` add the handoff table and its two `SECURITY DEFINER` functions. After
applying them, grant `EXECUTE` on `issue_workspace_handoff(text, text)` and
`consume_workspace_handoff(text, text)` to the runtime role; startup fails closed otherwise.

## Client IP for rate limiting

Better Auth rate limits `/api/auth/*` (login, handoff issue and exchange, password reset) per
client IP. A middleware resolves that IP into the internal `x-mailflow-resolved-client-ip` header,
in this order:

1. `X-MailFlow-Client-IP`, only when `X-MailFlow-Proxy-Secret` matches `MAILFLOW_PROXY_SECRET`.
   The Web Worker sends both from the browser's `CF-Connecting-IP`.
2. `CF-Connecting-IP` (direct Site calls proxied by Cloudflare).
3. `x-real-ip`.

Under `/api/auth/*`, the only place that uses them, incoming copies of these internal headers are
stripped before Better Auth runs. Values must be valid IPv4 or IPv6 addresses without a zone id. Better Auth keys IPv6 clients by their /64 network and
IPv4-mapped addresses by the IPv4 address.

`MAILFLOW_PROXY_SECRET` is optional (at least 32 characters; empty means unset) and must have the
same value in the Web Worker (secret) and the Core API (Railway) of each environment. Generate it
with `openssl rand -base64 48`. While it is missing on either side, or the values differ, Core
ignores the forwarded header without an error and falls back to step 2, where Web users can share
one Cloudflare address again. Either side can be deployed first: the previous version of each
ignores the new headers.

Residual risk: Core cannot tell whether a request really came through Cloudflare. A client that
reaches the Railway origin directly, or through a DNS-only API record, can forge
`CF-Connecting-IP`. It can then:

- use a new rate-limit bucket per request, so `/sign-in/email`, which has no per-account limit,
  accepts unlimited password guesses, and `/request-password-reset` unlimited account lookups
  (reset emails keep their per-account limit);
- fill the bucket of a known IP and block its sign-ins;
- choose the IP stored on its own session.

Forging the header does not bypass credentials or sessions. Closing this needs an authenticated
Cloudflare-to-origin connection, which this repository does not configure.

## Inbound email

Mail to `{workspace-slug}[+tag]@{INBOUND_EMAIL_DOMAIN}` is received by the Cloudflare Email Worker
in [`workers/inbound-email`](workers/inbound-email/README.md), not by Resend (which stays send-only).
The Worker stores the raw MIME in R2 under `inbound/` and calls two machine-to-machine routes that
are outside the session surface and accept only an HMAC over the raw body and a timestamp within
five minutes (`X-MailFlow-Timestamp`, `X-MailFlow-Signature`):

- `POST /internal/inbound-email/v1/address-check` → `{ "accept": boolean }`, nothing else; one
  directory lookup per call. Only rejections spend a shared budget of
  `INBOUND_ADDRESS_CHECKS_PER_MINUTE`; once it is spent, unknown addresses get `429` (the Worker
  answers the sender with a temporary failure) while valid recipients are always accepted.
- `POST /internal/inbound-email/v1/messages` → `202`; only records the object in `mail.inbound_email`.

The worker service processes the queue: it reads the object, parses it with `postal-mime`,
sanitizes HTML, stores attachments as clean files (stored under the workspace owner, readable by
every workspace member with `mail.read` through the message detail, `inline` and `download`
routes, never across workspaces), threads by
`In-Reply-To`/`References` inside the recipient workspace only, and inserts the message so it
appears in the existing Inbox API. Transient failures (storage, database, unexpected errors)
retry with exponential backoff from 30 s, at most one hour apart, for 24 hours after the first
attempt, then end in `failed` with `failure_kind = 'transient'`. Unknown recipients, invalid
addresses, unparseable or oversized messages fail at once as `permanent`. A missing R2 object is
transient for its first 15 minutes and permanent afterwards. Every
`INBOUND_RECONCILE_INTERVAL_SECONDS` the worker lists the last `INBOUND_RECONCILE_LOOKBACK_DAYS` of
`inbound/`, enqueues objects the webhook missed and gives transient failures a new 24 hour window
(with the default two-day lookback, at most once). The R2 object key is unique in the queue and on
the message, so the webhook, reconcile and retries yield one message. The Message-ID is unique per
workspace: the same email sent to two addresses of a workspace is stored once, and a later message
that reuses a stored Message-ID is dropped rather than replacing or re-threading the original. To replay any failed job by
hand, set its `state` to `pending`, `attempts` to `0` and `first_attempt_at` to null.

Limits: raw messages above `INBOUND_MAX_RAW_BYTES` are rejected by the Worker (and fail at the
processor); attachments beyond `INBOUND_MAX_ATTACHMENTS` or above `INBOUND_MAX_ATTACHMENT_BYTES`
are dropped and counted in `dropped_attachments`, and the message is kept with a notice appended to
its body saying how many attachments were not included. HTML and text bodies are
cut to `INBOUND_MAX_BODY_BYTES` (default and maximum 1 MB) before sanitizing. The HTML is first
run through the sanitizer's own parser (htmlparser2) with its open-element stack work counted;
HTML whose stack would grow past 10 000 elements or whose stack work passes a fixed budget is
dropped in favor of linearly extracted text, because the sanitizer's cost grows with both. Either case appends `[Message truncated]` and sets
`mail.inbound_email.body_truncated`.

HTML is reduced to an allowlist before storage: no scripts, event handlers, forms, frames, SVG,
MathML, `<style>` or CSS functions other than colors; links allow http, https and mailto only;
images allow `cid:` and raster `data:` URLs. Remote images are not loaded: their URL moves to
`data-remote-src` for a client to restore only after the user opts in.

Rollout: apply Mail and Identity migrations `0014`, repeat the runtime role grants (including
`EXECUTE` on `identity_workspace.resolve_inbound_recipient(text)`), set the variables in
[.env.example](.env.example) on the API and worker services (`INBOUND_WEBHOOK_SECRET` on the API
only), then deploy the Worker.

## Local workspaces

`bun run dev` hosts workspaces on `http://{slug}.localhost:3000`. The local runner verifies
restricted privileges and the current schema first; it never migrates or grants automatically.
Use `MAILFLOW_LOCAL_PROFILE=false` for an intentional custom profile. See the Web's local guide.
Shared rollout must apply the current migrations before reviewing the disabled
[runtime role proposal](infrastructure/database/runtimeRole.sql). Provision its login secret
securely, update only `DATABASE_URL`, and retain the migration administrator in `DIRECT_URL`.

## Authorization

Access is decided by named capabilities, default deny. Roles are bundles of capabilities and the
effective set is resolved per request from the member's role; nothing is cached.

- Catalog: [`capabilities.ts`](src/modules/identityWorkspace/authorization/capabilities.ts).
  Roles: [`roles.ts`](src/modules/identityWorkspace/authorization/roles.ts). Predefined roles live
  in code and are immutable; `custom` members point to a `workspace_role` row (the model only, no
  management yet).
- Mail routes are listed in [`capabilityPolicy.ts`](src/modules/mail/context/capabilityPolicy.ts).
  A route missing from the table is denied with `403 insufficient_capability`.
- New capability: add it to the catalog, grant it to roles, list the routes that need it, and add
  a test. `GET /api/v1/mail/context` returns the caller's `capabilities`.
- After migrations that add tables, repeat the runtime role grants (`runtimeRole.sql`).

## Message reader

Inbox details use `GET /api/v1/workspaces/:slug/mail/messages/:id`; Sent details use
`GET /api/v1/mail/sent/:id`. Both require workspace membership. Sent messages and
stored file access also require their authenticated owner. Details include HTML,
plain text, available sender metadata, recipients, timestamp, and clean attachment metadata.
Unknown historical sender addresses remain null.

Folders, read/star state and quick actions (archive, trash, spam, permanent delete) are described
in [message actions](docs/message-actions-api.md); they require Mail migration 0013.

Apply Mail migrations through 0010 before starting the reader. The existing runtime role
needs SELECT, INSERT, UPDATE, and DELETE privileges on `mail.inbox_message_attachment`,
as with the other Mail tables; migrations do not provision or change runtime roles.
Inline image access validates stored bytes and MIME before returning a private response;
other attachments retain an authenticated download with the original filename.

The explicit QA seed requires `APP_ENV=development` and verifies the existing owner
membership before writing. Its 33 subjects start with `[MailFlow QA]`; reruns preserve
existing messages and verify existing file associations instead of creating duplicates.
Files go through the same upload/completion/content verification as the Composer.
The seed never delivers emails or creates workspaces or users.

Select exactly one workspace by its ID, DNS slug, or exact display name:

```bash
bun run db:seed:mail --workspace-id <existing-workspace-id> --workspace-owner-id <existing-owner-id>
bun run db:seed:mail --workspace-slug acme --workspace-owner-id <existing-owner-id>
bun run db:seed:mail --workspace-name "Acme Team" --workspace-owner-id <existing-owner-id>
```

The owner must already belong to the selected workspace with the owner role. Name lookup
checks all accessible pages and refuses duplicate names; use the workspace ID or slug to
disambiguate. Missing, conflicting, or repeated selectors fail before any database writes.

## Listening

Drafts use `GET /api/v1/mail/drafts`, plus `GET`, `PUT`, and `DELETE` on
`/api/v1/mail/drafts/:id`. Apply Mail migration `0012_add_drafts` and repeat the
existing runtime role grants for the new tables. Reads require `mail.read`;
saving and discarding require `mail.compose`. Drafts belong to one authenticated
user and workspace, including forced owner RLS on their content.

Drafts and Sent accept an optional `q` (trimmed, at most 200 characters) that matches
recipients, subject, body text, and label names as a case-insensitive literal substring,
so `%` and `_` are ordinary characters. `POST /api/v1/mail/drafts/discard` deletes up to
50 drafts by id and version in one request. Each draft is discarded in its own
transaction and reported as `discarded` or `conflict`, so one stale version does not
roll back the others. It requires `mail.compose` and a trusted Origin.

Drafts store incomplete fields separately from immutable delivery reservations.
Version checks reject stale edits; mutation IDs make uncertain save retries idempotent.
Discarded and sent rows retain only an empty tombstone to reject delayed autosaves.
Private file associations keep draft attachments alive through upload cleanup.
Sending completes only the referenced draft version after provider acceptance, so
a newer edit from another tab survives. A failed completion can retry the same
immutable delivery without sending a second email.

The local runner selects local defaults explicitly because `development` also names a published
environment. Missing role/schema prerequisites fail startup before activation; RLS guards and
shared migration history remain authoritative.

Inbox attachment associations reuse the existing private attachment service, so linked
files survive temporary-upload cleanup. A separate public storage path would duplicate
authorization and retention rules. Sender addresses are recorded when delivery is attempted;
if an uncertain attempt is retried with a different sender, its historical sender remains
unknown instead of claiming an address that may not have been used. Receiving external
email remains a separate integration; the development seed is explicitly test data.

The mail seed accepts explicit workspace selectors instead of a fixed personal workspace.
Name selection reuses identity-scoped workspace discovery and then revalidates membership
through the existing Mail authority. Exact ID and slug selectors avoid name ambiguity;
none of the selectors falls back to the user's preferred workspace. Sample recipients use
reserved, workspace-neutral addresses, while fixture IDs remain scoped to the selected
workspace so reruns preserve existing data.

Workspace switching once relied on a session cookie shared across `*.{host-base}`. That made
every subdomain, including any future non-workspace host, able to read the session. Host-only
cookies plus a one-time handoff keep each workspace's session on its own host. The handoff is a
Better Auth plugin so the new session uses the same cookie attributes, signing and rate limiter
as sign-in; the code travels in the URL only for one redirect and is consumed server-side.

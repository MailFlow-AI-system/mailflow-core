# Inbound email Worker

Cloudflare Email Worker for `inbox[-env].mailflow-ai.online`. For each envelope recipient it:

1. Rejects (permanent 5xx) messages above `INBOUND_MAX_RAW_BYTES` (default and maximum 25 MiB).
2. Asks Core `POST /internal/inbound-email/v1/address-check` (signed) whether the address exists,
   and rejects unknown recipients with a generic reason.
3. Stores the raw MIME in R2 at `inbound/<yyyy>/<mm>/<dd>/<uuid>.eml` (UTC) with URI-encoded
   `envelope-from`, `envelope-to` and `received-at` custom metadata.
4. Calls `POST /internal/inbound-email/v1/messages` (signed). A webhook failure is only logged:
   the message stays in R2 and Core's reconcile job enqueues it later.

An unavailable address check, R2 failure or missing configuration throws, which Cloudflare turns
into a temporary 4xx so the sending server retries. Requests are signed with
`X-MailFlow-Timestamp` and `X-MailFlow-Signature: v1=<hex HMAC-SHA256(secret, "<ts>." + body)>`;
`../../test/fixtures/inboundSignatureVectors.json` keeps the Worker and Core in agreement.

| Environment | Script | `INBOUND_API_URL` | R2 bucket |
| --- | --- | --- | --- |
| development | `mailflow-inbound-dev` | `https://api-dev.mailflow-ai.online` | `mailflow-attachments-development` |
| staging | `mailflow-inbound-staging` | `https://api-staging.mailflow-ai.online` | `mailflow-attachments-staging` |
| production | `mailflow-inbound` | `https://api.mailflow-ai.online` | `mailflow-attachments-production` |

Secret: `INBOUND_WEBHOOK_SECRET`, set with `wrangler secret put` per environment and equal to
Core's value there. Generate with `openssl rand -base64 48`.

```bash
bun install --frozen-lockfile
bun run check   # typecheck and unit tests with mocked R2 and fetch; no Cloudflare access
```

Deploying, Email Routing rules and DNS are operator steps and are not run by CI.

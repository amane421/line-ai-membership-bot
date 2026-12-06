# line-ai-membership-bot

A production-ready **LINE Messaging API × Anthropic Claude × Stripe Subscription** membership AI assistant built on **Cloudflare Workers**, **Cloudflare D1**, and **Cloudflare Queues**.

Supports a free tier with daily usage limits alongside multiple paid membership tiers (`plan1`–`plan3`), complete with LINE Login → Stripe Checkout onboarding, idempotent Stripe webhook reconciliation, prompt caching, and an admin portal for manual/partner grants.

## Architecture

- **Cloudflare Workers**: Handles LINE webhooks, LINE Login OAuth callbacks, Stripe Checkout, Stripe Webhooks, and admin endpoints.
- **Cloudflare Queues**: Decouples LINE webhook acknowledgment (`200 OK` immediately) from LLM response generation, with automatic fallback from `reply` to `push` when reply tokens expire.
- **Cloudflare D1**: Stores per-user daily quotas, short-term conversation context (last 3 turns), subscription mirrors, curated answer books, and exportable Q&A logs.
- **Anthropic Claude SDK**: Uses ephemeral prompt caching (`cache_control`) for static judgment/knowledge blocks while isolating dynamic user-sourced answer books inside `<answer_book>` tags.

## Key Features

- **Multi-tier LINE Channels**: Separate webhook endpoints for free (`/webhook/free`) and paid tiers (`/webhook/plan1`–`/webhook/plan3`) with HMAC-SHA256 signature verification.
- **Stripe Subscription Sync**: Verifies `Stripe-Signature` (with 5-minute replay window), re-fetches authoritative subscription state from Stripe API to avoid out-of-order webhook races, and guards live keys behind `STRIPE_LIVE=true`.
- **LINE Login + Checkout Flow**: CSRF-protected (`__Host-` HttpOnly cookies + `state`/`nonce`) LINE Login → Stripe Checkout → verified post-payment friend-add link delivery.
- **Partner / Zero-Price Grant Portal (`/members`)**: Allows operators to grant time-limited memberships via Stripe $0 subscriptions using deterministic idempotency keys.
- **Automated Daily Cleanup**: Cron trigger (`10 15 * * *` UTC / `00:10 JST`) clears daily counters/history and prunes exported logs past retention.
- **Zero-External-Dependency Test Suite**: Runs locally using Node's built-in `node:test` and `node:sqlite` (mocking D1, LINE, Stripe, and Anthropic).

## Quick Start

### Prerequisites

- Node.js 22+
- Cloudflare account with Workers, D1, and Queues enabled
- LINE Messaging API channel(s) & LINE Login channel
- Anthropic API key & Stripe account

### Local Development & Tests

```bash
npm install
npm test
```

Initialize a local D1 database and start Wrangler dev server:

```bash
npx wrangler d1 execute line-ai-membership-bot --local --file=schema.sql
npx wrangler dev --port 8799
```

### Deployment

1. Create D1 database and Queue:
   ```bash
   npx wrangler d1 create line-ai-membership-bot
   npx wrangler queues create line-ai-membership-bot-answers
   ```
2. Update `database_id` and `[vars]` in `wrangler.toml`.
3. Apply schema to remote D1:
   ```bash
   npx wrangler d1 execute line-ai-membership-bot --remote --file=schema.sql
   ```
4. Register required secrets via `npx wrangler secret put <KEY>` (see `wrangler.toml` for the full list).
5. Deploy:
   ```bash
   npx wrangler deploy
   ```

## License

MIT

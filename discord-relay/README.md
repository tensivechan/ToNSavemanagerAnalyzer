# Discord relay

The Worker posts the fixed message くろのいは見損なわれました with a fixed user mention. The webhook URL is a secret and must never be committed to the repository or embedded in the desktop application.

Create a new Discord webhook after the previously shared URL has been revoked. Using Wrangler 4.36 or later, authenticate to the Cloudflare account and deploy this directory with `npx wrangler deploy`. Configure the secret using `npx wrangler secret put DISCORD_WEBHOOK_URL` and paste the new URL into the interactive prompt. Set `scripts/discord-relay-config.js` to the deployed HTTPS Worker URL ending in `/send` before building the desktop app.

The per-client and total rate limits are approximate, per Cloudflare location, and do not authenticate users or fully prevent abuse. Monitor activity and disable or rotate the Discord webhook if necessary. The endpoint accepts arbitrary callers and can send only the fixed text.

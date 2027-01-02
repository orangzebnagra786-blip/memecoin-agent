# Read-Only Solana Wallet Tracker — Phone Setup Guide

100% read-only system: **NO private keys, NO wallet connect, NO signing, NO auto-trading.**

## 1. Upload 2 files to GitHub (`orangzebnagra786-blip/memecoin-agent`, branch `main`)
Upload both files into `services/`:
- `services/walletTracker.js`
- `services/tracked_wallets_seed.json` (contains all **48 verified wallets** + **4 blocked mass deployers**)

## 2. Add Railway Variables (Settings → Variables)
Add these keys in Railway (never paste secret values in chat):
- `HELIUS_API_KEY` — free key from Helius dashboard
- `HELIUS_WEBHOOK_SECRET` — any random long string you pick
- `MIN_TRACKED_BUY_SOL` — optional, default `0.25`

## 3. Wire into `server.js` (2 tiny blocks)
After your MySQL `pool` and Telegram `sendTelegram` function are ready:

```js
const { WalletTracker } = require('./services/walletTracker');

const walletTracker = new WalletTracker({
  pool,
  sendTelegram: (msg) => sendTelegramAlert(msg),
});

walletTracker.init()
  .then((info) => console.log('[WalletTracker] READY:', info))
  .catch((err) => console.error('[WalletTracker] INIT ERR:', err.message));

// Helius Enhanced Webhook endpoint (read-only)
app.post('/webhooks/helius', (req, res) => walletTracker.handleHeliusWebhook(req, res));
```

## 4. Wire into `telegrambot.js` (3 lines)
Inside your incoming text message handler:

```js
const trackerReply = await walletTracker.handleTelegramCommand(msg.text);
if (trackerReply) {
  await bot.sendMessage(chatId, trackerReply, { parse_mode: 'Markdown' });
  return;
}
```

## 5. Create Helius Webhook (Free Tier)
1. Helius Dashboard → **Webhooks** → **Create Webhook**
2. Type: **Enhanced** (Solana Mainnet)
3. URL: `https://YOUR-RAILWAY-DOMAIN/webhooks/helius`
4. Auth Header: exact same value as `HELIUS_WEBHOOK_SECRET`
5. Transaction Types: `SWAP` (and `CREATE` / `TOKEN_MINT` for quality launch watch)
6. Paste your **48 addresses** from `tracked_wallets_seed.json`

## 6. Telegram Commands (Phone Ready)
- `/wallets` — active wallet count by tier + blacklist count
- `/addwallet <address> <name> [TIER1_CORE|WHALE_EXTRA|CAUTION_WATCH]` — add `TBONEPOKER` & `PandanSuji` anytime in 1 tap
- `/holders <CA>` — list tracked whales who bought that coin
- `/scorecard` — **15-day win rate / rug report** (`KEEP`, `WATCH`, `PRUNE`)
- `/blacklist` — view blocked serial deployers

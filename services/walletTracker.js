/**
 * services/walletTracker.js
 * 100% READ-ONLY Solana wallet buy tracker, confluence alert engine,
 * selective quality launch filter, and 15-day performance scorecard.
 *
 * ZERO custody: NO private keys, NO wallet signing, NO swaps, NO auto-trading.
 * All secrets are read strictly from process.env (Railway Variables).
 */

const fs = require('fs');
const path = require('path');

const SOL_MINT = 'So11111111111111111111111111111111111111112';
const IGNORED_MINTS = new Set([
  SOL_MINT,
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB', // USD1
]);

const CONFLUENCE_WINDOW_MIN = 30;
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

class WalletTracker {
  /**
   * @param {object} opts
   * @param {import('mysql2/promise').Pool} opts.pool - existing MySQL pool
   * @param {(text: string) => Promise<void>} opts.sendTelegram - Telegram alert sender
   * @param {string} [opts.seedPath] - path to tracked_wallets_seed.json
   */
  constructor({ pool, sendTelegram, seedPath }) {
    this.pool = pool;
    this.sendTelegram = sendTelegram;
    this.seedPath = seedPath || path.join(__dirname, 'tracked_wallets_seed.json');
    this.heliusApiKey = process.env.HELIUS_API_KEY || '';
    this.webhookSecret = process.env.HELIUS_WEBHOOK_SECRET || '';
    this.minSolBuy = Number(process.env.MIN_TRACKED_BUY_SOL || 0.25);
    this.walletsByAddress = new Map();
    this.blacklistByAddress = new Map();
    this.initialized = false;
  }

  async init() {
    await this.ensureSchema();
    await this.seedFromFile();
    await this.reloadCache();
    this.initialized = true;
    return {
      wallets: this.walletsByAddress.size,
      blacklisted: this.blacklistByAddress.size,
    };
  }

  async ensureSchema() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS tracked_wallets (
        address VARCHAR(64) PRIMARY KEY,
        name VARCHAR(80) NOT NULL,
        x_handle VARCHAR(80) DEFAULT '',
        tier VARCHAR(32) NOT NULL DEFAULT 'WHALE_EXTRA',
        status VARCHAR(24) NOT NULL DEFAULT 'ACTIVE',
        notes TEXT,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS deployer_blacklist (
        address VARCHAR(64) PRIMARY KEY,
        label VARCHAR(80) NOT NULL,
        reason TEXT,
        added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);

    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS wallet_buys (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        signature VARCHAR(128) NOT NULL UNIQUE,
        wallet_address VARCHAR(64) NOT NULL,
        wallet_name VARCHAR(80) NOT NULL,
        mint VARCHAR(64) NOT NULL,
        symbol VARCHAR(32) DEFAULT '',
        sol_amount DECIMAL(18, 6) DEFAULT 0,
        token_amount DECIMAL(30, 6) DEFAULT 0,
        tx_type VARCHAR(32) DEFAULT 'SWAP',
        entry_mcap_usd DECIMAL(20, 2) DEFAULT NULL,
        peak_mcap_usd DECIMAL(20, 2) DEFAULT NULL,
        outcome VARCHAR(24) DEFAULT 'OPEN',
        bought_at DATETIME NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_mint_time (mint, bought_at),
        INDEX idx_wallet_time (wallet_address, bought_at),
        CONSTRAINT fk_wallet_buys_wallet
          FOREIGN KEY (wallet_address) REFERENCES tracked_wallets(address)
          ON DELETE CASCADE
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
  }

  async seedFromFile() {
    if (!fs.existsSync(this.seedPath)) return;
    const raw = JSON.parse(fs.readFileSync(this.seedPath, 'utf8'));

    for (const w of raw.wallets || []) {
      if (!BASE58_RE.test(w.address)) continue;
      await this.pool.query(
        `INSERT IGNORE INTO tracked_wallets (address, name, x_handle, tier, status, notes)
         VALUES (?, ?, ?, ?, 'ACTIVE', ?)`,
        [w.address, w.name, w.x_handle || '', w.tier || 'WHALE_EXTRA', w.notes || '']
      );
    }

    for (const b of raw.deployer_blacklist || []) {
      if (!BASE58_RE.test(b.address)) continue;
      await this.pool.query(
        `INSERT IGNORE INTO deployer_blacklist (address, label, reason)
         VALUES (?, ?, ?)`,
        [b.address, b.label, b.reason || '']
      );
    }
  }

  async reloadCache() {
    const [walletRows] = await this.pool.query(
      `SELECT address, name, x_handle, tier, status, notes
       FROM tracked_wallets WHERE status = 'ACTIVE'`
    );
    this.walletsByAddress.clear();
    for (const row of walletRows) this.walletsByAddress.set(row.address, row);

    const [blRows] = await this.pool.query(
      `SELECT address, label, reason FROM deployer_blacklist`
    );
    this.blacklistByAddress.clear();
    for (const row of blRows) this.blacklistByAddress.set(row.address, row);
  }

  /**
   * Express route handler for Helius Enhanced Transaction Webhook:
   * app.post('/webhooks/helius', (req, res) => walletTracker.handleHeliusWebhook(req, res));
   */
  async handleHeliusWebhook(req, res) {
    if (this.webhookSecret) {
      const auth = req.headers.authorization || req.headers['x-webhook-secret'] || '';
      const expected = this.webhookSecret;
      if (auth !== expected && auth !== `Bearer ${expected}`) {
        return res.status(401).json({ ok: false, error: 'Unauthorized' });
      }
    }

    const txs = Array.isArray(req.body) ? req.body : [req.body].filter(Boolean);
    res.status(200).json({ ok: true, received: txs.length });

    for (const tx of txs) {
      try {
        await this.processHeliusTx(tx);
      } catch (err) {
        console.error('[walletTracker] tx error:', err.message);
      }
    }
  }

  async processHeliusTx(tx) {
    const signature = tx?.signature;
    if (!signature) return;

    const feePayer = tx.feePayer || '';
    const tokenTransfers = Array.isArray(tx.tokenTransfers) ? tx.tokenTransfers : [];
    const nativeTransfers = Array.isArray(tx.nativeTransfers) ? tx.nativeTransfers : [];
    const boughtAt = tx.timestamp ? new Date(tx.timestamp * 1000) : new Date();

    // 1. Quality dev-launch alert check (blocks known mass deployers)
    if (tx.type === 'CREATE' || /pump/i.test(tx.source || '') && tx.type === 'TOKEN_MINT') {
      if (this.blacklistByAddress.has(feePayer)) return;
      const wallet = this.walletsByAddress.get(feePayer);
      if (wallet && wallet.tier !== 'CAUTION_WATCH') {
        const mint = tokenTransfers[0]?.mint || tx?.events?.mint?.mint || '';
        if (mint && !IGNORED_MINTS.has(mint)) {
          await this.sendTelegram(
            `🚀 QUALITY LAUNCH WATCH\n` +
            `Creator: ${wallet.name}${wallet.x_handle ? ` (@${wallet.x_handle})` : ''}\n` +
            `Tier: ${wallet.tier}\n` +
            `CA: \`${mint}\`\n` +
            `Solscan: https://solscan.io/token/${mint}\n` +
            `DexScreener: https://dexscreener.com/solana/${mint}\n` +
            `Read-only alert — DYOR before any action.`
          );
        }
      }
      return;
    }

    // 2. Tracked wallet buy detection
    for (const transfer of tokenTransfers) {
      const to = transfer.toUserAccount || '';
      const mint = transfer.mint || '';
      const amount = Number(transfer.tokenAmount || 0);
      if (!this.walletsByAddress.has(to)) continue;
      if (!mint || IGNORED_MINTS.has(mint) || amount <= 0) continue;

      // Estimate SOL spent from native transfers leaving the buyer
      let solSpent = 0;
      for (const nt of nativeTransfers) {
        if (nt.fromUserAccount === to && nt.toUserAccount !== to) {
          solSpent += Number(nt.amount || 0) / 1e9;
        }
      }
      if (solSpent > 0 && solSpent < this.minSolBuy) continue;

      const wallet = this.walletsByAddress.get(to);
      const [insertRes] = await this.pool.query(
        `INSERT IGNORE INTO wallet_buys
         (signature, wallet_address, wallet_name, mint, symbol, sol_amount, token_amount, tx_type, bought_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          signature,
          to,
          wallet.name,
          mint,
          transfer.symbol || '',
          Number(solSpent.toFixed(6)),
          amount,
          tx.type || 'SWAP',
          boughtAt,
        ]
      );

      if (insertRes.affectedRows === 0) continue; // duplicate tx

      // Check 30-min multi-wallet confluence
      const [confRows] = await this.pool.query(
        `SELECT DISTINCT wallet_name, wallet_address
         FROM wallet_buys
         WHERE mint = ? AND bought_at >= DATE_SUB(?, INTERVAL ? MINUTE)`,
        [mint, boughtAt, CONFLUENCE_WINDOW_MIN]
      );

      const isConfluence = confRows.length >= 2;
      const names = confRows.map((r) => r.wallet_name).join(', ');
      const header = isConfluence
        ? `🔥 CONFLUENCE BUY (${confRows.length} Wallets in ${CONFLUENCE_WINDOW_MIN}m)`
        : `👀 TRACKED WALLET BUY`;

      const tierTag = wallet.tier === 'CAUTION_WATCH' ? ' ⚠️ CAUTION' : '';
      const solLine = solSpent > 0 ? `${solSpent.toFixed(2)} SOL` : 'Swap detected';

      await this.sendTelegram(
        `${header}\n` +
        `Trader: ${wallet.name}${wallet.x_handle ? ` (@${wallet.x_handle})` : ''}${tierTag}\n` +
        `Size: ${solLine}\n` +
        `CA: \`${mint}\`\n` +
        (isConfluence ? `Buyers: ${names}\n` : '') +
        `DexScreener: https://dexscreener.com/solana/${mint}\n` +
        `Solscan: https://solscan.io/tx/${signature}`
      );
      break; // one alert per tx per wallet buy
    }
  }

  /**
   * Optional Telegram command handler.
   * Returns a string response if the message matches a tracker command, else null.
   */
  async handleTelegramCommand(text) {
    const trimmed = (text || '').trim();
    const [cmd, ...args] = trimmed.split(/\s+/);
    const lower = (cmd || '').toLowerCase();

    if (lower === '/wallets') {
      const [rows] = await this.pool.query(
        `SELECT tier, COUNT(*) AS cnt FROM tracked_wallets WHERE status='ACTIVE' GROUP BY tier`
      );
      const lines = rows.map((r) => `• ${r.tier}: ${r.cnt}`).join('\n');
      return (
        `📒 *Tracked Solana Wallets*\n` +
        `Total Active: *${this.walletsByAddress.size}*\n` +
        `${lines}\n` +
        `Blacklisted Deployers: *${this.blacklistByAddress.size}*\n\n` +
        `Add new: \`/addwallet <address> <name> [TIER1_CORE|WHALE_EXTRA]\``
      );
    }

    if (lower === '/addwallet') {
      const [address, name, tierRaw] = args;
      if (!address || !name || !BASE58_RE.test(address)) {
        return 'Usage: `/addwallet <SolanaAddress> <Name> [TIER1_CORE|WHALE_EXTRA|CAUTION_WATCH]`';
      }
      if (this.blacklistByAddress.has(address)) {
        return `🚫 Blocked: \`${address}\` is on the mass-deployer blacklist.`;
      }
      const allowed = new Set(['TIER1_CORE', 'WHALE_EXTRA', 'CAUTION_WATCH']);
      const tier = allowed.has((tierRaw || '').toUpperCase())
        ? tierRaw.toUpperCase()
        : 'WHALE_EXTRA';

      await this.pool.query(
        `INSERT INTO tracked_wallets (address, name, tier, status)
         VALUES (?, ?, ?, 'ACTIVE')
         ON DUPLICATE KEY UPDATE name=VALUES(name), tier=VALUES(tier), status='ACTIVE'`,
        [address, name, tier]
      );
      await this.reloadCache();
      return `✅ Saved *${name}* (${tier})\n\`${address}\`\nTotal active: *${this.walletsByAddress.size}*`;
    }

    if (lower === '/holders') {
      const ca = args[0];
      if (!ca || !BASE58_RE.test(ca)) {
        return 'Usage: `/holders <TokenCA>`';
      }
      const [rows] = await this.pool.query(
        `SELECT wallet_name, wallet_address, COUNT(*) AS buys, SUM(sol_amount) AS total_sol,
                MIN(bought_at) AS first_buy
         FROM wallet_buys WHERE mint = ?
         GROUP BY wallet_address, wallet_name
         ORDER BY first_buy ASC`,
        [ca]
      );
      if (!rows.length) {
        return `No tracked wallet buys recorded yet for \`${ca}\`.`;
      }
      const body = rows
        .map((r) => `• *${r.wallet_name}* — ${r.buys}x (${Number(r.total_sol || 0).toFixed(2)} SOL)`)
        .join('\n');
      return `🔎 *Tracked Buyers for* \`${ca}\`\n${body}`;
    }

    if (lower === '/blacklist') {
      const [rows] = await this.pool.query(
        `SELECT label, address, reason FROM deployer_blacklist ORDER BY label ASC`
      );
      const body = rows
        .map((r) => `• *${r.label}*: \`${r.address.slice(0, 6)}...${r.address.slice(-4)}\` — ${r.reason}`)
        .join('\n');
      return `🚫 *Blocked Mass Deployers (${rows.length})*\n${body}`;
    }

    if (lower === '/scorecard') {
      return await this.build15DayScorecard();
    }

    return null;
  }

  /**
   * 15-day performance scorecard:
   * - WIN: peak_mcap >= 2x entry_mcap (or outcome='WIN_2X')
   * - RUG: outcome='RUG'
   * - Flags wallets with >=5 scored buys: KEEP (>=50% WR), WATCH (30-49%), PRUNE (<30% or >=3 rugs)
   */
  async build15DayScorecard() {
    const [rows] = await this.pool.query(`
      SELECT
        wallet_name,
        COUNT(*) AS total_buys,
        SUM(CASE WHEN outcome = 'WIN_2X' OR (entry_mcap_usd > 0 AND peak_mcap_usd >= entry_mcap_usd * 2) THEN 1 ELSE 0 END) AS wins_2x,
        SUM(CASE WHEN outcome = 'RUG' THEN 1 ELSE 0 END) AS rugs,
        SUM(CASE WHEN outcome != 'OPEN' THEN 1 ELSE 0 END) AS scored
      FROM wallet_buys
      WHERE bought_at >= DATE_SUB(NOW(), INTERVAL 15 DAY)
      GROUP BY wallet_address, wallet_name
      ORDER BY wins_2x DESC, total_buys DESC
      LIMIT 20
    `);

    if (!rows.length) {
      return '📊 *15-Day Scorecard*\nNo wallet buys logged in the last 15 days yet. Once Helius webhook sends buys, stats appear here automatically.';
    }

    const lines = rows.map((r) => {
      const scored = Number(r.scored || 0);
      const wins = Number(r.wins_2x || 0);
      const rugs = Number(r.rugs || 0);
      const wr = scored > 0 ? Math.round((wins / scored) * 100) : null;
      let verdict = 'LEARNING';
      if (scored >= 5) {
        if (rugs >= 3 || wr < 30) verdict = 'PRUNE';
        else if (wr >= 50) verdict = 'KEEP';
        else verdict = 'WATCH';
      }
      const wrStr = wr === null ? 'n/a' : `${wr}%`;
      return `• *${r.wallet_name}*: ${r.total_buys} buys | 2x+: ${wins} (${wrStr}) | rugs: ${rugs} → *${verdict}*`;
    });

    return `📊 *15-Day Wallet Scorecard*\n${lines.join('\n')}`;
  }

  /**
   * Utility for marking outcomes from a price checker job or manual review.
   */
  async updateBuyOutcome(signature, { entryMcapUsd, peakMcapUsd, outcome }) {
    await this.pool.query(
      `UPDATE wallet_buys
       SET entry_mcap_usd = COALESCE(?, entry_mcap_usd),
           peak_mcap_usd = COALESCE(?, peak_mcap_usd),
           outcome = COALESCE(?, outcome)
       WHERE signature = ?`,
      [entryMcapUsd ?? null, peakMcapUsd ?? null, outcome ?? null, signature]
    );
  }
}

module.exports = { WalletTracker, IGNORED_MINTS, BASE58_RE };

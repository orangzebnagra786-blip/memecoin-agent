// Read-only live Pump.fun bonding-curve token feed via PumpPortal WebSocket.
// Requires Node.js 22+ native WebSocket (Railway runs node@26.x). Zero extra npm packages.

const db = require("../config/db");
const { sendTelegram, formatNum } = require("./telegram");
const { checkRug } = require("./rugcheck");
const { analyzeHolder } = require("./holderAnalyzer");
const { getPairData } = require("./pairLookup");

const WS_URL = process.env.PUMPPORTAL_WS_URL || "wss://pumpportal.fun/api/data";
const WHALE_MIN_SOL = Number(process.env.PUMP_WHALE_MIN_SOL || 3);
const AUTO_LEARN_WHALE_SOL = Number(process.env.AUTO_LEARN_WHALE_SOL || 10);
const MAX_TRACKED_WALLETS = Number(process.env.MAX_TRACKED_WALLETS || 50);
const MAX_TOP_HOLDER_PCT = Number(process.env.MAX_TOP_HOLDER_PCT || 20);
const MAX_CACHED_MINTS = 150;
const MAX_MIGRATIONS = 100;
const MAX_TRACKED_TRADES = 40;
const MINT_TTL_MS = 30 * 60 * 1000;
const MIGRATION_TTL_MS = 6 * 60 * 60 * 1000;
const TRADE_WINDOW_MS = 60 * 60 * 1000;
const WHALE_ALERT_COOLDOWN_MS = 60 * 1000;

const recentMints = new Map();
const recentMigrations = new Map();
const tokenTradeStats = new Map();
const trackedTradeMints = new Set();
const trackedWallets = new Set();
const whaleAlertCooldowns = new Map();
const pendingAutoLearn = new Set();

let ws = null;
let started = false;
let reconnectDelayMs = 5000;
let stats = {
  connected: false,
  reconnects: 0,
  received: 0,
  migrations: 0,
  trades: 0,
  whaleAlerts: 0,
  autoLearnedWhales: 0,
  lastSeenAt: null,
};

function pruneExpired() {
  const now = Date.now();

  for (const [mint, item] of recentMints.entries()) {
    if (now - item.seenAt > MINT_TTL_MS) {
      recentMints.delete(mint);
    }
  }
  while (recentMints.size > MAX_CACHED_MINTS) {
    const oldest = recentMints.keys().next().value;
    recentMints.delete(oldest);
  }

  for (const [mint, item] of recentMigrations.entries()) {
    if (now - item.seenAt > MIGRATION_TTL_MS) {
      recentMigrations.delete(mint);
    }
  }
  while (recentMigrations.size > MAX_MIGRATIONS) {
    const oldest = recentMigrations.keys().next().value;
    recentMigrations.delete(oldest);
  }

  for (const [mint, item] of tokenTradeStats.entries()) {
    if (now - item.lastTradeAt > TRADE_WINDOW_MS) {
      tokenTradeStats.delete(mint);
      trackedTradeMints.delete(mint);
    }
  }

  for (const [key, ts] of whaleAlertCooldowns.entries()) {
    if (now - ts > WHALE_ALERT_COOLDOWN_MS * 2) {
      whaleAlertCooldowns.delete(key);
    }
  }
}

function sendWs(payload) {
  if (!ws || ws.readyState !== 1) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch (err) {
    console.error("PumpPortal WS send error:", err.message);
    return false;
  }
}

function subscribeTokenTrade(mint) {
  if (!mint || trackedTradeMints.has(mint)) return;
  if (trackedTradeMints.size >= MAX_TRACKED_TRADES) {
    const oldest = trackedTradeMints.values().next().value;
    if (oldest) {
      trackedTradeMints.delete(oldest);
      sendWs({ method: "unsubscribeTokenTrade", keys: [oldest] });
    }
  }
  trackedTradeMints.add(mint);
  sendWs({ method: "subscribeTokenTrade", keys: [mint] });
}

function subscribeAccountTrade(wallets) {
  const list = Array.isArray(wallets) ? wallets.filter(Boolean) : [wallets].filter(Boolean);
  if (!list.length) return;
  sendWs({ method: "subscribeAccountTrade", keys: list });
}

async function loadTrackedWallets() {
  const envWallets = String(process.env.TRACKED_WHALES || "")
    .split(",")
    .map((w) => w.trim())
    .filter(Boolean);

  for (const w of envWallets) {
    if (trackedWallets.size >= MAX_TRACKED_WALLETS) break;
    trackedWallets.add(w);
  }

  try {
    const [rows] = await db.promise().query(
      "SELECT wallet_address FROM smart_wallets ORDER BY id DESC LIMIT ?",
      [MAX_TRACKED_WALLETS]
    );
    if (Array.isArray(rows)) {
      for (const row of rows) {
        const addr = String(row.wallet_address || row.address || "").trim();
        if (!addr) continue;
        if (trackedWallets.size >= MAX_TRACKED_WALLETS) break;
        trackedWallets.add(addr);
      }
    }
  } catch (err) {
    console.warn("loadTrackedWallets DB warning:", err.message);
  }

  if (trackedWallets.size > 0) {
    subscribeAccountTrade(Array.from(trackedWallets));
    console.log(`🐋 Subscribed to ${trackedWallets.size} tracked whale wallet(s)`);
  }
}

function extractSolAmount(data) {
  const direct = Number(data.solAmount ?? data.sol_amount ?? 0);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const fallback = Number(data.amountSol ?? data.amount_sol ?? 0);
  return Number.isFinite(fallback) && fallback > 0 ? fallback : 0;
}

function shortAddr(addr) {
  const s = String(addr || "");
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

async function runSafetyCheckForWhaleBuy(mint) {
  const result = {
    verdict: "UNVERIFIED",
    isRisk: false,
    rugLabel: "UNVERIFIED",
    rugScore: null,
    topHolderPct: null,
    liquidityUsd: null,
    priceUsd: null,
    marketCap: null,
    symbol: "",
    name: "",
  };

  const [rugRes, holderRes, pairRes] = await Promise.allSettled([
    checkRug(mint),
    analyzeHolder(mint),
    getPairData(mint, "solana"),
  ]);

  let checksCompleted = 0;

  if (rugRes.status === "fulfilled" && rugRes.value) {
    checksCompleted += 1;
    const rug = rugRes.value;
    const rawRisk = String(rug.riskLevel || rug.label || rug.status || "").toUpperCase();
    result.rugScore = rug.score ?? rug.riskScore ?? null;
    if (
      rawRisk.includes("DANGER") ||
      rawRisk.includes("HIGH") ||
      rawRisk.includes("RISK") ||
      rug.isRug === true ||
      rug.rugged === true
    ) {
      result.rugLabel = "RISK";
      result.isRisk = true;
    } else if (rawRisk) {
      result.rugLabel = rawRisk;
    } else {
      result.rugLabel = "OK";
    }
  }

  if (holderRes.status === "fulfilled" && holderRes.value) {
    checksCompleted += 1;
    const h = holderRes.value;
    const pct = Number(h.topHolderPct ?? h.top1Pct ?? h.largestHolderPct ?? h.top10Pct);
    if (Number.isFinite(pct) && pct >= 0) {
      result.topHolderPct = pct;
      if (pct > MAX_TOP_HOLDER_PCT) {
        result.isRisk = true;
      }
    }
  }

  if (pairRes.status === "fulfilled" && pairRes.value) {
    checksCompleted += 1;
    const p = pairRes.value;
    result.liquidityUsd = Number(p.liquidityUsd ?? p.liquidity?.usd ?? 0) || null;
    result.priceUsd = p.priceUsd ?? null;
    result.marketCap = Number(p.marketCap ?? p.fdv ?? 0) || null;
    result.symbol = String(p.baseToken?.symbol || p.symbol || "").trim();
    result.name = String(p.baseToken?.name || p.name || "").trim();
  }

  if (result.isRisk) {
    result.verdict = "HIGH RISK";
  } else if (checksCompleted > 0) {
    result.verdict = "PASSED SAFETY CHECK";
  } else {
    result.verdict = "UNVERIFIED";
  }

  return result;
}

async function handleAutoLearnWhale(wallet, mint, solAmount, symbol) {
  if (!wallet || !mint) return;
  if (trackedWallets.has(wallet) || pendingAutoLearn.has(wallet)) return;
  if (trackedWallets.size >= MAX_TRACKED_WALLETS) return;

  pendingAutoLearn.add(wallet);
  try {
    const safety = await runSafetyCheckForWhaleBuy(mint);
    const holderOk = safety.topHolderPct === null || safety.topHolderPct <= MAX_TOP_HOLDER_PCT;
    const nonRisk = safety.verdict !== "HIGH RISK" && safety.rugLabel !== "RISK";

    if (!nonRisk || !holderOk) {
      return;
    }

    trackedWallets.add(wallet);
    subscribeAccountTrade(wallet);
    stats.autoLearnedWhales += 1;

    try {
      await db.promise().query(
        "INSERT IGNORE INTO smart_wallets (wallet_address, source, notes) VALUES (?, ?, ?)",
        [wallet, "pumpfun_auto", `Auto-learned on ${solAmount.toFixed(2)} SOL buy of ${symbol || mint}`]
      );
    } catch (err) {
      console.warn("auto-learn smart_wallets insert warning:", err.message);
    }

    const tokenLabel = safety.symbol || symbol || shortAddr(mint);
    const liqText = safety.liquidityUsd ? `$${formatNum(safety.liquidityUsd)}` : "N/A";
    const topText = safety.topHolderPct !== null ? `${safety.topHolderPct.toFixed(1)}%` : "N/A";
    const msg =
      `🧠 *NEW WHALE AUTO-DETECTED & TRACKED*\n\n` +
      `Wallet: \`${wallet}\`\n` +
      `Token: *${tokenLabel}* (\`${mint}\`)\n` +
      `Buy Size: *${solAmount.toFixed(2)} SOL*\n` +
      `Verdict: *${safety.verdict}*\n` +
      `RugCheck: ${safety.rugLabel}${safety.rugScore !== null ? ` (${safety.rugScore})` : ""}\n` +
      `Top Holder: ${topText}\n` +
      `Liquidity: ${liqText}`;

    await sendTelegram(msg);
  } catch (err) {
    console.warn("handleAutoLearnWhale error:", err.message);
  } finally {
    pendingAutoLearn.delete(wallet);
  }
}

async function handleTrackedWhaleAlert(wallet, action, mint, solAmount, symbol) {
  const cooldownKey = `${wallet}:${mint}:${action}`;
  const now = Date.now();
  const lastAlert = whaleAlertCooldowns.get(cooldownKey) || 0;
  if (now - lastAlert < WHALE_ALERT_COOLDOWN_MS) return;

  whaleAlertCooldowns.set(cooldownKey, now);
  stats.whaleAlerts += 1;

  try {
    if (action === "SELL") {
      const msg =
        `🚨 *TRACKED WHALE SELL*\n\n` +
        `Wallet: \`${shortAddr(wallet)}\` (\`${wallet}\`)\n` +
        `Token: *${symbol || shortAddr(mint)}* (\`${mint}\`)\n` +
        `Sold: *${solAmount.toFixed(2)} SOL*`;
      await sendTelegram(msg);
      return;
    }

    const safety = await runSafetyCheckForWhaleBuy(mint);
    const tokenLabel = safety.symbol || symbol || shortAddr(mint);
    const liqText = safety.liquidityUsd ? `$${formatNum(safety.liquidityUsd)}` : "N/A";
    const topText = safety.topHolderPct !== null ? `${safety.topHolderPct.toFixed(1)}%` : "N/A";
    const msg =
      `🐋 *TRACKED WHALE BUY*\n\n` +
      `Wallet: \`${shortAddr(wallet)}\` (\`${wallet}\`)\n` +
      `Token: *${tokenLabel}* (\`${mint}\`)\n` +
      `Bought: *${solAmount.toFixed(2)} SOL*\n` +
      `Verdict: *${safety.verdict}*\n` +
      `RugCheck: ${safety.rugLabel}${safety.rugScore !== null ? ` (${safety.rugScore})` : ""}\n` +
      `Top Holder: ${topText}\n` +
      `Liquidity: ${liqText}`;
    await sendTelegram(msg);
  } catch (err) {
    console.warn("handleTrackedWhaleAlert error:", err.message);
  }
}

function connect() {
  if (typeof WebSocket === "undefined") {
    console.warn("PumpPortal WS skipped: native WebSocket not available on this Node version.");
    return;
  }

  try {
    ws = new WebSocket(WS_URL);
  } catch (err) {
    console.error("PumpPortal WS init error:", err.message);
    scheduleReconnect();
    return;
  }

  ws.addEventListener("open", () => {
    stats.connected = true;
    reconnectDelayMs = 5000;
    console.log("🟢 Pump.fun Bonding-Curve WS Connected");
    sendWs({ method: "subscribeNewToken" });
    sendWs({ method: "subscribeMigration" });
    loadTrackedWallets().catch((err) => {
      console.warn("loadTrackedWallets error:", err.message);
    });
  });

  ws.addEventListener("message", (event) => {
    try {
      const data = JSON.parse(String(event.data || ""));
      if (!data || !data.mint) return;

      const mint = String(data.mint).trim();
      if (!mint) return;

      const txType = String(data.txType || "").toLowerCase();
      const now = Date.now();
      const cached = recentMints.get(mint) || recentMigrations.get(mint);
      const symbol = String(data.symbol || cached?.symbol || "").trim();
      const name = String(data.name || cached?.name || "").trim();

      if (txType === "create") {
        recentMints.set(mint, {
          tokenAddress: mint,
          chainId: "solana",
          symbol,
          name,
          traderPublicKey: String(data.traderPublicKey || "").trim(),
          marketCapSol: Number(data.marketCapSol || 0),
          vSolInBondingCurve: Number(data.vSolInBondingCurve || 0),
          source: "pumpfun_ws",
          seenAt: now,
          links: [],
        });

        stats.received += 1;
        stats.lastSeenAt = new Date().toISOString();
        pruneExpired();
        return;
      }

      if (txType === "migrate" || Boolean(data.pool)) {
        recentMigrations.set(mint, {
          tokenAddress: mint,
          chainId: "solana",
          symbol,
          name,
          pool: String(data.pool || "").trim(),
          signature: String(data.signature || "").trim(),
          marketCapSol: Number(data.marketCapSol || cached?.marketCapSol || 0),
          source: "pumpfun_migration",
          seenAt: now,
          migratedAt: new Date(now).toISOString(),
          links: [],
        });

        stats.migrations += 1;
        stats.lastSeenAt = new Date().toISOString();
        subscribeTokenTrade(mint);
        pruneExpired();
        return;
      }

      if (txType === "buy" || txType === "sell") {
        const wallet = String(data.traderPublicKey || "").trim();
        const solAmount = extractSolAmount(data);
        stats.trades += 1;
        stats.lastSeenAt = new Date().toISOString();

        if (txType === "buy") {
          let entry = tokenTradeStats.get(mint);
          if (!entry) {
            entry = {
              tokenAddress: mint,
              symbol,
              name,
              buyCount: 0,
              totalBuySol: 0,
              buyers: new Set(),
              largestBuySol: 0,
              whaleBuyCount: 0,
              whaleBuyers: new Set(),
              firstTradeAt: now,
              lastTradeAt: now,
            };
            tokenTradeStats.set(mint, entry);
          }

          entry.buyCount += 1;
          entry.totalBuySol += solAmount;
          if (wallet) entry.buyers.add(wallet);
          if (solAmount > entry.largestBuySol) entry.largestBuySol = solAmount;
          if (solAmount >= WHALE_MIN_SOL) {
            entry.whaleBuyCount += 1;
            if (wallet) entry.whaleBuyers.add(wallet);
          }
          if (symbol && !entry.symbol) entry.symbol = symbol;
          if (name && !entry.name) entry.name = name;
          entry.lastTradeAt = now;

          if (wallet && trackedWallets.has(wallet)) {
            handleTrackedWhaleAlert(wallet, "BUY", mint, solAmount, symbol);
          } else if (wallet && solAmount >= AUTO_LEARN_WHALE_SOL) {
            handleAutoLearnWhale(wallet, mint, solAmount, symbol);
          }
        } else if (txType === "sell") {
          if (wallet && trackedWallets.has(wallet)) {
            handleTrackedWhaleAlert(wallet, "SELL", mint, solAmount, symbol);
          }
        }

        pruneExpired();
      }
    } catch {
      // Ignore malformed/ack messages cleanly
    }
  });

  ws.addEventListener("close", () => {
    stats.connected = false;
    trackedTradeMints.clear();
    scheduleReconnect();
  });

  ws.addEventListener("error", () => {
    stats.connected = false;
  });
}

function scheduleReconnect() {
  stats.reconnects += 1;
  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
  setTimeout(connect, delay);
}

function startPumpfunFeed() {
  if (started) return;
  if (String(process.env.PUMPFUN_FEED_ENABLED || "true").toLowerCase() === "false") {
    console.log("Pump.fun WS disabled via PUMPFUN_FEED_ENABLED=false");
    return;
  }
  started = true;
  connect();
}

function getRecentMigrations(limit = 25) {
  pruneExpired();
  return Array.from(recentMigrations.values())
    .sort((a, b) => b.seenAt - a.seenAt)
    .slice(0, limit);
}

function getRecentPumpfunTokens(limit = 25) {
  pruneExpired();
  const migrated = Array.from(recentMigrations.values()).sort((a, b) => b.seenAt - a.seenAt);
  const migratedSet = new Set(migrated.map((item) => item.tokenAddress));
  const fresh = Array.from(recentMints.values())
    .filter((item) => !migratedSet.has(item.tokenAddress))
    .sort((a, b) => b.seenAt - a.seenAt);
  return [...migrated, ...fresh].slice(0, limit);
}

function getTopPumpfunBought(limit = 20) {
  pruneExpired();
  return Array.from(tokenTradeStats.values())
    .sort((a, b) => {
      if (b.whaleBuyCount !== a.whaleBuyCount) return b.whaleBuyCount - a.whaleBuyCount;
      return b.totalBuySol - a.totalBuySol;
    })
    .slice(0, limit)
    .map((entry) => ({
      tokenAddress: entry.tokenAddress,
      symbol: entry.symbol,
      name: entry.name,
      buyCount: entry.buyCount,
      totalBuySol: Number(entry.totalBuySol.toFixed(4)),
      uniqueBuyers: entry.buyers.size,
      largestBuySol: Number(entry.largestBuySol.toFixed(4)),
      whaleBuyCount: entry.whaleBuyCount,
      uniqueWhaleBuyers: entry.whaleBuyers.size,
      lastTradeAt: new Date(entry.lastTradeAt).toISOString(),
    }));
}

function getPumpfunStats() {
  pruneExpired();
  return {
    ...stats,
    cachedMints: recentMints.size,
    cachedMigrations: recentMigrations.size,
    activeTradeMints: trackedTradeMints.size,
    trackedWallets: trackedWallets.size,
    tokenTradeStatsCount: tokenTradeStats.size,
  };
}

module.exports = {
  startPumpfunFeed,
  getRecentPumpfunTokens,
  getRecentMigrations,
  getTopPumpfunBought,
  getPumpfunStats,
};

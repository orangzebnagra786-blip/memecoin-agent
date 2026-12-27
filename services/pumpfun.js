// Read-only live Pump.fun bonding-curve token feed via PumpPortal WebSocket.
// Requires Node.js 22+ native WebSocket (Railway runs node@26.x). Zero extra npm packages.

const WS_URL = process.env.PUMPPORTAL_WS_URL || "wss://pumpportal.fun/api/data";
const MAX_CACHED_MINTS = 150;
const MINT_TTL_MS = 30 * 60 * 1000;

const recentMints = new Map();
let ws = null;
let started = false;
let reconnectDelayMs = 5000;
let stats = {
  connected: false,
  reconnects: 0,
  received: 0,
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
    try {
      ws.send(JSON.stringify({ method: "subscribeNewToken" }));
    } catch (err) {
      console.error("PumpPortal subscribe error:", err.message);
    }
  });

  ws.addEventListener("message", (event) => {
    try {
      const data = JSON.parse(String(event.data || ""));
      if (!data || !data.mint || data.txType !== "create") return;

      const mint = String(data.mint).trim();
      if (!mint) return;

      recentMints.set(mint, {
        tokenAddress: mint,
        chainId: "solana",
        symbol: String(data.symbol || "").trim(),
        name: String(data.name || "").trim(),
        traderPublicKey: String(data.traderPublicKey || "").trim(),
        marketCapSol: Number(data.marketCapSol || 0),
        vSolInBondingCurve: Number(data.vSolInBondingCurve || 0),
        source: "pumpfun_ws",
        seenAt: Date.now(),
        links: [],
      });

      stats.received += 1;
      stats.lastSeenAt = new Date().toISOString();
      pruneExpired();
    } catch {
      // Ignore malformed/ack messages cleanly
    }
  });

  ws.addEventListener("close", () => {
    stats.connected = false;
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

function getRecentPumpfunTokens(limit = 25) {
  pruneExpired();
  return Array.from(recentMints.values())
    .sort((a, b) => b.seenAt - a.seenAt)
    .slice(0, limit);
}

function getPumpfunStats() {
  pruneExpired();
  return {
    ...stats,
    cachedMints: recentMints.size,
  };
}

module.exports = {
  startPumpfunFeed,
  getRecentPumpfunTokens,
  getPumpfunStats,
};
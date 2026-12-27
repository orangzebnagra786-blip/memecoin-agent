const TelegramBot = require("node-telegram-bot-api");
const db = require("./config/db");
const axios = require("axios");
const { getTopPumpfunBought, getRecentMigrations, getPumpfunStats } = require("./services/pumpfun");
const { generateMemeIdeasReport, startIdeaAutoDigest } = require("./services/Ideahunter");

const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, {
  polling: true,
});

// Helper kecil biar gain ada tanda + / - otomatis
const fmtPct = (val) => {
  const num = Number(val || 0);
  const sign = num >= 0 ? "+" : "";
  return `${sign}${num.toFixed(2)}%`;
};

const fmtUsd = (val) => `$${Number(val || 0).toLocaleString()}`;

const escapeHtml = (str) =>
  String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const isAllowedChat = (chatId) => {
  const allowed = (process.env.TELEGRAM_CHAT_ID || "").trim();
  return !allowed || String(chatId) === allowed;
};

bot.onText(/\/stats/, async (msg) => {
  try {
    const chatId = msg.chat.id;

    const [portfolio] = await db.promise().query(`
      SELECT
        *,
        ROUND(((current_mcap - entry_mcap) / entry_mcap) * 100, 2) AS gain_percent,
        ROUND(((ath_mcap - entry_mcap) / entry_mcap) * 100, 2) AS ath_gain
      FROM portfolio
      WHERE signal_type = 'BUY'
    `);

    const totalCalls = portfolio.length;
    const winners = portfolio.filter((t) => Number(t.ath_gain) >= 100).length;
    const winRate =
      totalCalls > 0 ? ((winners / totalCalls) * 100).toFixed(2) : "0.00";

    const bestCurrent = [...portfolio].sort(
      (a, b) => Number(b.gain_percent) - Number(a.gain_percent),
    )[0];

    const bestATH = [...portfolio].sort(
      (a, b) => Number(b.ath_gain) - Number(a.ath_gain),
    )[0];

    const message = `🏆 *DENZZ AI AGENT REPORT*
_Real-time Memecoin Intelligence_

┏━━━━━━━━━━━━━━┓
┃   📊 *PERFORMANCE*   ┃
┗━━━━━━━━━━━━━━┛

🚀 *Total Calls:* \`${totalCalls}\`
🏅 *Winners (ATH ≥ 100%):* \`${winners}\`
📈 *Win Rate:* \`${winRate}%\`

┏━━━━━━━━━━━━━━┓
┃   🔥 *TOP MOVERS*   ┃
┗━━━━━━━━━━━━━━┛

🥇 *Best Current Gain*
\`${bestCurrent?.symbol || "-"}\` → *${fmtPct(bestCurrent?.gain_percent)}*

👑 *Best ATH Gain*
\`${bestATH?.symbol || "-"}\` → *${fmtPct(bestATH?.ath_gain)}*

━━━━━━━━━━━━━━
🤖 *Denzz AI Agent*
_Powered by on-chain signal tracking_`;

    await bot.sendMessage(chatId, message, { parse_mode: "Markdown" });
  } catch (err) {
    console.error(err);
    await bot.sendMessage(
      msg.chat.id,
      "❌ Gagal memuat statistik. Coba lagi nanti.",
    );
  }
});

bot.onText(/\/top/, async (msg) => {
  try {
    const chatId = msg.chat.id;

    const [tokens] = await db.promise().query(`
      SELECT
        symbol,
        ROUND(((ath_mcap - entry_mcap) / entry_mcap) * 100, 2) AS ath_gain
      FROM portfolio
      WHERE signal_type = 'BUY'
      ORDER BY ath_gain DESC
      LIMIT 10
    `);

    if (!tokens.length) {
      return bot.sendMessage(chatId, "❌ Belum ada data yang tersedia.");
    }

    const medals = ["🥇", "🥈", "🥉"];

    let text = `🏆 *DENZZ HALL OF FAME*
_Top 10 Performing Calls_

━━━━━━━━━━━━━━
`;

    tokens.forEach((token, index) => {
      const rank = index < 3 ? medals[index] : `▫ #${index + 1}`;
      text += `\n${rank}  *${token.symbol}*  →  *${fmtPct(token.ath_gain)}*`;
    });

    text += `

━━━━━━━━━━━━━━
🤖 *Denzz AI Agent*
_Real-time Memecoin Intelligence_`;

    await bot.sendMessage(chatId, text, { parse_mode: "Markdown" });
  } catch (err) {
    console.error(err);
    await bot.sendMessage(
      msg.chat.id,
      "❌ Gagal memuat leaderboard. Coba lagi nanti.",
    );
  }
});

bot.onText(/\/token (.+)/, async (msg, match) => {
  try {
    const chatId = msg.chat.id;
    const keyword = match[1].trim();

    const [rows] = await db.promise().query(
      `
      SELECT
        *,
        ROUND(((current_mcap - entry_mcap) / entry_mcap) * 100, 2) AS gain_percent,
        ROUND(((ath_mcap - entry_mcap) / entry_mcap) * 100, 2) AS ath_gain
      FROM portfolio
      WHERE symbol = ? OR token_address = ?
      LIMIT 1
    `,
      [keyword, keyword],
    );

    if (!rows.length) {
      return bot.sendMessage(
        chatId,
        "❌ Token tidak ditemukan. Coba cek simbol atau contract address-nya lagi.",
      );
    }

    const token = rows[0];

    // Hitung umur sejak dipanggil
    const createdAt = new Date(token.created_at);
    const now = new Date();
    const diffMs = now - createdAt;
    const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    const hours = Math.floor(diffMs / (1000 * 60 * 60));

    let ageText = "";
    if (days > 0) {
      ageText = `${days} Day${days > 1 ? "s" : ""} Ago`;
    } else if (hours > 0) {
      ageText = `${hours} Hour${hours > 1 ? "s" : ""} Ago`;
    } else {
      ageText = "Just Now";
    }

    // Indikator arah gain
    const gainEmoji = Number(token.gain_percent) >= 0 ? "🟢" : "🔴";
    const athEmoji = Number(token.ath_gain) >= 100 ? "🌟" : "🏆";

    const text = `🚀 *${token.symbol}*
_Token Performance Report_

━━━━━━━━━━━━━━
📋 *Contract Address*
\`${token.token_address}\`

━━━━━━━━━━━━━━
🏦 *Entry MCAP*
${fmtUsd(token.entry_mcap)}

📈 *Current MCAP*
${fmtUsd(token.current_mcap)}

👑 *ATH MCAP*
${fmtUsd(token.ath_mcap)}

━━━━━━━━━━━━━━
${gainEmoji} *Current Gain*
*${fmtPct(token.gain_percent)}*

${athEmoji} *ATH Gain*
*${fmtPct(token.ath_gain)}*

━━━━━━━━━━━━━━
⏰ *Called*
${ageText}

━━━━━━━━━━━━━━
🤖 *Denzz AI Agent*
_Real-time Memecoin Intelligence_`;

    await bot.sendMessage(chatId, text, { parse_mode: "Markdown" });
  } catch (err) {
    console.error(err);
    await bot.sendMessage(
      msg.chat.id,
      "❌ Gagal memuat data token. Coba lagi nanti.",
    );
  }
});

// --- /whales (Top Whale & Smart Wallet Activity) ---
bot.onText(/\/whales/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;

  try {
    const [rows] = await db.promise().query(`
      SELECT
        address,
        symbol,
        whale_count,
        smart_wallet_count,
        volume,
        liquidity,
        top_holder,
        rug_status,
        score,
        signal_type
      FROM tokens
      WHERE rug_status != 'RISK'
        AND (whale_count > 0 OR smart_wallet_count > 0 OR volume >= 50000)
      ORDER BY (whale_count * 10 + smart_wallet_count * 15) DESC, volume DESC
      LIMIT 10
    `);

    if (!rows.length) {
      return bot.sendMessage(
        chatId,
        "No high-activity whale coins found yet. Wait for the next scan cycle."
      );
    }

    const lines = rows.map((t, i) => {
      const sym = escapeHtml(t.symbol || "UNKNOWN");
      const addr = escapeHtml(t.address || "");
      const vol = fmtUsd(t.volume);
      const liq = fmtUsd(t.liquidity);
      return (
        `${i + 1}. <b>${sym}</b> (${escapeHtml(t.signal_type || "N/A")} · Score <b>${t.score}</b>)\n` +
        `   Whales: <b>${t.whale_count}</b> | Smart Wallets: <b>${t.smart_wallet_count}</b> | Top: <b>${t.top_holder}%</b>\n` +
        `   Vol: ${vol} | Liq: ${liq} | <code>${addr}</code>`
      );
    });

    await bot.sendMessage(
      chatId,
      `<b>🐋 Top Whale & Smart Wallet Activity</b>\n\n${lines.join("\n\n")}`,
      { parse_mode: "HTML", disable_web_page_preview: true }
    );
  } catch (err) {
    console.error("Whales /whales error:", err.message);
    await bot.sendMessage(chatId, "Could not load whale activity right now.");
  }
});
// --- /pumpwhales (Most-Bought & Biggest Live Whale Buys on Pump.fun) ---
bot.onText(/\/pumpwhales/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;

  const pStats = getPumpfunStats();
  const top = getTopPumpfunBought(10);

  if (!top.length) {
    return bot.sendMessage(
      chatId,
      `Pump.fun WS is ${pStats.connected ? "connected" : "reconnecting"} (migrations: ${pStats.cachedMigrations}, tracking: ${pStats.subscribedTradeMints}). Waiting for live trades...`
    );
  }

  const lines = top.map((t, i) => {
    const tag = t.migrated ? " [GRADUATED]" : "";
    return (
      `${i + 1}. <b>${escapeHtml(t.symbol)}</b>${tag}\n` +
      `   Inflow: <b>${t.totalBuySol} SOL</b> | Buys: <b>${t.buyCount}</b> | Unique Buyers: <b>${t.uniqueBuyers}</b>\n` +
      `   Whale Buys (≥${pStats.whaleMinSol} SOL): <b>${t.whaleBuyCount}</b> (${t.whaleBuyers} wallets) | Max: <b>${t.largestBuySol} SOL</b>\n` +
      `   <code>${escapeHtml(t.mint)}</code>`
    );
  });

  await bot.sendMessage(
    chatId,
    `<b>🔥 Pump.fun Live Most-Bought & Whale Buys</b>\n<i>Tracked wallets: ${pStats.trackedWalletsCount} | Auto-learned: ${pStats.autoLearnedWallets} | Migrations: ${pStats.migrations}</i>\n\n${lines.join("\n\n")}`,
    { parse_mode: "HTML", disable_web_page_preview: true }
  );
});

// --- /migrations (Latest Pump.fun Bonding-Curve Graduations) ---
bot.onText(/\/migrations/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;

  const list = getRecentMigrations(10);
  if (!list.length) {
    return bot.sendMessage(
      chatId,
      "No Pump.fun bonding-curve graduations captured yet since last restart. They will appear here automatically."
    );
  }

  const lines = list.map((m, i) => {
    const mins = Math.max(0, Math.round((Date.now() - m.migratedAt) / 60000));
    const sym = escapeHtml(m.symbol || m.tokenAddress.slice(0, 6));
    return `${i + 1}. <b>${sym}</b> (${mins}m ago · ${escapeHtml(m.pool)})\n   <code>${escapeHtml(m.tokenAddress)}</code>`;
  });

  await bot.sendMessage(
    chatId,
    `<b>🎓 Latest Pump.fun Graduated Coins</b>\n\n${lines.join("\n\n")}`,
    { parse_mode: "HTML", disable_web_page_preview: true }
  );
});


// --- /news (Google News Solana Memecoin + Crypto RSS Headlines) ---
const RSS_FEEDS = [
  {
    name: "Google News",
    url: "https://news.google.com/rss/search?q=solana+memecoin&hl=en-US&gl=US&ceid=US:en",
  },
  { name: "CoinDesk", url: "https://www.coindesk.com/arc/outboundfeeds/rss/" },
  { name: "Decrypt", url: "https://decrypt.co/feed" },
  { name: "Cointelegraph", url: "https://cointelegraph.com/rss" },
];

const decodeXml = (str) =>
  String(str || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

const extractRssItems = (xml, sourceName) => {
  const items = [];
  const blocks = String(xml || "").match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const block of blocks.slice(0, 4)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const title = decodeXml(titleMatch ? titleMatch[1] : "");
    const link = decodeXml(linkMatch ? linkMatch[1] : "");
    if (title) items.push({ source: sourceName, title: title.slice(0, 140), link });
  }
  return items;
};

bot.onText(/\/news/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;

  try {
    const results = await Promise.allSettled(
      RSS_FEEDS.map((feed) =>
        axios
          .get(feed.url, {
            timeout: 10000,
            headers: { "User-Agent": "Mozilla/5.0 (compatible; MemecoinAgent/1.0)" },
          })
          .then((res) => extractRssItems(res.data, feed.name))
      )
    );

    const seen = new Set();
    const headlines = [];
    for (const r of results) {
      if (r.status !== "fulfilled") continue;
      for (const item of r.value) {
        const key = item.title.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        headlines.push(item);
        if (headlines.length >= 10) break;
      }
      if (headlines.length >= 10) break;
    }

    if (!headlines.length) {
      return bot.sendMessage(
        chatId,
        "Could not fetch crypto & Google News headlines right now. Try again shortly."
      );
    }

    const lines = headlines.map((h, i) => {
      const title = escapeHtml(h.title);
      const src = escapeHtml(h.source);
      return h.link && /^https?:\/\//i.test(h.link)
        ? `${i + 1}. <a href="${escapeHtml(h.link)}">${title}</a> (${src})`
        : `${i + 1}. ${title} (${src})`;
    });

    await bot.sendMessage(
      chatId,
      `<b>📰 Google News & Crypto Headlines</b>\n\n${lines.join("\n\n")}`,
      { parse_mode: "HTML", disable_web_page_preview: true }
    );
  } catch (err) {
    console.error("RSS /news error:", err.message);
    await bot.sendMessage(chatId, "Error loading crypto & Google News headlines.");
  }
});

// --- /xcheck <query> (XFlux X/Twitter Hype Check) ---
const xfluxCache = new Map();
const xfluxDailyUsage = { day: "", count: 0 };

bot.onText(/\/xcheck(?:\s+(.+))?/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;

  const query = (match && match[1] ? match[1] : "").trim().slice(0, 60);
  if (!query) {
    return bot.sendMessage(chatId, "Usage: /xcheck solana");
  }

  const apiKey = (process.env.XFLUX_API_KEY || "").trim();
  if (!apiKey) {
    return bot.sendMessage(
      chatId,
      "XFlux API is not configured yet. Add XFLUX_API_KEY in Railway Variables for memecoin-agent to enable /xcheck."
    );
  }

  const cacheKey = query.toLowerCase();
  const cached = xfluxCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return bot.sendMessage(chatId, `${cached.html}\n<i>(cached)</i>`, {
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  }

  const today = new Date().toISOString().slice(0, 10);
  if (xfluxDailyUsage.day !== today) {
    xfluxDailyUsage.day = today;
    xfluxDailyUsage.count = 0;
  }
  const dailyCap = Math.max(0, Number(process.env.XFLUX_DAILY_CAP || 10));
  if (dailyCap === 0 || xfluxDailyUsage.count >= dailyCap) {
    return bot.sendMessage(
      chatId,
      `XFlux daily limit reached (${xfluxDailyUsage.count}/${dailyCap} today).`
    );
  }

  const baseUrl = (process.env.XFLUX_BASE_URL || "https://www.xfluxapi.com/api/v1")
    .trim()
    .replace(/\/+$/, "");
  const limit = 10;

  try {
    xfluxDailyUsage.count += 1;
    const res = await axios.get(`${baseUrl}/search`, {
      params: { q: query, limit },
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 12000,
    });

    const items = Array.isArray(res.data?.data) ? res.data.data : [];
    const countLabel = items.length >= limit ? `${items.length}+` : String(items.length);
    const tweets = items
      .slice(0, 3)
      .map((t) => String(t?.text || "").trim().slice(0, 160))
      .filter(Boolean);

    const previewText = tweets.length
      ? tweets.map((t, i) => `${i + 1}. ${escapeHtml(t)}`).join("\n\n")
      : "No recent posts found.";

    const html = `<b>🔎 X/Twitter Buzz: ${escapeHtml(query)}</b>\nMatches: <b>${countLabel}</b> (${xfluxDailyUsage.count}/${dailyCap} today)\n\n${previewText}`;
    xfluxCache.set(cacheKey, { html, expiresAt: Date.now() + 3600 * 1000 });

    await bot.sendMessage(chatId, html, {
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  } catch (err) {
    const status = err.response?.status;
    console.error("XFlux /xcheck error:", status || err.message);
    await bot.sendMessage(
      chatId,
      `Could not complete X/Twitter check (${status ? `HTTP ${status}` : "network error"}).`
    );
  }
});
// --- /ideas [fresh] (24h Viral Trend & Market Meta -> Original Meme-Coin Ideas) ---
bot.onText(/\/ideas(?:\s+(fresh))?/i, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAllowedChat(chatId)) return;

  const forceRefresh = Boolean(match && match[1]);
  await bot.sendMessage(
    chatId,
    forceRefresh
      ? "🔎 Scanning fresh 24h viral news, X buzz, and Solana market clusters..."
      : "💡 Loading top meme-coin ideas (use /ideas fresh to force a new scan)..."
  );

  try {
    const { html } = await generateMemeIdeasReport({ forceRefresh });
    await bot.sendMessage(chatId, html, {
      parse_mode: "HTML",
      disable_web_page_preview: true,
    });
  } catch (err) {
    console.error("IdeaHunter /ideas error:", err.message);
    await bot.sendMessage(
      chatId,
      "Could not generate meme-coin ideas right now. Please try again in a few minutes."
    );
  }
});

// Start 24h automatic Idea Hunter digest
startIdeaAutoDigest(bot);

console.log("🤖 Telegram Command Bot Running...");

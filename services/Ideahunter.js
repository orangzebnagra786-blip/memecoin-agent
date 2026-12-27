const axios = require("axios");
const db = require("../config/db");

const DEFAULT_GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
const IDEA_CACHE_TTL_MS =
  Math.max(1, Number(process.env.IDEA_CACHE_HOURS || 6)) * 3600 * 1000;
const AUTO_DIGEST_INTERVAL_MS =
  Math.max(1, Number(process.env.IDEA_DIGEST_HOURS || 24)) * 3600 * 1000;
const IDEA_XFLUX_DAILY_CAP = Math.max(
  0,
  Number(process.env.IDEA_XFLUX_DAILY_CAP || 2)
);

const NEWS_FEEDS = [
  {
    name: "Google News (Viral)",
    url: "https://news.google.com/rss/search?q=viral+meme+OR+internet+trend+when:1d&hl=en-US&gl=US&ceid=US:en",
    limit: 6,
  },
  {
    name: "Google News (Weird/Culture)",
    url: "https://news.google.com/rss/search?q=funny+news+OR+bizarre+story+when:1d&hl=en-US&gl=US&ceid=US:en",
    limit: 5,
  },
  {
    name: "Google News (Solana Memes)",
    url: "https://news.google.com/rss/search?q=solana+memecoin+when:1d&hl=en-US&gl=US&ceid=US:en",
    limit: 5,
  },
  {
    name: "Decrypt",
    url: "https://decrypt.co/feed",
    limit: 4,
  },
  {
    name: "Cointelegraph",
    url: "https://cointelegraph.com/rss",
    limit: 4,
  },
];

const THEME_PATTERNS = [
  { label: "Cats", regex: /\b(cat|cats|kitty|kitten|meow|feline|neko|purr)\b/i },
  { label: "Dogs", regex: /\b(dog|dogs|doge|pup|puppy|shiba|inu|wif|woof|bark)\b/i },
  { label: "Frogs", regex: /\b(frog|pepe|toad|kek|ribbit|tadpole)\b/i },
  { label: "AI / Agents", regex: /\b(ai|agent|gpt|bot|llm|neural|robot|grok|claude|gemini)\b/i },
  { label: "Animals (Other)", regex: /\b(penguin|monkey|ape|bear|bull|duck|chicken|panda|capybara|cow|pig|goat|shark|whale|crab|fish|owl|crow|rat|hamster|hippo)\b/i },
  { label: "Food / Drink", regex: /\b(toast|bread|coffee|tea|pizza|burger|taco|sushi|cheese|banana|apple|egg|bacon|cake|ramen|beer|milk|butter)\b/i },
  { label: "Seasonal / Holidays", regex: /\b(christmas|xmas|santa|new\s?year|2027|2026|winter|snow|cold|holiday|gift|yearend)\b/i },
  { label: "Gaming / Internet", regex: /\b(npc|meme|cope|based|gigachad|wojak|chad|sigma|gamer|gta|minecraft|roblox|twitch|stream|pixel|arcade|brainrot)\b/i },
  { label: "Finance / Crypto Meta", regex: /\b(pump|moon|hodl|degen|rug|dev|cto|chart|candle|whale|sol|solana|rich|broke|bag|lfg|fomo)\b/i },
  { label: "Politics / World", regex: /\b(trump|biden|elon|musk|senate|congress|vote|election|president|tax|tariff|fed|war|border)\b/i },
];

const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "your", "have", "will",
  "into", "just", "over", "more", "about", "after", "token", "coin", "solana",
  "meme", "memecoin", "crypto", "official", "pump", "fun", "live", "now", "new",
  "first", "only", "real", "best", "all", "are", "but", "not", "you", "our",
  "can", "out", "get", "has", "was", "were", "who", "what", "when", "where",
  "how", "why", "its", "his", "her", "their", "been", "they", "them", "like",
]);

let cachedReport = null;
let cachedAt = 0;
let autoDigestTimer = null;
const xfluxIdeaUsage = { day: "", count: 0 };

const escapeHtml = (str) =>
  String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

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

const extractRssItems = (xml, sourceName, maxItems = 5) => {
  const items = [];
  const blocks = String(xml || "").match(/<item[\s\S]*?<\/item>/gi) || [];
  for (const block of blocks.slice(0, maxItems)) {
    const titleMatch = block.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = block.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const dateMatch = block.match(/<pubDate[^>]*>([\s\S]*?)<\/pubDate>/i);
    const title = decodeXml(titleMatch ? titleMatch[1] : "");
    const link = decodeXml(linkMatch ? linkMatch[1] : "");
    const pubDate = decodeXml(dateMatch ? dateMatch[1] : "");
    if (!title) continue;
    items.push({
      source: sourceName,
      title: title.slice(0, 160),
      link: /^https?:\/\//i.test(link) ? link : "",
      pubDate,
    });
  }
  return items;
};

async function fetchNewsHeadlines() {
  const results = await Promise.allSettled(
    NEWS_FEEDS.map((feed) =>
      axios
        .get(feed.url, {
          timeout: 10000,
          headers: { "User-Agent": "Mozilla/5.0 (compatible; MemecoinAgent/1.0)" },
        })
        .then((res) => extractRssItems(res.data, feed.name, feed.limit))
    )
  );

  const seen = new Set();
  const headlines = [];
  for (const r of results) {
    if (r.status !== "fulfilled") continue;
    for (const item of r.value) {
      const norm = item.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      headlines.push(item);
      if (headlines.length >= 22) break;
    }
    if (headlines.length >= 22) break;
  }
  return headlines;
}

async function fetchXBuzzForIdeas() {
  const apiKey = (process.env.XFLUX_API_KEY || "").trim();
  if (!apiKey || IDEA_XFLUX_DAILY_CAP <= 0) {
    return { posts: [], note: "XFlux skipped (not configured or cap 0)" };
  }

  const today = new Date().toISOString().slice(0, 10);
  if (xfluxIdeaUsage.day !== today) {
    xfluxIdeaUsage.day = today;
    xfluxIdeaUsage.count = 0;
  }
  if (xfluxIdeaUsage.count >= IDEA_XFLUX_DAILY_CAP) {
    return {
      posts: [],
      note: `XFlux daily idea cap reached (${xfluxIdeaUsage.count}/${IDEA_XFLUX_DAILY_CAP})`,
    };
  }

  const baseUrl = (process.env.XFLUX_BASE_URL || "https://www.xfluxapi.com/api/v1")
    .trim()
    .replace(/\/+$/, "");

  try {
    xfluxIdeaUsage.count += 1;
    const res = await axios.get(`${baseUrl}/search`, {
      params: { q: "viral meme OR solana meme", limit: 10 },
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 12000,
    });
    const items = Array.isArray(res.data?.data) ? res.data.data : [];
    const posts = items
      .slice(0, 6)
      .map((t) => ({
        text: String(t?.text || "").replace(/\s+/g, " ").trim().slice(0, 180),
        createdAt: t?.created_at || t?.createdAt || "",
        id: t?.id || "",
      }))
      .filter((p) => p.text.length >= 20);

    return {
      posts,
      note: `XFlux live (${posts.length} posts, ${xfluxIdeaUsage.count}/${IDEA_XFLUX_DAILY_CAP} today)`,
    };
  } catch (err) {
    const status = err.response?.status;
    console.warn("IdeaHunter XFlux warning:", status || err.message);
    return {
      posts: [],
      note: `XFlux unavailable (${status ? `HTTP ${status}` : "network error"})`,
    };
  }
}

async function analyzeMarketClusters() {
  const texts = [];
  const sampleSymbols = [];

  try {
    const [rows] = await db.promise().query(`
      SELECT symbol, name
      FROM tokens
      WHERE created_at >= (NOW() - INTERVAL 24 HOUR)
      ORDER BY created_at DESC
      LIMIT 120
    `);
    for (const r of rows) {
      if (r.symbol) sampleSymbols.push(String(r.symbol).trim());
      texts.push(`${r.symbol || ""} ${r.name || ""}`.trim());
    }
  } catch (err) {
    console.warn("IdeaHunter DB cluster warning:", err.message);
  }

  try {
    const res = await axios.get("https://api.dexscreener.com/token-boosts/latest/v1", {
      timeout: 9000,
    });
    const boosts = Array.isArray(res.data) ? res.data : [];
    for (const b of boosts) {
      if (b.chainId !== "solana") continue;
      const desc = String(b.description || "").slice(0, 140);
      if (desc) texts.push(desc);
      if (texts.length >= 180) break;
    }
  } catch (err) {
    console.warn("IdeaHunter DexScreener boost warning:", err.message);
  }

  const themeCounts = THEME_PATTERNS.map((t) => ({
    label: t.label,
    count: texts.filter((txt) => t.regex.test(txt)).length,
  }))
    .filter((t) => t.count > 0)
    .sort((a, b) => b.count - a.count);

  const wordFreq = new Map();
  for (const txt of texts) {
    const words = txt
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && w.length <= 16 && !STOP_WORDS.has(w) && !/^\d+$/.test(w));
    const uniqueInDoc = new Set(words);
    for (const w of uniqueInDoc) {
      wordFreq.set(w, (wordFreq.get(w) || 0) + 1);
    }
  }

  const hotWords = [...wordFreq.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([word, count]) => ({ word, count }));

  return {
    totalSampled: texts.length,
    sampleSymbols: sampleSymbols.slice(0, 12),
    themes: themeCounts.slice(0, 6).map((t) => ({
      ...t,
      competition: t.count >= 10 ? "High (saturated)" : t.count >= 4 ? "Medium (active)" : "Low (fresh gap)",
    })),
    hotWords,
  };
}

function buildFallbackJson(headlines, clusters) {
  const topThemes = clusters.themes
    .slice(0, 3)
    .map((t) => `${t.label} (${t.count}, ${t.competition})`)
    .join(", ");

  return {
    market_meta: topThemes
      ? `Active Solana themes right now: ${topThemes}.`
      : "Limited cluster data collected in the last 24h.",
    ideas: headlines.slice(0, 3).map((h, i) => ({
      name: `TrendSpark ${i + 1}`,
      ticker: `$IDEA${i + 1}`,
      source_name: h.source,
      source_title: h.title,
      source_url: h.link,
      trend_summary: h.title,
      meme_hook:
        "Original parody angle based on this headline — keep it playful and avoid copying any brand or celebrity.",
      market_fit: "Fresh gap (verify competition before launching)",
      scores: {
        shareability: 3,
        originality: 4,
        freshness: 4,
        community: 3,
        risk: 2,
      },
      x_draft:
        "Just an original meme/community experiment inspired by today's internet chatter. No promises, no utility hype — just vibes.",
    })),
  };
}

function extractJsonObject(text) {
  const raw = String(text || "").trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function generateIdeasWithGroq(headlines, xBuzz, clusters) {
  const apiKey = (process.env.GROQ_API_KEY || "").trim();
  if (!apiKey) {
    return { parsed: buildFallbackJson(headlines, clusters), aiUsed: false };
  }

  const newsBlock = headlines
    .map(
      (h, i) =>
        `${i + 1}. [${h.source}] ${h.title}${h.pubDate ? ` (${h.pubDate})` : ""}${h.link ? ` | ${h.link}` : ""}`
    )
    .join("\n");

  const xBlock = xBuzz.posts.length
    ? xBuzz.posts.map((p, i) => `${i + 1}. ${p.text}`).join("\n")
    : "None fetched.";

  const clusterBlock = clusters.themes.length
    ? clusters.themes
        .map((t) => `- ${t.label}: ${t.count} mentions (${t.competition})`)
        .join("\n")
    : "No strong theme clusters found.";

  const hotWordsBlock = clusters.hotWords.length
    ? clusters.hotWords.map((w) => `${w.word} (${w.count})`).join(", ")
    : "None";

  const prompt = `You are a careful meme-coin trend researcher and original concept strategist.
Analyze the REAL 24-hour data below and suggest 3 HIGH-QUALITY, ORIGINAL meme-coin concepts that genuinely fit internet meme culture and current market trends.

RULES:
- Quality over quantity: only choose funny, relatable, shareable trends where an original meme coin genuinely makes sense. Skip tragic news, violence, politics/lawsuits, or dry corporate headlines.
- NEVER copy any celebrity name, brand trademark, copyrighted character, or existing token identity. Always create an ORIGINAL meme twist.
- NEVER promise viral success, price pumps, or "100x". Clearly treat tickers as unverified ideas.
- Use ONLY the provided sources for source_title, source_url, and source_name. Never invent URLs or facts.
- Risk score: 1 = very safe original meme, 5 = high legal/copycat/reputation risk. Keep risk low when possible.
- Keep wording concise, punchy, and easy to read on a phone.

MARKET CLUSTERS (${clusters.totalSampled} Solana tokens/boosts sampled):
${clusterBlock}
Repeating words: ${hotWordsBlock}

NEWS & INTERNET HEADLINES (last 24h):
${newsBlock || "None"}

X/TWITTER BUZZ:
${xBlock}

Return STRICT JSON ONLY with this exact schema:
{
  "market_meta": "2 concise sentences describing what themes are hot/saturated vs where fresh gaps exist right now.",
  "ideas": [
    {
      "name": "Original Concept Name",
      "ticker": "$TICK",
      "source_name": "Exact source name from input",
      "source_title": "Exact headline or buzz summary from input",
      "source_url": "Exact URL from input or empty string",
      "trend_summary": "1-2 short lines explaining why this is getting attention.",
      "meme_hook": "1-2 short lines explaining the funny original meme angle.",
      "market_fit": "Theme + Low/Medium/High competition",
      "scores": {
        "shareability": 4,
        "originality": 5,
        "freshness": 5,
        "community": 4,
        "risk": 1
      },
      "x_draft": "1 short, funny, honest X launch post clearly stating it is a meme/community project with no profit claims."
    }
  ]
}`;

  try {
    const res = await axios.post(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        model: DEFAULT_GROQ_MODEL,
        temperature: 0.7,
        max_tokens: 1800,
        reasoning_effort: "low",
        messages: [
          {
            role: "system",
            content:
              "Return only valid JSON. Never include markdown outside JSON or invent URLs.",
          },
          { role: "user", content: prompt },
        ],
      },
      {
        timeout: 25000,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
      }
    );

    const content = res.data?.choices?.[0]?.message?.content || "";
    const parsed = extractJsonObject(content);
    if (parsed && Array.isArray(parsed.ideas) && parsed.ideas.length) {
      return { parsed, aiUsed: true };
    }
    console.warn("IdeaHunter Groq returned non-JSON or empty ideas, using fallback.");
  } catch (err) {
    console.warn(
      "IdeaHunter Groq error:",
      err.response?.status || err.message
    );
  }

  return { parsed: buildFallbackJson(headlines, clusters), aiUsed: false };
}

function clampScore(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 3;
  return Math.max(1, Math.min(5, n));
}

function formatIdeasHtml(report) {
  const lines = [];
  lines.push(`<b>💡 MEME-COIN IDEA HUNTER (24h Scan)</b>`);
  lines.push(`<i>Updated: ${escapeHtml(report.timestamp)} | ${escapeHtml(report.xNote)}</i>`);
  lines.push("");

  if (report.marketMeta) {
    lines.push(`<b>📊 Live Market Meta:</b>`);
    lines.push(escapeHtml(report.marketMeta));
    lines.push("");
  }

  if (report.clusters?.themes?.length) {
    const themeSummary = report.clusters.themes
      .slice(0, 4)
      .map((t) => `${escapeHtml(t.label)} (${t.count})`)
      .join(" · ");
    lines.push(`<b>🔥 Active Clusters:</b> ${themeSummary}`);
    lines.push("");
  }

  report.ideas.slice(0, 4).forEach((idea, idx) => {
    const s = idea.scores || {};
    const sourceLabel = idea.source_url && /^https?:\/\//i.test(idea.source_url)
      ? `<a href="${escapeHtml(idea.source_url)}">${escapeHtml(idea.source_name || "Source")}</a>`
      : escapeHtml(idea.source_name || "24h Trend");

    lines.push(`<b>━━━━━━━━━━━━━━</b>`);
    lines.push(`<b>${idx + 1}. ${escapeHtml(idea.name || "Untitled")}</b>  <code>${escapeHtml(idea.ticker || "$TBD")}</code>`);
    lines.push(`<i>(ticker availability verify karo)</i>`);
    lines.push(`<b>Source:</b> ${sourceLabel}`);
    if (idea.trend_summary) {
      lines.push(`<b>Trend:</b> ${escapeHtml(idea.trend_summary)}`);
    }
    if (idea.meme_hook) {
      lines.push(`<b>Meme Hook:</b> ${escapeHtml(idea.meme_hook)}`);
    }
    if (idea.market_fit) {
      lines.push(`<b>Market Fit:</b> ${escapeHtml(idea.market_fit)}`);
    }
    lines.push(
      `<b>Scores (1–5):</b> Share <b>${clampScore(s.shareability)}</b> | Orig <b>${clampScore(s.originality)}</b> | Fresh <b>${clampScore(s.freshness)}</b> | Comm <b>${clampScore(s.community)}</b> | Risk <b>${clampScore(s.risk)}</b>`
    );
    if (idea.x_draft) {
      lines.push(`<b>X Draft:</b> <i>"${escapeHtml(idea.x_draft)}"</i>`);
    }
    lines.push("");
  });

  lines.push(
    `<i>⚠️ Research ideas only (100% read-only). No celebrity/brand copycats. No viral or profit guarantee.</i>`
  );

  return lines.join("\n").slice(0, 3950);
}

async function generateMemeIdeasReport({ forceRefresh = false } = {}) {
  if (!forceRefresh && cachedReport && Date.now() - cachedAt < IDEA_CACHE_TTL_MS) {
    return {
      html: `${cachedReport.html}\n<i>(cached)</i>`,
      fromCache: true,
      report: cachedReport,
    };
  }

  const [headlines, xBuzz, clusters] = await Promise.all([
    fetchNewsHeadlines(),
    fetchXBuzzForIdeas(),
    analyzeMarketClusters(),
  ]);

  if (!headlines.length && !xBuzz.posts.length) {
    throw new Error("No live news or X headlines could be fetched right now.");
  }

  const { parsed, aiUsed } = await generateIdeasWithGroq(
    headlines,
    xBuzz,
    clusters
  );

  const report = {
    timestamp: new Date().toLocaleString("en-GB", {
      timeZone: "Asia/Karachi",
      hour12: true,
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    }) + " PKT",
    xNote: xBuzz.note,
    aiUsed,
    marketMeta: parsed.market_meta || "",
    clusters,
    ideas: Array.isArray(parsed.ideas) ? parsed.ideas : [],
  };

  report.html = formatIdeasHtml(report);
  cachedReport = report;
  cachedAt = Date.now();

  return { html: report.html, fromCache: false, report };
}

function startIdeaAutoDigest(bot) {
  const enabled = String(process.env.IDEA_AUTO_DIGEST || "true").toLowerCase() !== "false";
  const chatId = (process.env.TELEGRAM_CHAT_ID || "").trim();

  if (!enabled || !chatId || autoDigestTimer) return;

  const runDigest = async () => {
    try {
      const { html } = await generateMemeIdeasReport({ forceRefresh: true });
      await bot.sendMessage(chatId, html, {
        parse_mode: "HTML",
        disable_web_page_preview: true,
      });
      console.log("💡 Daily Idea Hunter digest sent.");
    } catch (err) {
      console.error("IdeaHunter auto-digest error:", err.message);
    }
  };

  // First run after 10 minutes so startup stays light, then every IDEA_DIGEST_HOURS (default 24h)
  setTimeout(runDigest, 10 * 60 * 1000);
  autoDigestTimer = setInterval(runDigest, AUTO_DIGEST_INTERVAL_MS);
  console.log(
    `💡 Idea Hunter auto-digest enabled (every ${Math.round(AUTO_DIGEST_INTERVAL_MS / 3600000)}h)`
  );
}

module.exports = {
  generateMemeIdeasReport,
  startIdeaAutoDigest,
};
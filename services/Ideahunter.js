const axios = require("axios");
const db = require("../config/db");

const DEFAULT_GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-20b";
const IDEA_CACHE_TTL_MS =
  Math.max(1, Number(process.env.IDEA_CACHE_HOURS || 6)) * 3600 * 1000;
const AUTO_DIGEST_INTERVAL_MS =
  Math.max(1, Number(process.env.IDEA_DIGEST_HOURS || 24)) * 3600 * 1000;
const IDEA_XFLUX_DAILY_CAP = Math.max(
  0,
  Number(process.env.IDEA_XFLUX_DAILY_CAP || 60)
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
const xfluxIdeaUsage = { day: "", count: 0 }; let xfluxBackoffUntil = 0;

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

async function fetchXBuzzForIdeas(clusters = null) {
  const apiKey = (process.env.XFLUX_API_KEY || "").trim();
  if (!apiKey || IDEA_XFLUX_DAILY_CAP <= 0) {
    return { posts: [], note: "News + Market mode (X API reserved for /xcheck)" };
  }

  const today = new Date().toISOString().slice(0, 10);
  if (xfluxIdeaUsage.day !== today) {
    xfluxIdeaUsage.day = today;
    xfluxIdeaUsage.count = 0;
  }
  if (Date.now() < xfluxBackoffUntil) { return { posts: [], note: "X verify skipped (429 cooldown)" }; } if (xfluxIdeaUsage.count >= IDEA_XFLUX_DAILY_CAP) {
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
      params: { q: (() => { const hw = clusters && Array.isArray(clusters.hotWords) && clusters.hotWords[0]?.word; return hw ? `${hw} meme OR crypto meme OR viral meme` : "viral meme OR crypto meme OR trending meme"; })(), limit: 10 },
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 12000,
    });
    const items = Array.isArray(res.data?.data) ? res.data.data : []; const viralItems = items.filter(isViralTweet).sort((a, b) => getTweetStats(b).score - getTweetStats(a).score); if (viralItems.length === 0) { console.log("X watcher: skipped low-engagement tweets (<" + IDEA_MIN_LIKES + " likes)"); return { posts: [], note: `XFlux live (0 viral posts, skipped low-engagement, ${xfluxIdeaUsage.count}/${IDEA_XFLUX_DAILY_CAP} today)` }; }
    const posts = viralItems

      .map((t) => {
        const rawUrl = String(t?.url || t?.link || "").trim();
        const username = String(t?.author?.username || t?.username || "").replace(/^@/, "");
        const id = String(t?.id || t?.tweet_id || "").trim();
        const xDomain = "https:" + "//x.com";
        const url = /^https?:\/\//i.test(rawUrl)
          ? rawUrl
          : username && id
            ? `${xDomain}/${username}/status/${id}`
            : id
              ? `${xDomain}/i/web/status/${id}`
              : "";
        return {
          text: String(t?.text || "").replace(/\s+/g, " ").trim().slice(0, 200),
          createdAt: t?.created_at || t?.createdAt || "", ...((() => { const pm = t?.public_metrics || {}; const likes = Number(pm.like_count ?? t?.like_count ?? t?.likes ?? 0) || 0; const retweets = Number(pm.retweet_count ?? t?.retweet_count ?? t?.retweets ?? 0) || 0; const replies = Number(pm.reply_count ?? t?.reply_count ?? t?.replies ?? 0) || 0; const views = Number(pm.impression_count ?? t?.impression_count ?? t?.views ?? 0) || 0; const engagement = likes + retweets * 2 + replies * 2; const fmt = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(1).replace(/\.0$/, "")}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1).replace(/\.0$/, "")}K` : String(n); const parts = []; if (likes > 0) parts.push(`${fmt(likes)} likes`); if (retweets > 0) parts.push(`${fmt(retweets)} RT`); if (replies > 0) parts.push(`${fmt(replies)} replies`); if (views > 0) parts.push(`${fmt(views)} views`); return { likes, retweets, replies, views, engagement, hasMetrics: likes > 0 || retweets > 0 || replies > 0 || views > 0, xStats: parts.join(" · ") }; })()),
          id,
          url,
        };
      })
      .filter((p) => (p.hasMetrics ? p.text.length >= 25 : p.text.length >= 20)).sort((a, b) => b.engagement - a.engagement).slice(0, 6);

    return {
      posts,
      note: `XFlux live (${posts.length} posts, ${xfluxIdeaUsage.count}/${IDEA_XFLUX_DAILY_CAP} today)`,
    };
  } catch (err) {
    const status = err.response?.status;
    const bodySnippet = (typeof err.response?.data === "string" ? err.response.data : JSON.stringify(err.response?.data || "")).replace(/\s+/g, " ").trim().slice(0, 160); console.warn("IdeaHunter XFlux warning:", status || err.message, bodySnippet ? "| " + bodySnippet : ""); if (status === 429) xfluxBackoffUntil = Date.now() + 30 * 60 * 1000;
    return {
      posts: [],
      note: `XFlux unavailable (${status ? `HTTP ${status}` : "network error"})`,
    };
  }
}

async function analyzeMarketClusters() {
  const texts = [];
  const sampleSymbols = []; const twitterLinkMap = new Map();

  try {
    const [rows] = await db.promise().query(`
      SELECT symbol
      FROM tokens
      WHERE created_at >= (NOW() - INTERVAL 24 HOUR)
      ORDER BY created_at DESC
      LIMIT 120
    `);
    for (const r of rows) {
      if (r.symbol) sampleSymbols.push(String(r.symbol).trim());
      if (r.symbol) texts.push(String(r.symbol).trim());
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
      if (b.chainId !== "solana" && b.chainId !== "xlayer") continue;
      const chainTag = b.chainId === "xlayer" ? "X Layer" : "Solana";
      const desc = String(b.description || "").slice(0, 140);
      if (desc) texts.push(desc); for (const l of Array.isArray(b.links) ? b.links : []) { const lUrl = String(l?.url || "").trim(); const lType = String(l?.type || "").toLowerCase(); if (lUrl && /^https?:\/\//i.test(lUrl) && (lType === "twitter" || /(?:x\.com|twitter\.com)\//i.test(lUrl))) { const normUrl = lUrl.split("?")[0].replace(/\/+$/, ""); const ex = twitterLinkMap.get(normUrl); if (ex) { ex.count += 1; if (!ex.tokenUrl && b.url) ex.tokenUrl = b.url; if (!ex.tokenAddress && b.tokenAddress) ex.tokenAddress = b.tokenAddress; } else { twitterLinkMap.set(normUrl, { url: normUrl, count: 1, chain: chainTag, tokenUrl: b.url || "", tokenAddress: b.tokenAddress || "" }); } } }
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
    hotWords, topTwitterLinks: [...twitterLinkMap.values()].sort((a, b) => b.count - a.count).slice(0, 5),
  };
}

function buildFallbackJson(headlines, clusters) {
  const saturated = clusters.themes
    .filter((t) => t.competition === "High" || t.count >= 4)
    .slice(0, 3)
    .map((t) => t.label);
  const gaps = clusters.themes
    .filter((t) => t.competition === "Low")
    .slice(0, 4)
    .map((t) => t.label);

  return {
    saturated: saturated.length ? saturated : ["Dogs", "Cats", "AI Agents"],
    fresh_gaps: gaps.length ? gaps : ["Weird news memes", "Absurd objects"],
    ideas: headlines.slice(0, 3).map((h, i) => ({
      ticker: `$IDEA${i + 1}`,
      name: h.title.split(/\s+/).slice(0, 2).join(" "),
      source_label: h.title,
      source_url: h.link,
      tweet_url: "",
      why: `Fresh 24h headline from ${h.source}. Verify ticker availability first.`,
      competition: "Low",
      description: `A meme/community coin inspired by today's headline. Pure internet humor, no utility or profit claims.`,
      logo_prompt: `Simple bold cartoon mascot icon representing "${h.title.split(/\s+/).slice(0, 3).join(" ")}", flat vector meme style, clean solid background, 1:1 square, no text, no logos`,
      x_bio: `just a meme from today's timeline.`,
      launch_post: `saw the news.\nmade the meme.\n$IDEA${i + 1}`,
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

  const prompt = `You are a sharp, meme-native Crypto Twitter (CT) trend scout building complete ready-to-review coin launch kits.
Analyze the REAL 24-hour data below and pitch 3 HYPER-SPECIFIC, ORIGINAL meme-coin launch kits.

STRICT RULES:
1. NO GENERIC AI FLUFF: Ban PawPrints, $PAW, SquirrelSquad, $SQUI, FestiveFlicks, $FFL, DogeCoin, MoonCat. No corny phrases ("digital confetti", "community fun", "#MemeCoin").
2. ANCHOR TO REAL SOURCES: Every idea MUST tie directly to a specific weird phrase, joke, object, or animal in the provided News headlines or X posts below.
3. COPY EXACT URLS ONLY: Put the exact news URL in source_url (if from News) and the exact tweet URL in tweet_url (if present in input). If missing, leave it "". NEVER invent URLs.
4. COMPLETE LAUNCH KIT: Give a ready-to-paste Pump.fun description (honest, funny, 1-2 short lines, no profit/utility promises), a clean 1:1 original logo prompt (no celebrities/brands/text), a 1-line X bio, and a 2-4 line deadpan lowercase launch post ending with $TICK.
5. NO COPYCATS: Never copy a celebrity name, trademark/brand, or major existing token.
6. Format tickers cleanly in uppercase starting with $ (e.g., $PORD, $DIDI, $2027).

LIVE MARKET CLUSTERS (${clusters.totalSampled} Solana tokens/boosts sampled):
${clusterBlock}
Repeating words: ${hotWordsBlock}

NEWS & INTERNET HEADLINES (last 24h):
${newsBlock || "None"}

X/TWITTER BUZZ:
${xBlock}

Return STRICT JSON ONLY with this exact schema:
{
  "saturated": ["Dogs", "Cats", "AI Agents"],
  "fresh_gaps": ["Specific gap 1", "Specific gap 2", "Specific gap 3"],
  "ideas": [
    {
      "ticker": "$TICK",
      "name": "Short Punchy Name",
      "source_label": "Exact X post snippet or news title from input",
      "source_url": "Exact News URL from input or empty string",
      "tweet_url": "Exact Tweet URL from input or empty string",
      "why": "1 crisp line on why this trend works + competition note.",
      "competition": "Low | Low-Medium | Medium | High",
      "description": "1-2 short honest lines ready for Pump.fun coin description (no profit claims).",
      "logo_prompt": "1 crisp AI image prompt for a clean 1:1 square original meme mascot icon, flat/bold style, solid background, no text.",
      "x_bio": "1 short deadpan line for X account bio.",
      "launch_post": "line 1\\nline 2\\n$TICK"
    }
  ]
}`;

  const modelsToTry = [DEFAULT_GROQ_MODEL];
  if (DEFAULT_GROQ_MODEL !== "openai/gpt-oss-120b") {
    modelsToTry.push("openai/gpt-oss-120b");
  }

  for (const model of modelsToTry) {
    try {
      const res = await axios.post(
        "https://api.groq.com/openai/v1/chat/completions",
      {
        model,
        temperature: 0.75,
        max_tokens: 3500,
        reasoning_effort: "low",
        response_format: { type: "json_object" },
        messages: [
          {
            role: "system",
            content:
              "Return only valid JSON matching the exact schema. Zero markdown outside JSON, zero invented URLs, zero profit promises.",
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
    console.warn(`IdeaHunter Groq (${model}) returned non-JSON or empty ideas.`);
    } catch (err) {
      const status = err.response?.status;
      console.warn(`IdeaHunter Groq (${model}) error:`, status || err.message);
      if (status !== 429) break;
    }
  }

  return { parsed: buildFallbackJson(headlines, clusters), aiUsed: false };
}

function formatTicker(ticker) {
  const clean = String(ticker || "$TBD")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9$]/g, "");
  if (!clean) return "$TBD";
  return clean.startsWith("$") ? clean : `$${clean}`;
}

function formatIdeasHtml(report) {
  const lines = [];
  const dateLabel = new Date().toLocaleDateString("en-GB", {
    timeZone: "Asia/Karachi",
    day: "2-digit",
    month: "short",
  });

  lines.push(`<b>🔥 Meme Idea Hunter | ${escapeHtml(dateLabel)}</b>`);
  lines.push("");
  lines.push(`<b>Market Snapshot:</b>`);
  lines.push(`- Saturated: ${escapeHtml((report.saturated || []).join(", ") || "None detected")}`);
  lines.push(`- Fresh Gaps: ${escapeHtml((report.freshGaps || []).join(", ") || "Low-clutter news/X memes")}`);
  lines.push("");

  report.ideas.slice(0, 3).forEach((idea, idx) => {
    const ticker = formatTicker(idea.ticker);
    const name = String(idea.name || "Untitled").trim();
    const rawSource = String(idea.source_label || "24h Trend").trim().slice(0, 90);
    const launchPost = String(idea.launch_post || "")
      .replace(/\\n/g, "\n")
      .trim();

    lines.push(`────────────────────`);
    lines.push(`<b>${idx + 1}. ${escapeHtml(ticker)} — ${escapeHtml(name)}</b>`);
    lines.push(`<b>Competition:</b> ${escapeHtml(idea.competition || "Low")}`);

    if (idea.source_url && /^https?:\/\//i.test(idea.source_url)) {
      lines.push(`<b>News Link:</b> <a href="${escapeHtml(idea.source_url)}">${escapeHtml(rawSource)}</a>`);
    } else {
      lines.push(`<b>Source:</b> ${escapeHtml(rawSource)}`);
    }

    if (idea.tweet_url && /^https?:\/\//i.test(idea.tweet_url)) {
      lines.push(`<b>Tweet Link:</b> <a href="${escapeHtml(idea.tweet_url)}">Open original X post</a>`);
    }

    if (idea.why) {
      lines.push(`<b>Why:</b> ${escapeHtml(idea.why)}`);
    }
    if (idea.description) {
      lines.push(`<b>Description:</b> ${escapeHtml(idea.description)}`);
    }
    if (idea.logo_prompt) {
      lines.push(`<b>Logo Prompt:</b> <code>${escapeHtml(idea.logo_prompt)}</code>`);
    }
    if (idea.x_bio) {
      lines.push(`<b>X Bio:</b> ${escapeHtml(idea.x_bio)}`);
    }
    if (launchPost) {
      lines.push(`<b>Launch Post:</b>\n${escapeHtml(launchPost)}`);
    }
    lines.push("");
  });

  lines.push(`<i>(${escapeHtml(report.xNote)} · verify ticker availability · 100% read-only research)</i>`);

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
    xNote: xBuzz.note,
    aiUsed,
    saturated: Array.isArray(parsed.saturated) ? parsed.saturated : [],
    freshGaps: Array.isArray(parsed.fresh_gaps) ? parsed.fresh_gaps : [],
    clusters,
    ideas: Array.isArray(parsed.ideas) ? parsed.ideas : [],
  };

  report.html = formatIdeasHtml(report);
  cachedReport = report;
  cachedAt = Date.now();

  return { html: report.html, fromCache: false, report };
}

const seenWatchItems = new Set();
let watchTimer = null;
let lastWatchXAt = 0;
let lastInstantAlertAt = 0;
let watchBootstrapped = false;

const MEME_SIGNAL_RE =
  /\b(viral|meme|memes|tiktok|trend|trending|internet|slang|weird|bizarre|funny|absurd|hilarious|mascot|dog|cat|frog|bird|camel|monkey|penguin|ai|bot|grok|sol|solana|memecoin|crypto|pump|launch|parody|brainrot|npc)\b/i;

const SKIP_NEWS_RE =
  /\b(murder|killed|shooting|death|dead|suicide|earthquake|flood|hurricane|wildfire|lawsuit|indicted|prison|arrest|sec filing|earnings|quarterly|mortgage|inflation|recession|obituary)\b/i;

function rememberSeen(key) {
  if (seenWatchItems.size > 500) {
    const first = seenWatchItems.values().next().value;
    if (first) seenWatchItems.delete(first);
  }
  seenWatchItems.add(key);
}

async function initSeenTable() {
  try {
    await db.promise().query(`
      CREATE TABLE IF NOT EXISTS idea_seen_items (
        item_key VARCHAR(120) PRIMARY KEY,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `);
    const [rows] = await db.promise().query(`
      SELECT item_key FROM idea_seen_items
      WHERE created_at >= (NOW() - INTERVAL 48 HOUR)
      LIMIT 1000
    `);
    for (const r of rows) {
      if (r.item_key) seenWatchItems.add(r.item_key);
    }
    console.log(`🗄️ IdeaHunter loaded ${seenWatchItems.size} seen items from MySQL`);
  } catch (err) {
    console.warn("IdeaHunter initSeenTable warning:", err.message);
  }
}

async function persistSeen(key) {
  const cleanKey = String(key || "").slice(0, 120);
  if (!cleanKey) return;
  rememberSeen(cleanKey);
  try {
    await db.promise().query(
      "INSERT IGNORE INTO idea_seen_items (item_key) VALUES (?)",
      [cleanKey]
    );
  } catch (err) {
    console.warn("IdeaHunter persistSeen warning:", err.message);
  }
}

async function evaluateInstantCandidate(item, clusters) {
  const apiKey = (process.env.GROQ_API_KEY || "").trim();
  if (!apiKey) return null;

  const saturated = (clusters.themes || [])
    .filter((t) => t.competition === "High" || t.count >= 4)
    .slice(0, 3)
    .map((t) => t.label)
    .join(", ") || "Dogs, Cats, AI Agents";

  const prompt = `You are a strict Crypto Twitter (CT) meme-coin trend filter.
Decide if this SINGLE brand-new item is genuinely COIN-WORTHY (funny, visual, weird, highly shareable, and easy to turn into an ORIGINAL meme coin — NOT boring news, NOT tragic, NOT generic, NOT a celebrity/brand copycat).
- Accept ANY genuinely viral, funny, weird, absurd, international, Chinese, sports, culture, or internet meme moment that can inspire a meme coin (even if unrelated to crypto). If it mentions a known brand/person, simply mention the risk briefly in "why" instead of rejecting it.
- Reject short, weak, generic, or low-effort 1-2 line tweets. Only mark worthy: true if the item is genuinely viral/high-engagement, culturally strong, and naturally correlates with active Solana meme meta. NEVER invent charity partnerships, donation claims, or third-party organizations. Pure meme humor only.
- Write x_post and x_reply in the voice of an independent memecoin trader / commentator. Do NOT promote or shill someone else's coin (NO "Join the revolution", NO "Buy $X", NO "All your memes deserve a coin").
- NO #hashtags anywhere in x_post or x_reply.
- Use 1-2 natural @tags (like @solana, @pumpdotfun, or @dexscreener) in x_post when relevant.

Item source: ${item.source}
Text: ${item.title}
URL: ${item.link || ""}
Currently saturated Solana themes: ${saturated} | Active X links with live Solana coins launching: ${(clusters.topTwitterLinks || []).slice(0, 5).map((l) => `${l.url}${l.count > 1 ? ` (${l.count}x)` : ""}${l.tokenAddress ? ` [${l.tokenAddress}]` : ""}`).join(", ") || "None"}

Return STRICT JSON ONLY:
- If NOT truly coin-worthy: {"worthy": false}
- If genuinely coin-worthy:
{
  "worthy": true,
  "ticker": "$TICK",
  "name": "Short Punchy Name",
  "why": "1 crisp line on why this is instant meme-worthy.",
  "competition": "Low | Low-Medium | Medium | High",
  "description": "1-2 short honest lines ready for Pump.fun (no profit claims).",
  "logo_prompt": "1 crisp AI image prompt for a clean 1:1 square original meme mascot icon, bold vector style, solid background, no text.",
  "x_bio": "1 short deadpan line for X bio.",
  "x_post": "Short human Crypto Twitter commentary (2-3 lines, witty/observational, 1-2 natural @tags like @solana, @pumpdotfun, or @dexscreener when relevant, zero hashtags, zero coin-shilling).",
  "x_reply": "Sharp 1-sentence witty reply to drop under the viral tweet (starts conversation, never promotes a coin).",
  "launch_post": "line 1\\nline 2\\n$TICK"
}`;

  const modelsToTry = [DEFAULT_GROQ_MODEL];
  if (DEFAULT_GROQ_MODEL !== "openai/gpt-oss-120b") {
    modelsToTry.push("openai/gpt-oss-120b");
  }

  for (const model of modelsToTry) {
    try {
      const res = await axios.post(
        "https://api.groq.com/openai/v1/chat/completions",
        {
          model,
          temperature: 0.6,
          max_tokens: 1400,
          reasoning_effort: "low",
          response_format: { type: "json_object" },
          messages: [
            {
              role: "system",
              content: "Return only valid JSON. Be strict: reject boring/generic news. Never invent URLs or promise profit.",
            },
            { role: "user", content: prompt },
          ],
        },
        {
          timeout: 20000,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
        }
      );

      const parsed = extractJsonObject(res.data?.choices?.[0]?.message?.content || "");
      if (parsed && parsed.worthy === false) return null;
      if (parsed && parsed.worthy === true && parsed.ticker && parsed.name) {
        return { ...parsed, source_name: item.source, source_label: item.title, source_url: item.link || "" };
      }
      return null;
    } catch (err) {
      const status = err.response?.status;
      console.warn(`IdeaHunter instant Groq (${model}) error:`, status || err.message);
      if (status !== 429) return null;
    }
  }
  return null;
}

async function generateFunnyMemePost(topic, contextText, handles = []) { const apiKey = (process.env.GROQ_API_KEY || "").trim(); if (!apiKey) return null; const cleanHandles = Array.isArray(handles) ? [...new Set(handles.map((h) => String(h || "").trim()).filter((h) => /^@[A-Za-z0-9_]{2,15}$/.test(h)))].slice(0, 4) : []; const handlesLine = cleanHandles.length ? cleanHandles.join(", ") : "None provided"; const userPrompt = ["Topic: " + String(topic || "").slice(0, 200), "Context: " + String(contextText || "").slice(0, 600), "Available @handles: " + handlesLine, "Write one short, funny, original meme-style tweet and one witty reply. Zero #hashtags, zero coin-shilling, naturally tag 1-2 relevant @accounts when fitting."].join(" | "); const modelsToTry = [DEFAULT_GROQ_MODEL]; if (DEFAULT_GROQ_MODEL !== "openai/gpt-oss-120b") { modelsToTry.push("openai/gpt-oss-120b"); } for (const model of modelsToTry) { try { const res = await axios.post("https://api.groq.com/openai/v1/chat/completions", { model, temperature: 0.85, max_tokens: 450, reasoning_effort: "low", response_format: { type: "json_object" }, messages: [{ role: "system", content: "You write short, hilarious, relatable human Crypto Twitter meme posts and witty replies. Strictly English only. NO hashtags (#) ever. NEVER shill, promote, or tell anyone to buy any coin. Always write as an outside observer — NEVER say \"we built\", \"we launched\", or pretend to own any coin or project. NEVER write jokes about race, skin color, religion, politics, slurs, profanity, or hateful drama. If the context is hateful, abusive, or political drama, return {\"tweet\":\"\",\"reply\":\"\"}. When author handles are provided, ALWAYS naturally include the primary @handle in the tweet. Naturally tag 1-2 relevant accounts using @ from the provided handles or context when relevant. Return ONLY valid JSON: {\"tweet\":\"...\",\"reply\":\"...\"}" }, { role: "user", content: userPrompt }] }, { timeout: 20000, headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" } }); const parsed = extractJsonObject(res.data?.choices?.[0]?.message?.content || ""); if (parsed && typeof parsed.tweet === "string") { const sanitize = (s) => String(s || "").replace(/#\w+/g, "").replace(/\s+/g, " ").trim(); const tweet = sanitize(parsed.tweet); const reply = sanitize(parsed.reply); return { tweet, reply }; } return null; } catch (err) { const status = err.response?.status; console.warn(`IdeaHunter funny meme Groq (${model}) error:`, status || err.message); if (status !== 429) return null; } } return null; } function getSourceBadge(sourceName = "", sourceUrl = "") {
  const s = `${sourceName} ${sourceUrl}`.toLowerCase();
  if (s.includes("xlayer") || s.includes("x layer")) return "⚫ OKX · X Layer";
  if (s.includes("x.com") || s.includes("twitter.com") || s.includes("x/twitter")) return "🐦 X / TWITTER";
  if (s.includes("google news") || s.includes("news.google")) return "📰 GOOGLE NEWS";
  if (s.includes("decrypt")) return "🗞️ DECRYPT";
  if (s.includes("cointelegraph")) return "🗞️ COINTELEGRAPH";
  if (s.includes("solana")) return "🟣 SOLANA";
  return "🌐 WEB / NEWS";
}

function extractTweetId(url = "") { const m = String(url || "").match(/\/status\/(\d+)/); return m ? m[1] : null; } const IDEA_MIN_LIKES = Number(process.env.IDEA_MIN_LIKES || 50); const IDEA_MIN_RETWEETS = Number(process.env.IDEA_MIN_RETWEETS || 10); const IDEA_MIN_VIEWS = Number(process.env.IDEA_MIN_VIEWS || 5000); function getTweetStats(t) { const pm = t?.public_metrics || {}; const likes = Number(t?.like_count ?? t?.likes ?? t?.favorite_count ?? pm.like_count ?? 0) || 0; const retweets = Number(t?.retweet_count ?? t?.retweets ?? pm.retweet_count ?? 0) || 0; const replies = Number(t?.reply_count ?? t?.replies ?? pm.reply_count ?? 0) || 0; const views = Number(t?.view_count ?? t?.views ?? pm.impression_count ?? 0) || 0; return { likes, retweets, replies, views, score: likes + retweets * 2 + replies * 2 }; } function isViralTweet(t) { const s = getTweetStats(t); return s.likes >= IDEA_MIN_LIKES || s.retweets >= IDEA_MIN_RETWEETS || s.views >= IDEA_MIN_VIEWS; } function fmtShortNum(n) { if (n >= 1000000) return (n / 1000000).toFixed(1).replace(/\.0$/, "") + "M"; if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K"; return String(n); } function buildPostToXMarkup(tweetText, fallbackText = "", replyToTweetId = null, replyText = "") {
  const cleanText = (val) =>
    String(val || "")
      .replace(/<[^>]*>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/#\w+/g, "")
      .replace(/\s+/g, " ")
      .trim();
  const rawPost = cleanText(tweetText || fallbackText);
  if (!rawPost) return undefined;
  const maxLen = 270;
  const post = rawPost.length > maxLen ? rawPost.slice(0, maxLen - 3).trim() + "..." : rawPost;
  const rawReply = cleanText(replyText || "Wild narrative forming today — watching how the trenches react.");
  const reply = rawReply.length > maxLen ? rawReply.slice(0, maxLen - 3).trim() + "..." : rawReply;
  const row = [
    { text: "🐦 Post to X", url: "https://twitter.com/intent/tweet?text=" + encodeURIComponent(post) },
  ];
  if (replyToTweetId && /^\d+$/.test(String(replyToTweetId))) {
    row.push({
      text: "💬 Reply on X",
      url: "https://twitter.com/intent/tweet?in_reply_to=" + String(replyToTweetId) + "&text=" + encodeURIComponent(reply),
    });
  }
  return { inline_keyboard: [row] };
}

function formatInstantAlertHtml(idea) {
  const ticker = formatTicker(idea.ticker);
  const name = String(idea.name || "Untitled").trim();
  const rawSource = String(idea.source_label || "Breaking Trend").trim().slice(0, 100);
  const launchPost = String(idea.launch_post || "").replace(/\\n/g, "\n").trim();

  const lines = [
    `<b>${getSourceBadge(idea.source_name, idea.source_url)}</b>`,
    `<b>⚡ INSTANT MEME ALERT</b>`,
    `<b>${escapeHtml(ticker)} — ${escapeHtml(name)}</b>`,
    `<b>Competition:</b> ${escapeHtml(idea.competition || "Low")}`,
    idea.source_url && /^https?:\/\//i.test(idea.source_url)
      ? /^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(idea.source_url)
        ? `<b>Tweet Link:</b> <a href="${escapeHtml(idea.source_url)}">Open original X post</a>\n<b>Original Post:</b> ${escapeHtml(rawSource)}`
        : `<b>News Link:</b> <a href="${escapeHtml(idea.source_url)}">${escapeHtml(rawSource)}</a>`
      : `<b>Source:</b> ${escapeHtml(rawSource)}`,
    idea.why ? `<b>Why:</b> ${escapeHtml(idea.why)}` : "",
    idea.description ? `<b>Description:</b> ${escapeHtml(idea.description)}` : "",
    idea.logo_prompt ? `<b>Logo Prompt:</b> <code>${escapeHtml(idea.logo_prompt)}</code>` : "",
    idea.x_bio ? `<b>X Bio:</b> ${escapeHtml(idea.x_bio)}` : "",
    launchPost ? `<b>Launch Post:</b>\n${escapeHtml(launchPost)}` : "",
    `<i>(verify ticker availability · 100% read-only research)</i>`,
  ].filter(Boolean);

  return lines.join("\n").slice(0, 3950);
}

function startIdeaAutoDigest(bot) {
  const enabled = String(process.env.IDEA_AUTO_DIGEST || "true").toLowerCase() !== "false";
  const chatId = (process.env.TELEGRAM_CHAT_ID || "").trim();
  if (!enabled || !chatId || watchTimer) return;

  const watchMs = Math.max(3, Number(process.env.IDEA_WATCH_MINUTES || 5)) * 60 * 1000;
  const xIntervalMs = Math.max(10, Number(process.env.IDEA_XFLUX_INTERVAL_MINUTES || 25)) * 60 * 1000;
  const cooldownMs = Math.max(5, Number(process.env.IDEA_ALERT_COOLDOWN_MINUTES || 10)) * 60 * 1000;

  const runWatch = async () => {
    try {
      const headlines = await fetchNewsHeadlines();
      const fetchedNewsCount = headlines.length; const freshCutoffMs = Date.now() - 6 * 60 * 60 * 1000; const freshNewsHeadlines = headlines.filter((h) => { if (!h.pubDate) return false; const ts = Date.parse(h.pubDate); return !isNaN(ts) && ts >= freshCutoffMs; }); const freshNewsCount = freshNewsHeadlines.length; const candidates = freshNewsHeadlines.map((h) => ({
        key: `news:${h.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80)}`,
        source: h.source,
        title: h.title,
        link: h.link || "",
      }));

      // Poll XFlux on its own safe interval (~19 calls/day = ~570/mo, safe inside 1000/mo free tier)
      if (Date.now() - lastWatchXAt >= xIntervalMs) {
        lastWatchXAt = Date.now();
        const xClusters = await analyzeMarketClusters(); const xBuzz = await fetchXBuzzForIdeas(xClusters);
        for (const p of xBuzz.posts || []) {
          candidates.push({
            key: `x:${p.text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 80)}`,
            source: "X/Twitter",
            title: p.xStats ? `${p.text} (${p.xStats})` : p.text,
            link: p.url || "",
          });
        }
      }

      // First run seeds seen list so old news doesn't spam Telegram on restart
      if (!watchBootstrapped) {
        for (const c of candidates) persistSeen(c.key);
        watchBootstrapped = true;
        console.log(`⚡ Instant Meme Watcher seeded (${seenWatchItems.size} items).`);
        return;
      }

      const fresh = [];
      for (const c of candidates) {
        if (!c.key || seenWatchItems.has(c.key)) continue;
        persistSeen(c.key);
        // all fresh news allowed (SKIP_NEWS_RE removed)
        // all fresh news allowed (MEME_SIGNAL_RE removed)
        fresh.push(c);
      }

      console.log("📰 News cycle:", { fetched: fetchedNewsCount, fresh: freshNewsCount, unseen: fresh.length }); if (!fresh.length) return;
      if (Date.now() - lastInstantAlertAt < cooldownMs) return;

      const clusters = await analyzeMarketClusters();
      for (const item of fresh.slice(0, 2)) {
        let idea = null; try { idea = await evaluateInstantCandidate(item, clusters); } catch (aiErr) { console.warn("IdeaHunter AI error:", aiErr.message); }
        if (!idea) {
          lastInstantAlertAt = Date.now();
          const badge = getSourceBadge(item.source, item.link);
          const safeHeadline = escapeHtml(item.title || "Breaking meme trend");
          const safeLink = item.link && /^https?:\/\//i.test(item.link) ? item.link : "";
          const linkLine = safeLink ? `\n\n<a href="${safeLink}">Read Source ↗</a>` : "";
          const aiFallbackMeme = await generateFunnyMemePost(item.title, (item.title || "") + " " + (item.source || ""), []); const fallbackPost = (aiFallbackMeme && aiFallbackMeme.tweet) ? aiFallbackMeme.tweet : (item.title ? item.title + " — curious if @solana trenches turn this into a narrative today." : "Another weird moment picking up traction on @solana today."); const fallbackReply = (aiFallbackMeme && aiFallbackMeme.reply) ? aiFallbackMeme.reply : "This definitely has timeline energy — watching where it goes next."; const fallbackMsg = `${badge}\n\n<b>${safeHeadline}</b>

<b>😂 Ready Meme Post:</b>
<code>${escapeHtml(fallbackPost)}</code>${linkLine}`;
          const replyMarkup = buildPostToXMarkup(fallbackPost, "", extractTweetId(safeLink), fallbackReply);
          await bot.sendMessage(chatId, fallbackMsg, {
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          });
          continue;
        }
        lastInstantAlertAt = Date.now();
        const replyMarkup = buildPostToXMarkup(idea.x_post || idea.launch_post, (idea.why || idea.source_label || "Wild narrative forming on @solana today") + " — watching how @pumpdotfun reacts.", extractTweetId(idea.source_url || item.link), idea.x_reply);
        await bot.sendMessage(chatId, formatInstantAlertHtml(idea), {
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          parse_mode: "HTML",
          disable_web_page_preview: true,
        });
        console.log(`⚡ Instant Meme Alert sent: ${idea.ticker}`);
        break;
      }
    } catch (err) {
      console.error("IdeaHunter instant watch error:", err.message);
    }
  };

  initSeenTable();
  setTimeout(runWatch, 2 * 60 * 1000);
  watchTimer = setInterval(runWatch, watchMs);
  console.log(
    `⚡ Instant Meme Watcher enabled (news every ${Math.round(watchMs / 60000)}m, X every ${Math.round(xIntervalMs / 60000)}m)`
  );
  const alertedHotWords = new Map();
  const alertedHotLinks = new Map();
  let marketTimerRunning = false;
  setInterval(async () => {
    if (marketTimerRunning) return;
    marketTimerRunning = true;
    try {
      const clusters = await analyzeMarketClusters();
      const now = Date.now();

      // Alert when multiple live Solana coins launch off the EXACT SAME X/Twitter link
      for (const tl of clusters.topTwitterLinks || []) {
        if (!tl.url || tl.count < 2) continue;
        if (seenWatchItems.has(`link:${tl.url}`)) continue;
        const lastLinkAt = alertedHotLinks.get(tl.url) || 0;
        if (now - lastLinkAt < 2 * 60 * 60 * 1000) continue;
        alertedHotLinks.set(tl.url, now);
        persistSeen(`link:${tl.url}`);

        const idea = await evaluateInstantCandidate(
          {
            source: "Hot Coin X Link",
            title: `${tl.count} Solana coins are currently linked to this X/Twitter post/account: ${tl.url}`,
            link: tl.url,
          },
          clusters
        );

        const chainBadge = tl.chain === "X Layer" ? "⚫ OKX · X Layer" : "🟣 SOLANA";
        const header = `<b>${chainBadge}</b>\n<b>🔥 HOT TWEET — ${tl.count} COINS LINKED</b>\n<b>Tweet Link:</b> <a href="${escapeHtml(tl.url)}">${escapeHtml(tl.url)}</a>`;
        if (idea) {
          const hotIdeaMarkup = buildPostToXMarkup(idea.x_post || idea.launch_post, tl.count + " coins already chasing the same tweet on " + (tl.chain === "X Layer" ? "OKX X Layer" : "@solana") + ". Watching which one actually sticks.", extractTweetId(tl.url), idea.x_reply || "Multiple coins already fighting over this thread — let's see which narrative holds.");
          await bot.sendMessage(
            chatId,
            `${header}\n\n${formatInstantAlertHtml(idea)}`,
            { parse_mode: "HTML", disable_web_page_preview: true, ...(hotIdeaMarkup ? { reply_markup: hotIdeaMarkup } : {}) }
          );
        } else {
          const hotLinkMarkup = buildPostToXMarkup("", tl.count + " coins already chasing the same tweet on " + (tl.chain === "X Layer" ? "OKX X Layer" : "@solana") + ". Watching which one actually sticks.", extractTweetId(tl.url), "Multiple coins already fighting over this thread — let's see which narrative holds.");
          await bot.sendMessage(
            chatId,
            `${header}\n<i>(Active multi-coin X link detected on DexScreener — verify original post before launching)</i>`,
            { parse_mode: "HTML", disable_web_page_preview: true, ...(hotLinkMarkup ? { reply_markup: hotLinkMarkup } : {}) }
          );
        }
        console.log(`🔥 Hot multi-coin X link alert: ${tl.url} (${tl.count})`);
        break;
      }
      for (const hw of clusters.hotWords || []) {
        if (hw.count < 4) continue;
        const last = alertedHotWords.get(hw.word) || 0;
        if (now - last < 2 * 60 * 60 * 1000) continue;
        alertedHotWords.set(hw.word, now);

        // Auto-verify spike on X/Twitter via XFlux (1 call, respects daily cap)
        let xStatus = "X check skipped";
        let xPreview = ""; let spikeItems = [];
        const apiKey = (process.env.XFLUX_API_KEY || "").trim();
        const today = new Date().toISOString().slice(0, 10);
        if (xfluxIdeaUsage.day !== today) {
          xfluxIdeaUsage.day = today;
          xfluxIdeaUsage.count = 0;
        }
        if (Date.now() < xfluxBackoffUntil) { xStatus = "X verify skipped (429 cooldown)"; } else if (apiKey && xfluxIdeaUsage.count < IDEA_XFLUX_DAILY_CAP) {
          try {
            xfluxIdeaUsage.count += 1;
            const baseUrl = (process.env.XFLUX_BASE_URL || "https://www.xfluxapi.com/api/v1").trim().replace(/\/+$/, "");
            if (baseUrl) {
              const res = await axios.get(`${baseUrl}/search`, {
                params: { q: `${hw.word} (meme OR coin OR solana)`, limit: 10 },
                headers: { Authorization: `Bearer ${apiKey}` },
                timeout: 12000,
              });
              const rawItems = Array.isArray(res.data?.data) ? res.data.data : []; const kwLower = String(hw.word || "").toLowerCase(); const items = kwLower ? rawItems.filter((t) => String(t?.text || "").toLowerCase().includes(kwLower)) : rawItems;
              spikeItems = [...items].sort((a, b) => getTweetStats(b).score - getTweetStats(a).score); const viralSpikeItems = spikeItems.filter(isViralTweet); spikeItems = viralSpikeItems; const countLabel = viralSpikeItems.length >= 10 ? "10+" : String(viralSpikeItems.length);
              const verdict =
                viralSpikeItems.length >= 5
                  ? "REAL X BUZZ"
                  : viralSpikeItems.length >= 1
                    ? "LIGHT X BUZZ"
                    : "NO X BUZZ (possible coin spam)";
              xStatus = viralSpikeItems.length >= 1 ? `${verdict} (${countLabel} posts)` : "NO VIRAL X BUZZ yet (skipped low-like posts)";
              const topPosts = viralSpikeItems
                .slice(0, 2)
                .map((t) => {
                  const text = String(t?.text || "").replace(/\s+/g, " ").trim().slice(0, 140);
                  const rawUrl = String(t?.url || t?.link || "").trim();
                  const username = String(t?.author?.username || t?.username || "").replace(/^@/, "");
                  const id = String(t?.id || t?.tweet_id || "").trim();
                  const xDomain = "https:" + "//x.com";
                  const url = /^https?:\/\//i.test(rawUrl)
                    ? rawUrl
                    : username && id
                      ? `${xDomain}/${username}/status/${id}`
                      : id
                        ? `${xDomain}/i/web/status/${id}`
                        : "";
                  return /^https?:\/\//i.test(url)
                    ? `• (${fmtShortNum(getTweetStats(t).likes)} likes | ${fmtShortNum(getTweetStats(t).retweets)} RTs) ${escapeHtml(text)} (<a href="${escapeHtml(url)}">post</a>)`
                    : `• (${fmtShortNum(getTweetStats(t).likes)} likes | ${fmtShortNum(getTweetStats(t).retweets)} RTs) ${escapeHtml(text)}`;
                })
                .filter(Boolean);
              if (topPosts.length) xPreview = `\n<b>Top X Posts:</b>\n${topPosts.join("\n")}`;
            } else {
              xStatus = "Set XFLUX_BASE_URL or check /xcheck " + escapeHtml(hw.word);
            }
          } catch (xErr) {
            const xStatusNum = xErr.response?.status; const xBodySnippet = (typeof xErr.response?.data === "string" ? xErr.response.data : JSON.stringify(xErr.response?.data || "")).replace(/\s+/g, " ").trim().slice(0, 160); console.warn("IdeaHunter XFlux spike warning:", xStatusNum || xErr.message, xBodySnippet ? "| " + xBodySnippet : ""); if (xStatusNum === 429) xfluxBackoffUntil = Date.now() + 30 * 60 * 1000; xStatus = `X verify failed (${xStatusNum || "error"})`;
          }
        }
        const w = hw.word.toUpperCase(); const xContextText = [xPreview, ...spikeItems.slice(0, 4).map((t) => String(t?.text || ""))].join(" ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim(); const authorHandles = []; let firstSpikeTweetId = null; for (const t of spikeItems) { const rawUrl = String(t?.url || t?.link || ""); if (!firstSpikeTweetId) firstSpikeTweetId = extractTweetId(rawUrl); const urlMatch = rawUrl.match(/https?:\/\/(?:www\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{2,15})\/status\//i); const uname = String(t?.username || t?.author_username || t?.author?.username || t?.user?.screen_name || (urlMatch ? urlMatch[1] : "")).replace(/^@/, "").trim(); if (uname && !/^(i|web|home|search)$/i.test(uname)) authorHandles.push("@" + uname); } const textMentions = xContextText.match(/@[A-Za-z0-9_]{2,15}/g) || []; const foundHandles = [...new Set([...authorHandles, ...textMentions])].slice(0, 4); const spikeTemplates = [`Everyone suddenly has an opinion on ${w} today. Real runner or just timeline noise?`, `Saw ${w} pop up ${hw.count} times across @solana feeds in the last 24h. Keeping it on the watchlist.`, `Funny how fast the timeline latches onto ${w}. Half the game is just spotting the vibe early.`, `Not chasing anything blindly, just watching if ${w} actually holds attention past tonight.`, `Another day in the trenches, another ${w} wave. Checking @dexscreener before believing the hype.`, `${w} mentions are warming up fast. Worth watching the culture around it — not just the candles.`, `Feels like ${w} came out of nowhere on @solana today. Let's see if real volume shows up.`, `Quick gut check on ${w} — organic meme energy or a 2-hour meta?`]; const hashIdx = w.split("").reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % spikeTemplates.length; let spikePost = spikeTemplates[hashIdx]; const spikeReplies = [`Wild how fast this one caught on today.`, `Watching to see if the vibe actually sticks.`, `Early attention is interesting — execution is everything though.`, `Fair take, curious how this plays out tonight.`]; let spikeReply = spikeReplies[hashIdx % spikeReplies.length]; const aiMeme = await generateFunnyMemePost(w, xContextText, foundHandles); const safetySkipped = Boolean(aiMeme && aiMeme.tweet === ""); if (!safetySkipped && aiMeme && aiMeme.tweet) { spikePost = aiMeme.tweet; spikeReply = aiMeme.reply || spikeReply; }

        await bot.sendMessage(
          chatId,
          `<b>📈 LIVE MARKET TREND SPIKE</b>\nKeyword: <b>${escapeHtml(hw.word.toUpperCase())}</b>\nMentions (24h Solana): <b>${hw.count}</b>\n<b>X Check:</b> ${xStatus}${xPreview}\n
${safetySkipped ? "<i>No safe meme generated (sensitive/abusive post skipped)</i>" : "<b>😂 Ready Meme Post:</b>"}
${safetySkipped ? "" : "<code>" + escapeHtml(spikePost) + "</code>"}
${safetySkipped ? "" : "<i>(Verify original source & brand risk before launching)</i>"}`,
          { parse_mode: "HTML", disable_web_page_preview: true, ...(safetySkipped ? {} : (() => { const rm = buildPostToXMarkup(spikePost, "", firstSpikeTweetId, spikeReply); return rm ? { reply_markup: rm } : {}; })()) }
        );
        console.log(`📈 Market trend spike alert: ${hw.word} (${hw.count}) -> ${xStatus}`);
        break;
      }
    } catch (err) {
      console.warn("IdeaHunter 1m market scan warning:", err.message);
    } finally {
      marketTimerRunning = false;
    }
  }, 60 * 1000);
  console.log("📈 Live Market Trend Scanner enabled (every 1m)");
}

module.exports = {
  generateMemeIdeasReport,
  startIdeaAutoDigest,
};

'use strict';

/**
 * insiderRadar.js — X_INSIDER_ONLY mode for memecoin-agent
 *
 * Read-only X/Twitter insider tracker (all other scanners stay OFF):
 *  1) Tracks 146+ insider accounts (Tier 1 Core + Tier 2 Rotating batches)
 *     - Detects tweets, reposts, quote tweets, $TICKERs, Pump.fun links & Solana CAs
 *  2) Tracks REPLY-BACKS / mentions to @orangzeb_9 (process.env.MY_X_HANDLE)
 *     - Alerts immediately when someone replies to your comment
 *     - Drafts a warm, natural follow-up human reply so the conversation keeps going
 *  3) Telegram admin commands (restricted to TELEGRAM_CHAT_ID):
 *     /add @handle [1|2], /del @handle, /tier @handle 1|2, /list, /check @handle, /radar status|pause|resume
 *
 * Safety:
 *  - 100% read-only on X (no auto-reply, no auto-repost, no wallet/keys)
 *  - Zero hardcoded secrets
 */

const fs = require('fs');
const path = require('path');

const MY_X_HANDLE = String(process.env.MY_X_HANDLE || 'orangzeb_9').replace(/^@+/, '').trim();
const XFLUX_DAILY_CAP = Number(process.env.XFLUX_DAILY_CAP || 120);
const TIER1_INTERVAL_MS = Number(process.env.INSIDER_TIER1_INTERVAL_MS || 20 * 60 * 1000);
const TIER2_BATCH_SIZE = Number(process.env.INSIDER_TIER2_BATCH_SIZE || 18);
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
const ALLOWED_CHAT_ID = String(process.env.TELEGRAM_CHAT_ID || '').trim();
const SEED_PATH = path.join(__dirname, 'insider_watchlist_146.json');

const TICKER_RE = /\$[A-Za-z][A-Za-z0-9_]{1,14}\b/g;
const SOL_CA_RE = /\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g;
const PUMPFUN_RE = /https?:\/\/(?:www\.)?pump\.fun\/(?:coin\/)?([1-9A-HJ-NP-Za-km-z]{32,44})/gi;

let paused = false;
let quotaDay = todayUtc();
let quotaUsed = 0;

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function resetQuotaIfNewDay() {
  const now = todayUtc();
  if (now !== quotaDay) {
    quotaDay = now;
    quotaUsed = 0;
  }
}

function normalizeHandle(raw) {
  return String(raw || '')
    .trim()
    .replace(/^https?:\/\/(?:www\.)?(?:x|twitter)\.com\//i, '')
    .replace(/^@+/, '')
    .split(/[/?#\s]/)[0]
    .replace(/[^A-Za-z0-9_]/g, '');
}

function extractCoins(text) {
  const src = String(text || '');
  const tickers = [...new Set((src.match(TICKER_RE) || []).map((t) => t.toUpperCase()))].slice(0, 5);
  const cas = [];

  let m;
  while ((m = PUMPFUN_RE.exec(src)) !== null) {
    cas.push(m[1]);
  }
  const rawCas = src.match(SOL_CA_RE) || [];
  for (const c of rawCas) {
    if (c.endsWith('pump') || c.length >= 43) cas.push(c);
  }
  return {
    tickers,
    cas: [...new Set(cas)].slice(0, 3),
  };
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function isBannedContent(text) {
  const lower = String(text || '').toLowerCase();
  const blocked = [
    'racial slur', 'n-word', 'kill yourself', 'suicide',
    'vote for', 'election fraud', 'jihad', 'infidel',
  ];
  return blocked.some((w) => lower.includes(w));
}

async function initInsiderTables(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS insider_accounts (
      handle VARCHAR(64) NOT NULL PRIMARY KEY,
      tier TINYINT NOT NULL DEFAULT 2,
      added_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_checked_at TIMESTAMP NULL DEFAULT NULL,
      last_tweet_id VARCHAR(64) NULL DEFAULT NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS insider_seen_tweets (
      tweet_id VARCHAR(64) NOT NULL PRIMARY KEY,
      handle VARCHAR(64) NOT NULL,
      kind VARCHAR(16) NOT NULL DEFAULT 'post',
      seen_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);

    const [syncCheck] = await pool.query(
    'INSERT IGNORE INTO insider_seen_tweets (tweet_id, handle, kind) VALUES (?, ?, ?)',
    ['__elite_sync_v1__', 'system', 'meta']
  );
  if (syncCheck.affectedRows > 0 && fs.existsSync(SEED_PATH)) {
    const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
    const elite = (seed.tier1_core_20 || []).map((h) => normalizeHandle(h)).filter(Boolean);
    if (elite.length > 0) {
      await pool.query('DELETE FROM insider_accounts WHERE handle NOT IN (?)', [elite]);
      const rows = elite.map((h) => [h, 1]);
      await pool.query(
        'INSERT INTO insider_accounts (handle, tier) VALUES ? ON DUPLICATE KEY UPDATE tier = 1',
        [rows]
      );
      console.log(`Synced MySQL watchlist to ${elite.length} elite leaderboard insiders.`);
    }
  }
}

async function callGroq(prompt, fallback, model = GROQ_MODEL) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return fallback;

  const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      temperature: 0.75,
      max_tokens: 450, reasoning_effort: 'low',
      messages: [{ role: 'user', content: prompt }],
    }),
  });

  if (!res.ok) { console.error('[insiderRadar] Groq HTTP ' + res.status + ' (' + model + ')'); if (model !== 'openai/gpt-oss-120b') return callGroq(prompt, fallback, 'openai/gpt-oss-120b'); return fallback; }
  const data = await res.json();
  let reply = String(data?.choices?.[0]?.message?.content || '').trim();
  reply = reply.replace(/^["'`]+|["'`]+$/g, '').replace(/#\w+/g, '').replace(/\s+/g, ' ').trim();
  if (!reply) { console.error('[insiderRadar] Groq empty reply (' + model + ')'); if (model !== 'openai/gpt-oss-120b') return callGroq(prompt, fallback, 'openai/gpt-oss-120b'); return fallback; } return reply.length > 180 ? fallback : reply;
}

/**
 * Draft ONE natural, friendly human reply to an insider's tweet/repost.
 */
async function draftHumanReply({ handle, tweetType, tweetText, tickers }) {
  const prompt = [
    'You write ONE ultra-natural reply to an X/Twitter post by a crypto insider.',
    'Goal: sound like a sharp, friendly human trader peer so they genuinely want to reply back.',
    '',
    'Strict rules:',
    '- Output ONLY the reply text (no quotes, no labels).',
    '- Length: 7 to 16 words max. Casual, warm, curious or lightly witty.',
    '- Include ONE light open-ended question or relatable specific observation tied directly to their exact tweet.',
    '- NO hashtags (#), NO emoji spam (0 or max 1), NO "ser", NO "LFG", NO "great call", NO "agree", NO "gm", NO begging for follows.',
    '- Never mention bots/AI or shill any coin/link.',
    '- Avoid race, religion, politics, slurs, or profanity.',
    '',
    `Author: @${handle} (${tweetType})`,
    tickers.length ? `Coins mentioned: ${tickers.join(', ')}` : 'Coins mentioned: none',
    `Tweet: ${tweetText.slice(0, 600)}`,
  ].join('\n');

  return callGroq(prompt, 'Interesting take — what made you spot this one early?');
}

/**
 * Draft ONE warm follow-up reply when someone REPLIES BACK to @orangzeb_9.
 */
async function draftFollowUpReply({ handle, theirReply }) {
  const prompt = [
    `Someone (@${handle}) just replied to my comment on X/Twitter.`,
    'Write ONE friendly, natural follow-up reply to keep the conversation going like a real friend.',
    '',
    'Strict rules:',
    '- Output ONLY the reply text (no quotes, no labels).',
    '- Length: 6 to 16 words max. Warm, relaxed, human peer tone.',
    '- Acknowledge what they said and continue naturally with one light question or genuine thought.',
    '- NO hashtags (#), NO emoji spam, NO "ser", NO begging, NO shilling, NO AI/bot mention.',
    '',
    `Their reply to me: ${theirReply.slice(0, 600)}`,
  ].join('\n');

  return callGroq(prompt, 'Fair point, appreciate the reply — how are you playing it from here?');
}

async function sendInsiderAlert(sendTelegramFn, item) {
  const { handle, tweetId, tweetType, text, tickers, cas, replyDraft, isReplyBack } = item;
  const tweetUrl = `https://x.com/${encodeURIComponent(handle)}/status/${encodeURIComponent(tweetId)}`;
  const replyUrl = `https://x.com/intent/tweet?in_reply_to=${encodeURIComponent(tweetId)}&text=${encodeURIComponent(replyDraft)}`;

  const header = isReplyBack
    ? `<b>REPLY BACK!</b> @${escapeHtml(handle)} replied to @${escapeHtml(MY_X_HANDLE)}`
    : `<b>@${escapeHtml(handle)}</b> · <i>${escapeHtml(tweetType)}</i>`;

  const coinLine = tickers.length || cas.length
    ? `<b>Coin:</b> ${escapeHtml([...tickers, ...cas.map((c) => c.slice(0, 6) + '...' + c.slice(-4))].join(' · '))}\n`
    : '';

  const snippet = escapeHtml(text.replace(/\s+/g, ' ').slice(0, 260));
  const msg = [
    header,
    coinLine + `<i>${snippet}</i>`,
    '',
    `<b>${isReplyBack ? 'Follow-up Reply:' : 'Human Reply:'}</b>`,
    `<code>${escapeHtml(replyDraft)}</code>`,
  ].join('\n');

  await sendTelegramFn(msg, {
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: {
      inline_keyboard: [[
        { text: 'View on X', url: tweetUrl },
        { text: 'Reply on X', url: replyUrl },
      ]],
    },
  });
}

async function searchXFlux(query, limit = 20) {
  resetQuotaIfNewDay();
  if (!query || quotaUsed >= XFLUX_DAILY_CAP) return [];

  const apiKey = process.env.XFLUX_API_KEY;
  const baseUrl = process.env.XFLUX_BASE_URL || 'https://www.xfluxapi.com/api/v1';
  if (!apiKey) return [];

  const url = `${baseUrl}/search?q=${encodeURIComponent(query)}&limit=${limit}`;
  quotaUsed += 1;

  const res = await fetch(url, {
    headers: { 'Authorization': `Bearer ${apiKey}` },
  });
  if (!res.ok) return [];

  const json = await res.json();
  const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.tweets) ? json.tweets : []);
  return list.map((t) => ({
    tweetId: String(t.id || t.tweet_id || ''),
    handle: normalizeHandle(t?.author?.username || t.author_username || t.username || t.user?.screen_name || ''),
    text: String(t.text || t.full_text || ''),
    tweetType: t.is_retweet ? 'Repost' : (t.is_quote ? 'Quote' : 'Tweet'),
  })).filter((t) => t.tweetId && t.handle && t.text);
}

/**
 * Scan one batch of insider accounts (Tier 1 or Tier 2).
 */
async function runInsiderCycle(pool, sendTelegramFn, tier = 1) {
  if (paused) return { skipped: 'paused' };
  resetQuotaIfNewDay();
  if (quotaUsed >= XFLUX_DAILY_CAP) return { skipped: 'quota_cap' };

  const [rows] = await pool.query(
    'SELECT handle FROM insider_accounts WHERE tier = ? ORDER BY COALESCE(last_checked_at, "1970-01-01") ASC',
    [tier]
  );
  if (!rows.length) return { checked: 0, alerted: 0 };

  const batch = rows.map((r) => r.handle).slice(0, tier === 2 ? TIER2_BATCH_SIZE : 20);
  const query = batch.map((h) => `from:${h}`).join(' OR ');
  const tweets = await searchXFlux(query, 20);

  let alerted = 0;
  for (const t of tweets) {
    if (isBannedContent(t.text)) continue;
const trimmed = t.text.trim();
    const hasCoin = TICKER_RE.test(trimmed) || SOL_CA_RE.test(trimmed);
    TICKER_RE.lastIndex = 0; SOL_CA_RE.lastIndex = 0;
    if (trimmed.startsWith('@') && trimmed.length < 55 && !hasCoin) continue;
    
    const [ins] = await pool.query(
      'INSERT IGNORE INTO insider_seen_tweets (tweet_id, handle, kind) VALUES (?, ?, ?)',
      [t.tweetId, t.handle, 'post']
    );
    if (ins.affectedRows === 0) continue;

    const { tickers, cas } = extractCoins(t.text);
    const replyDraft = await draftHumanReply({
      handle: t.handle,
      tweetType: t.tweetType,
      tweetText: t.text,
      tickers,
    });

    await sendInsiderAlert(sendTelegramFn, { ...t, tickers, cas, replyDraft, isReplyBack: false });
    alerted += 1;
    await new Promise((r) => setTimeout(r, 1200));
  }

  await pool.query(
    'UPDATE insider_accounts SET last_checked_at = NOW() WHERE handle IN (?)',
    [batch]
  );

  return { checked: batch.length, alerted, quotaUsed, quotaCap: XFLUX_DAILY_CAP };
}

/**
 * Check if anyone replied back to MY_X_HANDLE (@orangzeb_9) and send a follow-up reply draft.
 */
async function checkReplyBacks(pool, sendTelegramFn) {
  if (paused || !MY_X_HANDLE) return { skipped: true };
  resetQuotaIfNewDay();
  if (quotaUsed >= XFLUX_DAILY_CAP) return { skipped: 'quota_cap' };

  const mentions = await searchXFlux(`to:${MY_X_HANDLE}`, 15);
  let alerted = 0;

  for (const t of mentions) {
    if (t.handle.toLowerCase() === MY_X_HANDLE.toLowerCase()) continue;
    if (isBannedContent(t.text)) continue;

    const [ins] = await pool.query(
      'INSERT IGNORE INTO insider_seen_tweets (tweet_id, handle, kind) VALUES (?, ?, ?)',
      [t.tweetId, t.handle, 'reply_back']
    );
    if (ins.affectedRows === 0) continue;

    const { tickers, cas } = extractCoins(t.text);
    const replyDraft = await draftFollowUpReply({
      handle: t.handle,
      theirReply: t.text,
    });

    await sendInsiderAlert(sendTelegramFn, { ...t, tickers, cas, replyDraft, isReplyBack: true });
    alerted += 1;
  }

  return { checked: mentions.length, alerted, quotaUsed, quotaCap: XFLUX_DAILY_CAP };
}

/**
 * Telegram command handler: /add, /del, /remove, /tier, /list, /check, /radar
 */
async function handleInsiderCommand(pool, sendTelegramFn, chatId, rawText) {
  if (ALLOWED_CHAT_ID && String(chatId) !== ALLOWED_CHAT_ID) {
    return false;
  }

  const parts = String(rawText || '').trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase().split('@')[0];

  if (cmd === '/add') {
    const handle = normalizeHandle(parts[1]);
    const tier = parts[2] === '1' ? 1 : 2;
    if (!handle) {
      await sendTelegramFn('Use: /add @username [1|2]');
      return true;
    }
    await pool.query(
      'INSERT INTO insider_accounts (handle, tier) VALUES (?, ?) ON DUPLICATE KEY UPDATE tier = VALUES(tier)',
      [handle, tier]
    );
    await sendTelegramFn(`Added @${handle} to Tier ${tier}.`);
    return true;
  }

  if (cmd === '/del' || cmd === '/remove') {
    const handle = normalizeHandle(parts[1]);
    if (!handle) {
      await sendTelegramFn('Use: /del @username');
      return true;
    }
    const [res] = await pool.query('DELETE FROM insider_accounts WHERE handle = ?', [handle]);
    await sendTelegramFn(res.affectedRows ? `Removed @${handle}.` : `@${handle} list mein nahi mila.`);
    return true;
  }

  if (cmd === '/tier') {
    const handle = normalizeHandle(parts[1]);
    const tier = parts[2] === '1' ? 1 : (parts[2] === '2' ? 2 : null);
    if (!handle || !tier) {
      await sendTelegramFn('Use: /tier @username 1  (ya 2)');
      return true;
    }
    const [res] = await pool.query('UPDATE insider_accounts SET tier = ? WHERE handle = ?', [tier, handle]);
    await sendTelegramFn(res.affectedRows ? `Moved @${handle} to Tier ${tier}.` : `@${handle} list mein nahi mila.`);
    return true;
  }

  if (cmd === '/list') {
    const [t1] = await pool.query('SELECT handle FROM insider_accounts WHERE tier = 1 ORDER BY handle ASC');
    const [[{ t2Count }]] = await pool.query('SELECT COUNT(*) AS t2Count FROM insider_accounts WHERE tier = 2');
    const lines = [
      `<b>Tier 1 Core (${t1.length}):</b>`,
      t1.map((r) => `@${r.handle}`).join(', ') || 'None',
      '',
      `<b>Tier 2 Rotating:</b> ${t2Count} accounts`,
      `<b>Reply-Back Watch:</b> @${MY_X_HANDLE}`,
      `<b>Total:</b> ${t1.length + t2Count} accounts`,
    ];
    await sendTelegramFn(lines.join('\n'), { parse_mode: 'HTML' });
    return true;
  }

  if (cmd === '/check') {
    const handle = normalizeHandle(parts[1]);
    if (!handle) {
      await sendTelegramFn('Use: /check @username');
      return true;
    }
    const tweets = await searchXFlux(`from:${handle}`, 5);
    if (!tweets.length) {
      await sendTelegramFn(`@${handle}: Koi nayi tweet nahi mili (ya API quota khatam).`);
      return true;
    }
    const t = tweets[0];
    const { tickers, cas } = extractCoins(t.text);
    const replyDraft = await draftHumanReply({
      handle: t.handle,
      tweetType: t.tweetType,
      tweetText: t.text,
      tickers,
    });
    await sendInsiderAlert(sendTelegramFn, { ...t, tickers, cas, replyDraft, isReplyBack: false });
    return true;
  }

  if (cmd === '/radar') {
    const sub = (parts[1] || 'status').toLowerCase();
    if (sub === 'pause') {
      paused = true;
      await sendTelegramFn('Insider Radar paused.');
      return true;
    }
    if (sub === 'resume') {
      paused = false;
      await sendTelegramFn('Insider Radar resumed.');
      return true;
    }
    resetQuotaIfNewDay();
    const [[{ total }]] = await pool.query('SELECT COUNT(*) AS total FROM insider_accounts');
    await sendTelegramFn(
      `Status: ${paused ? 'PAUSED' : 'RUNNING'}\nAccounts: ${total}\nReply-Back Watch: @${MY_X_HANDLE}\nAPI Today: ${quotaUsed}/${XFLUX_DAILY_CAP}\nTier 1 Interval: ${Math.round(TIER1_INTERVAL_MS / 60000)}m`
    );
    return true;
  }

  return false;
}

module.exports = {
  initInsiderTables,
  runInsiderCycle,
  checkReplyBacks,
  handleInsiderCommand,
  draftHumanReply,
  draftFollowUpReply,
  extractCoins,
  normalizeHandle, MY_X_HANDLE,
};

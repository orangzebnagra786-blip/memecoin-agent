const TelegramBot = require("node-telegram-bot-api");
const db = require("./config/db");
const {
  initInsiderTables,
  runInsiderCycle,
  checkReplyBacks,
  handleInsiderCommand,
  MY_X_HANDLE,
} = require("./services/insiderRadar");
const { WalletTracker } = require("./services/walletTracker");

const X_INSIDER_ONLY = process.env.X_INSIDER_ONLY !== "false";
const ALLOWED_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim();

const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, {
  polling: true,
});

const pool = db.promise();

const sendToOwner = (text, options = {}) => {
  if (!ALLOWED_CHAT_ID) return Promise.resolve();
  return bot.sendMessage(ALLOWED_CHAT_ID, text, options);
};

const walletTracker = new WalletTracker({
  pool,
  sendTelegram: (msg) => sendToOwner(msg, { parse_mode: "Markdown" }),
});

bot.on("message", async (msg) => {
  try {
    const text = (msg.text || "").trim();
    if (!text.startsWith("/")) return;
    const chatId = msg.chat.id;

    // Read-only Solana Wallet Tracker commands (/wallets, /addwallet, /holders, /scorecard, /blacklist)
    const isOwner = !ALLOWED_CHAT_ID || String(chatId) === String(ALLOWED_CHAT_ID);
    if (isOwner && walletTracker.initialized) {
      const trackerReply = await walletTracker.handleTelegramCommand(text);
      if (trackerReply) {
        await bot.sendMessage(chatId, trackerReply, { parse_mode: "Markdown" });
        return;
      }
    }

    await handleInsiderCommand(
      pool,
      (replyText, opts = {}) => bot.sendMessage(chatId, replyText, opts),
      chatId,
      text
    );
  } catch (err) {
    console.error("Insider command error:", err.message);
  }
});

const TIER1_MS = Math.max(60000, Number(process.env.INSIDER_TIER1_INTERVAL_MS || 20 * 60 * 1000));
const TIER2_MS = Math.max(60000, Number(process.env.INSIDER_TIER2_INTERVAL_MS || 30 * 60 * 1000));
const REPLY_MS = Math.max(60000, Number(process.env.INSIDER_REPLY_INTERVAL_MS || 15 * 60 * 1000));

(async () => {
  try {
    await initInsiderTables(pool);
    console.log(`Insider Radar initialized (mode=${X_INSIDER_ONLY ? "X_INSIDER_ONLY" : "FULL"}, replyWatch=@${MY_X_HANDLE})`);

    setTimeout(() => runInsiderCycle(pool, sendToOwner, 1).catch((e) => console.error("Tier1 init:", e.message)), 15000);
    setTimeout(() => checkReplyBacks(pool, sendToOwner).catch((e) => console.error("ReplyBack init:", e.message)), 30000);

    setInterval(() => runInsiderCycle(pool, sendToOwner, 1).catch((e) => console.error("Tier1:", e.message)), TIER1_MS);
    setInterval(() => runInsiderCycle(pool, sendToOwner, 2).catch((e) => console.error("Tier2:", e.message)), TIER2_MS);
    setInterval(() => checkReplyBacks(pool, sendToOwner).catch((e) => console.error("ReplyBack:", e.message)), REPLY_MS);
  } catch (err) {
    console.error("Insider Radar startup error:", err.message);
  }

  try {
    const info = await walletTracker.init();
    console.log("[WalletTracker] READY:", info);
  } catch (err) {
    console.error("[WalletTracker] INIT ERR:", err.message);
  }
})();

if (!X_INSIDER_ONLY) {
  const { startIdeaAutoDigest } = require("./services/Ideahunter");
  startIdeaAutoDigest(bot);
}

console.log(`Telegram Bot Running (${X_INSIDER_ONLY ? "X_INSIDER_ONLY" : "FULL"})...`);

module.exports = { bot, walletTracker };

require("dotenv").config();

const express = require("express");
const cors = require("cors");

const X_INSIDER_ONLY = process.env.X_INSIDER_ONLY !== "false";

require("./config/db");
const { walletTracker } = require("./telegrambot");

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));
app.use(express.static("public"));

app.get("/", (req, res) => {
  res.sendFile(__dirname + "/public/landing.html");
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    mode: X_INSIDER_ONLY ? "X_INSIDER_ONLY" : "FULL",
    walletTrackerReady: Boolean(walletTracker && walletTracker.initialized),
  });
});

// Read-only Helius Enhanced Webhook endpoint (shared live cache with Telegram /addwallet)
app.post("/webhooks/helius", (req, res) => walletTracker.handleHeliusWebhook(req, res));

if (!X_INSIDER_ONLY) {
  const cron = require("node-cron");
  const apiRoutes = require("./routes/api");
  const scan = require("./services/scanner");
  const topGainersRoute = require("./routes/topGainers");
  const updatePortfolio = require("./services/portfolioTracker");
  const { startPumpfunFeed } = require("./services/pumpfun");

  startPumpfunFeed();
  app.use("/api/top-gainers", topGainersRoute);
  app.use("/api", apiRoutes);

  (async () => {
    try {
      await scan();
      await updatePortfolio();
    } catch (err) {
      console.error("INITIAL SCAN ERROR:", err.message);
    }
  })();

  cron.schedule("*/5 * * * *", async () => {
    try {
      await scan();
      await updatePortfolio();
    } catch (err) {
      console.error("SCAN ERROR:", err.message);
    }
  });
} else {
  console.log("X_INSIDER_ONLY mode active: scanner, pumpfun feed, and portfolio tracker are OFF.");
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running on port ${PORT} (${X_INSIDER_ONLY ? "X_INSIDER_ONLY" : "FULL"})`);
});

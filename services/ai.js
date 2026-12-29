require("dotenv").config();

const Groq = require("groq-sdk");

const groq = new Groq({
    apiKey: process.env.GROQ_API_KEY
});

const aiCache = new Map();
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;
async function analyzeToken(token) {

    try {
        const cacheKey = String(token.token_address || token.symbol || "").toLowerCase();
        const cached = cacheKey ? aiCache.get(cacheKey) : null;
        if (cached && cached.expiresAt > Date.now()) {
            return cached.text;
        }

        const prompt = `
Anda adalah analis memecoin Solana profesional gunakan bahasa inggris.
Write strictly in English only. Never mix in words from other languages.
Rules Analisis:

- Liquidity > 20,000 USD = Positif
- Volume > 10,000 USD = Positif
- Holders > 100 = Positif
- Top Holder < 3% = Sangat Sehat
- Top Holder 3% - 10% = Cukup Sehat
- Top Holder > 20% = Risiko Tinggi

Data Token:

Symbol: ${token.symbol}
Liquidity: ${token.liquidity}
Volume: ${token.volume}
MCAP: ${token.mcap}
Holders: ${token.holders}
Top Holder: ${token.top_holder}%
Score: ${token.score}

Tugas:

1. Analisis kekuatan token.
2. Jelaskan risiko utama.
3. Tentukan Risk Level (LOW/MEDIUM/HIGH).

Format output WAJIB:

Summary:
...

Risk:
LOW/MEDIUM/HIGH

Maksimal 50 kata.
`;

        const completion =
            await groq.chat.completions.create({
                model: "openai/gpt-oss-20b",
                messages: [
                    {
                        role: "system",
                        content:
                            "Anda adalah analis memecoin Solana yang fokus pada liquidity, volume, holder distribution, dan market cap."
                    },
                    {
                        role: "user",
                        content: prompt
                    }
                ],
                temperature: 0.3,
                reasoning_effort: "low",
                max_tokens: 800
            });

        const result = completion.choices[0].message.content?.trim() || null;
        if (result && cacheKey) {
            if (aiCache.size > 500) {
                const oldestKey = aiCache.keys().next().value;
                aiCache.delete(oldestKey);
            }
            aiCache.set(cacheKey, { text: result, expiresAt: Date.now() + CACHE_TTL_MS });
        }
        return result;

    } catch (err) {

        console.error(
            "AI Error:",
            err.response?.data || err.message
        );

        const status = err.status || err.response?.status;
        if (status === 429) {
            return "Rate limit reached — retrying soon.";
        }
        return "Unavailable";
    }
}

module.exports = {
    analyzeToken
};

require("dotenv").config();

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const express = require("express");
const Database = require("better-sqlite3");
const { Telegraf, Markup } = require("telegraf");

const BOT_TOKEN = process.env.BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL;
const PORT = Number(process.env.PORT || 3000);

if (!BOT_TOKEN) {
  console.error("Missing BOT_TOKEN. Copy .env.example to .env and add your token.");
  process.exit(1);
}
if (!WEBAPP_URL || !WEBAPP_URL.startsWith("https://")) {
  console.error("Set WEBAPP_URL to your public HTTPS Mini App URL.");
  process.exit(1);
}

const dataDir = path.join(__dirname, "data");
fs.mkdirSync(dataDir, { recursive: true });
const db = new Database(path.join(dataDir, "topup.sqlite"));
db.pragma("journal_mode = WAL");
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    telegram_id TEXT PRIMARY KEY,
    username TEXT,
    balance INTEGER NOT NULL DEFAULT 1000
  );
  CREATE TABLE IF NOT EXISTS inventory (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    telegram_id TEXT NOT NULL,
    skin_name TEXT NOT NULL,
    rarity TEXT NOT NULL,
    estimated_value REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  );
`);

const CASES = [
  {
    id: "starter",
    name: "Starter Case",
    price: 0,
    description: "Бесплатный ознакомительный кейс",
    drops: [
      { name: "MP9 | Sand Dashed", rarity: "Consumer", value: 0.05, weight: 55 },
      { name: "P250 | Metallic DDPAT", rarity: "Industrial", value: 0.12, weight: 28 },
      { name: "AK-47 | Safari Mesh", rarity: "Mil-Spec", value: 0.65, weight: 13 },
      { name: "AWP | Atheris", rarity: "Restricted", value: 4.50, weight: 4 }
    ]
  },
  {
    id: "neon",
    name: "Neon Case",
    price: 100,
    description: "Яркие скины в неоновом стиле",
    drops: [
      { name: "UMP-45 | Exposure", rarity: "Mil-Spec", value: 0.45, weight: 52 },
      { name: "Glock-18 | Moonrise", rarity: "Restricted", value: 1.80, weight: 30 },
      { name: "M4A1-S | Decimator", rarity: "Classified", value: 8.00, weight: 15 },
      { name: "★ Bowie Knife | Night", rarity: "Covert", value: 90.00, weight: 3 }
    ]
  },
  {
    id: "pro",
    name: "Pro Case",
    price: 250,
    description: "Кейс для коллекции виртуальных предметов",
    drops: [
      { name: "Galil AR | Signal", rarity: "Mil-Spec", value: 0.30, weight: 48 },
      { name: "USP-S | Cortex", rarity: "Restricted", value: 2.50, weight: 32 },
      { name: "AK-47 | Neon Rider", rarity: "Covert", value: 25.00, weight: 17 },
      { name: "★ Karambit | Doppler", rarity: "Rare Special", value: 350.00, weight: 3 }
    ]
  }
];

function verifyTelegramInitData(initData) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");

  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Math.abs(Date.now() / 1000 - authDate) > 86400) return null;

  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

  const secretKey = crypto.createHmac("sha256", "WebAppData").update(BOT_TOKEN).digest();
  const calculated = crypto.createHmac("sha256", secretKey).update(dataCheckString).digest("hex");
  const a = Buffer.from(calculated, "hex");
  const b = Buffer.from(hash, "hex");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    return JSON.parse(params.get("user") || "null");
  } catch {
    return null;
  }
}

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function requireTelegramUser(req, res, next) {
  const user = verifyTelegramInitData(req.get("X-Telegram-Init-Data") || "");
  if (!user || !user.id) return res.status(401).json({ error: "Открой TopUp через Telegram." });
  req.telegramUser = user;
  next();
}

function ensureUser(user) {
  const username = [user.first_name, user.last_name].filter(Boolean).join(" ") || user.username || "Игрок";
  db.prepare("INSERT OR IGNORE INTO users (telegram_id, username) VALUES (?, ?)").run(String(user.id), username);
  db.prepare("UPDATE users SET username = ? WHERE telegram_id = ?").run(username, String(user.id));
  return db.prepare("SELECT * FROM users WHERE telegram_id = ?").get(String(user.id));
}

app.get("/api/me", requireTelegramUser, (req, res) => {
  const user = ensureUser(req.telegramUser);
  const inventory = db.prepare(
    "SELECT skin_name, rarity, estimated_value, created_at FROM inventory WHERE telegram_id = ? ORDER BY id DESC LIMIT 30"
  ).all(String(req.telegramUser.id));
  res.json({ username: user.username, balance: user.balance, inventory, cases: CASES.map(({ drops, ...c }) => c) });
});

app.post("/api/open", requireTelegramUser, (req, res) => {
  const caseInfo = CASES.find(c => c.id === req.body.caseId);
  if (!caseInfo) return res.status(404).json({ error: "Кейс не найден." });

  const user = ensureUser(req.telegramUser);
  if (user.balance < caseInfo.price) return res.status(400).json({ error: "Недостаточно виртуальных монет." });

  const total = caseInfo.drops.reduce((sum, item) => sum + item.weight, 0);
  let roll = crypto.randomInt(1, total + 1);
  let drop = caseInfo.drops[0];
  for (const item of caseInfo.drops) {
    roll -= item.weight;
    if (roll <= 0) { drop = item; break; }
  }

  const tx = db.transaction(() => {
    db.prepare("UPDATE users SET balance = balance - ? WHERE telegram_id = ?").run(caseInfo.price, String(req.telegramUser.id));
    db.prepare(
      "INSERT INTO inventory (telegram_id, skin_name, rarity, estimated_value) VALUES (?, ?, ?, ?)"
    ).run(String(req.telegramUser.id), drop.name, drop.rarity, drop.value);
  });
  tx();

  const updated = db.prepare("SELECT balance FROM users WHERE telegram_id = ?").get(String(req.telegramUser.id));
  res.json({ drop: { name: drop.name, rarity: drop.rarity, estimatedValue: drop.value }, balance: updated.balance });
});

app.get("/health", (_req, res) => res.json({ ok: true, app: "TopUp" }));

const bot = new Telegraf(BOT_TOKEN);
bot.start(async (ctx) => {
  await ctx.reply(
    "Добро пожаловать в TopUp!\nОткрывай бесплатные виртуальные кейсы и собирай коллекцию. Предметы и цены здесь демонстрационные: реальной торговли и вывода нет.",
    Markup.inlineKeyboard([[Markup.button.webApp("Открыть TopUp", WEBAPP_URL)]])
  );
});
bot.catch((err) => console.error("Bot error:", err));

app.listen(PORT, () => console.log(`TopUp server listening on ${PORT}`));
bot.launch().then(() => console.log("TopUp Telegram bot started")).catch(console.error);

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));

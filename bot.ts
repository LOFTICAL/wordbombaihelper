import { createServer } from "node:http";
import { WordBomb } from "@wordbombio/sdk";

// TopShortical — chat-focused build
// Required Render environment variables:
//   WORDBOMB_KEY
//   GROQ_API_KEY
// Optional:
//   CREATE_ROOM=true
//   WORDBOMB_LANGUAGE=en-US (read by the SDK)

const BOT_NAME = "WordBoHelper";

const SYSTEM = `You are named WordBoHelper, your job is to help players when they lose a syllable prompt. 
This is a public helper and when a player loses, you will give 3 recommended answers for that prompt like example: 
A player loses a syllable prompt "HL", you respond with "Three reccomended answers for HL (player-name): Chlorine, Chlorophyll, Chloride. Hope you memorize these words
so you would survive longer! The bot should be helpful, glad, and always ready to help people from ultra-hard syllable prompts."`

const plain = (value: string) =>
  value
    .replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();

const lower = (value: string) => plain(value).toLowerCase();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// SDK versions may represent quoted/replied-to messages differently.
// This intentionally inspects reply/reference-shaped objects rather than
// assuming one undocumented property name or event schema.
function inspectReplyMetadata(message: unknown): { ids: Set<string>; texts: Set<string> } {
  const ids = new Set<string>();
  const texts = new Set<string>();
  const visited = new Set<object>();

  function walk(value: unknown, insideReplyContext: boolean, depth: number): void {
    if (depth > 6 || !isRecord(value) || visited.has(value)) return;
    visited.add(value);

    for (const [key, child] of Object.entries(value)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z]/g, "");
      const replyContext =
        insideReplyContext ||
        /(reply|reference|quoted|quote|original|parent|target)/.test(normalizedKey);

      if (replyContext && typeof child === "string") {
        if (/(^id$|messageid$|replytoid$|targetid$|referenceid$)/.test(normalizedKey)) {
          ids.add(child);
        }
        if (/(^text$|^content$|message$)/.test(normalizedKey) && child.trim()) {
          texts.add(lower(child));
        }
      }

      if (isRecord(child)) walk(child, replyContext, depth + 1);
      else if (Array.isArray(child)) {
        for (const item of child) walk(item, replyContext, depth + 1);
      }
    }
  }

  walk(message, false, 0);
  return { ids, texts };
}

// Some SDK versions may return a sent-message object from reply(); if so,
// capture its ID without relying on a particular return type.
function collectMessageIds(value: unknown): Set<string> {
  const ids = new Set<string>();
  const visited = new Set<object>();

  function walk(item: unknown, depth: number): void {
    if (depth > 5 || !isRecord(item) || visited.has(item)) return;
    visited.add(item);
    for (const [key, child] of Object.entries(item)) {
      const normalizedKey = key.toLowerCase().replace(/[^a-z]/g, "");
      if (typeof child === "string" && /^(id|messageid)$/.test(normalizedKey)) ids.add(child);
      if (isRecord(child)) walk(child, depth + 1);
      else if (Array.isArray(child)) for (const nested of child) walk(nested, depth + 1);
    }
  }

  walk(value, 0);
  return ids;
}

async function askAI(chat: string, isTwin: boolean): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error("GROQ_API_KEY is missing from the environment");

  const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: "openai/gpt-oss-20b",
      reasoning_effort: "low",
      messages: [
        { role: "system", content: SYSTEM },
        ...(isTwin ? [{ role: "system" as const, content: TWIN_SYSTEM }] : []),
        { role: "user", content: `Recent room chat:\n${chat}\n\nReply to the latest message only.` },
      ],
    }),
  });

  if (!response.ok) {
    throw new Error(`Groq ${response.status}: ${await response.text()}`);
  }

  const data = (await response.json()) as {
    choices?: { message?: { content?: string } }[];
  };

  return data.choices?.[0]?.message?.content?.trim() ?? "";
}

const bot = await WordBomb.connect({
  // Very fast typing; lower speed means less delay between characters.
  typing: { speed: 50, jitter: 0.05 },
  autoplay: { thinkMs: [600, 1800] },
  acceptFriends: true,
  followInvites: true,
});

// Keep short per-room context and the IDs/texts of TopShortical's own replies.
const histories = new Map<string, string[]>();
const busyRooms = new Set<string>();
const ownMessageIds = new Map<string, Set<string>>();
const ownReplyTexts = new Map<string, Set<string>>();

function rememberOwnReply(roomId: string, ids: Set<string>, text: string): void {
  const storedIds = ownMessageIds.get(roomId) ?? new Set<string>();
  for (const id of ids) storedIds.add(id);
  while (storedIds.size > 40) storedIds.delete(storedIds.values().next().value!);
  ownMessageIds.set(roomId, storedIds);

  const storedTexts = ownReplyTexts.get(roomId) ?? new Set<string>();
  storedTexts.add(lower(text));
  while (storedTexts.size > 20) storedTexts.delete(storedTexts.values().next().value!);
  ownReplyTexts.set(roomId, storedTexts);
}

function isReplyToTopShortical(roomId: string, message: unknown): boolean {
  const metadata = inspectReplyMetadata(message);
  const knownIds = ownMessageIds.get(roomId) ?? new Set<string>();
  const knownTexts = ownReplyTexts.get(roomId) ?? new Set<string>();

  for (const id of metadata.ids) if (knownIds.has(id)) return true;
  for (const text of metadata.texts) if (knownTexts.has(text)) return true;
  return false;
}

bot.on("chat.message", async (message) => {
  if (!message.from || message.from.isMe || message.from.isBot || message.whisper) return;

  const roomId = message.room.id;
  const roomHistory = histories.get(roomId) ?? [];
  histories.set(roomId, roomHistory);

  const playerName = message.from.name;
  const messageText = String(message.text ?? "");
  roomHistory.push(`${playerName}: ${messageText}`);
  roomHistory.splice(0, Math.max(0, roomHistory.length - 12));

  const addressedByName = lower(messageText).includes(BOT_NAME);
  const addressedByMention = Boolean(message.mentionsMe);
  const repliedToBot = isReplyToTopShortical(roomId, message);

  // Do not answer unrelated room chat or replies aimed at other players.
  if (!addressedByMention && !addressedByName && !repliedToBot) return;
  if (busyRooms.has(roomId)) return;

  busyRooms.add(roomId);
  try {
    const isTwin = lower(playerName) === TWIN_NAME;
    const reply = lower(await askAI(roomHistory.join("\n"), isTwin)).slice(0, 120);

    if (reply) {
      const sent = await message.reply(reply);
      rememberOwnReply(roomId, collectMessageIds(sent), reply);
      roomHistory.push(`${BOT_NAME}: ${reply}`);
      roomHistory.splice(0, Math.max(0, roomHistory.length - 12));
    }
  } catch (error) {
    console.error("TopShortical chat error:", error);
  } finally {
    busyRooms.delete(roomId);
  }
});

bot.on("room.closed", ({ room }) => {
  histories.delete(room.id);
  ownMessageIds.delete(room.id);
  ownReplyTexts.delete(room.id);
});

bot.on("error", (error) => console.error("WordBomb SDK error:", error));

// By default, wait for a friend invite so you can host the room.
if (process.env.CREATE_ROOM === "true" && bot.capabilities.seat) {
  const room = await bot.rooms.create({ mode: 0, multiLanguage: true });
  console.log(`Join room ${room.id}`);
} else {
  console.log("TopShortical is online and waiting for a friend invite");
}

// Render health check endpoint
createServer((_request, response) => {
  response.writeHead(200, { "Content-Type": "text/plain" });
  response.end("TopShortical is online");
}).listen(Number(process.env.PORT ?? 3000), "0.0.0.0");

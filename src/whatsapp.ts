import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { fetchEmails } from "./email";
import { buildDigest, chat } from "./ai";

// ── Suppress Baileys Signal-session internal logs ────────────────────────────
// Baileys calls console.log() internally for session crypto state dumps.
// In Bun, patching console.log is not enough — Bun routes all console output
// through process.stdout.write at the native level, so we patch that instead.
const _origWrite = process.stdout.write.bind(process.stdout);
(process.stdout as any).write = function (chunk: any, ...rest: any[]) {
  const str: string = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk);
  // Drop any line that starts with known Baileys session noise
  if (
    str.startsWith('Closing session:') ||
    str.startsWith('closed session') ||
    str.startsWith('set session') ||
    str.startsWith('get session') ||
    str.includes('SessionEntry {')      // catch mid-line variants too
  ) return true;                         // pretend we wrote it — keep stdout happy
  return _origWrite(chunk, ...rest);
};

const RECIPIENTS = (process.env.RECIPIENTS || '').split(',').map(s => s.trim()).filter(Boolean);

let sock: ReturnType<typeof makeWASocket> | null = null;
let _connected = false;

/** Returns true while the Baileys WebSocket is open */
export function isConnected() { return _connected; }

export async function connectWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState("auth_state");
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }) as any,
    printQRInTerminal: false,
  });

  sock.ev.on("connection.update", (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log("\n📱 Scan this QR code in WhatsApp → Linked Devices:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      _connected = false;
      const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
      if (statusCode === DisconnectReason.loggedOut) {
        console.log("❌ WhatsApp logged out. Delete auth_state/ and restart to re-scan QR.");
      } else {
        console.log(`⚠️  WhatsApp disconnected (code ${statusCode}) — reconnecting...`);
        connectWhatsApp();
      }
    } else if (connection === "open") {
      _connected = true;
      console.log("✅ WhatsApp connection opened successfully!");
    }
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const remoteJid = msg.key.remoteJid;
      if (!remoteJid) continue;

      const senderPhone = remoteJid.split("@")[0];
      if (RECIPIENTS.length > 0 && !RECIPIENTS.includes(senderPhone)) {
        console.log(`🚫 Ignored message from unauthorised number: ${senderPhone}`);
        continue;
      }

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        "";
      if (!text) continue;

      const cmd = text.toLowerCase().trim();
      console.log(`📬 Incoming from ${senderPhone}: "${text.substring(0, 60)}"`);

      if (cmd === "digest" || cmd === "summary") {
        await sock!.sendMessage(remoteJid, { text: "⏳ Fetching and summarising your emails..." });
        try {
          const emails = await fetchEmails();
          const digest = await buildDigest(emails);
          await sock!.sendMessage(remoteJid, { text: digest });
        } catch (err) {
          await sock!.sendMessage(remoteJid, { text: "❌ Error running digest. Check server logs." });
        }
      } else {
        const reply = await chat(senderPhone, text);
        await sock!.sendMessage(remoteJid, { text: reply });
      }
    }
  });
}

export async function broadcast(message: string) {
  if (!sock) {
    console.warn("⚠️  broadcast() called but WhatsApp socket not initialised yet.");
    return;
  }
  for (const recipient of RECIPIENTS) {
    const jid = `${recipient}@s.whatsapp.net`;
    try {
      await sock.sendMessage(jid, { text: message });
      console.log(`📤 Sent digest to ${jid}`);
    } catch (e) {
      console.error(`❌ Failed to send to ${jid}:`, e);
    }
  }
}

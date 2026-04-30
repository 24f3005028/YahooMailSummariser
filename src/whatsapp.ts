import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { fetchEmails } from "./email";
import { buildDigest, chat } from "./ai";

// ── Suppress Baileys Signal-session internal logs ────────────────────────
// Baileys’ libsignal implementation calls console.log with “Closing session:”
// and dumps the full SessionEntry object on every sent message.  We patch
// console.log once here to filter those out.  All other output is unaffected.
const _origLog = console.log.bind(console);
console.log = (...args: any[]) => {
  const first = typeof args[0] === 'string' ? args[0] : '';
  // Drop the noisy Baileys internal lines
  if (
    first.startsWith('Closing session:') ||
    first.startsWith('closed session') ||
    first.startsWith('set session') ||
    first.startsWith('get session')
  ) return;
  _origLog(...args);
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
      _origLog("\n📱 Scan this QR code in WhatsApp → Linked Devices:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      _connected = false;
      const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;

      if (statusCode === DisconnectReason.loggedOut) {
        _origLog("❌ WhatsApp logged out. Delete auth_state/ and restart to re-scan QR.");
      } else {
        _origLog(`⚠️  WhatsApp disconnected (code ${statusCode}) — reconnecting...`);
        connectWhatsApp();
      }
    } else if (connection === "open") {
      _connected = true;
      _origLog("✅ WhatsApp connection opened successfully!");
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
        _origLog(`🚫 Ignored message from unauthorised number: ${senderPhone}`);
        continue;
      }

      const text =
        msg.message?.conversation ||
        msg.message?.extendedTextMessage?.text ||
        "";
      if (!text) continue;

      const cmd = text.toLowerCase().trim();
      _origLog(`📬 Incoming from ${senderPhone}: "${text.substring(0, 60)}"`);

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
    _origLog("⚠️  broadcast() called but WhatsApp socket not initialised yet.");
    return;
  }
  for (const recipient of RECIPIENTS) {
    const jid = `${recipient}@s.whatsapp.net`;
    try {
      await sock.sendMessage(jid, { text: message });
      _origLog(`📤 Sent digest to ${jid}`);
    } catch (e) {
      _origLog(`❌ Failed to send to ${jid}:`, e);
    }
  }
}

import { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion } from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import { fetchEmails } from "./email";
import { buildDigest, chat } from "./ai";

// Ensure this contains valid IDs, format: "919XXXXXXXXX"
const RECIPIENTS = (process.env.RECIPIENTS || '').split(',').map(s => s.trim());

let sock: ReturnType<typeof makeWASocket>;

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
      console.log("Scan this QR code to connect to WhatsApp Web:");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      const shouldReconnect =
        (lastDisconnect?.error as any)?.output?.statusCode !==
        DisconnectReason.loggedOut;
      
      console.log(
        "WhatsApp Connection closed due to ",
        lastDisconnect?.error,
        ", reconnecting ",
        shouldReconnect
      );
      
      if (shouldReconnect) {
        connectWhatsApp();
      } else {
        console.log("Logged out. Please delete auth_state folder and restart to scan QR.");
      }
    } else if (connection === "open") {
      console.log("WhatsApp connection opened successfully!");
    }
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== 'notify') return;

    for (const msg of messages) {
      if (msg.key.fromMe) continue;

      const remoteJid = msg.key.remoteJid;
      if (!remoteJid) continue;

      const senderPhone = remoteJid.split('@')[0];
      if (RECIPIENTS.length > 0 && !RECIPIENTS.includes(senderPhone)) {
        continue; // unauthorized ignored
      }

      const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
      if (!text) continue;

      const cmd = text.toLowerCase().trim();

      if (cmd === 'digest' || cmd === 'summary') {
        await sock.sendMessage(remoteJid, { text: "⏳ Fetching and summarizing your emails..." });
        try {
            const emails = await fetchEmails();
            const digest = await buildDigest(emails);
            await sock.sendMessage(remoteJid, { text: digest });
        } catch(err) {
            await sock.sendMessage(remoteJid, { text: "Error running digest." });
        }
      } else {
        // Chat mode
        const reply = await chat(senderPhone, text);
        await sock.sendMessage(remoteJid, { text: reply });
      }
    }
  });
}

export async function broadcast(message: string) {
    if (!sock) return;
    for (const recipient of RECIPIENTS) {
        if (!recipient) continue;
        const jid = `${recipient}@s.whatsapp.net`;
        try {
            await sock.sendMessage(jid, { text: message });
            console.log(`Sent broadcast to ${jid}`);
        } catch (e) {
            console.error(`Failed to send to ${jid}`, e);
        }
    }
}
import { Elysia } from "elysia";
import cron from "node-cron";
import "dotenv/config";
import { connectWhatsApp, broadcast } from "./whatsapp";
import { fetchEmails } from "./email";
import { buildDigest } from "./ai";

// Start Elysia
const app = new Elysia()
  .get("/", () => "HS Traders Email Summarizer is running in the background.")
  .get("/trigger", async () => {
    console.log("Manual digest triggered via web interface...");
    try {
        const emails = await fetchEmails();
        const digest = await buildDigest(emails);
        await broadcast(digest);
        return `Success! Digest sent to WhatsApp:\n\n${digest}`;
    } catch (e: any
    ) {
        console.error("Manual digest failed", e);
        return `Failed to trigger digest: ${e.message}`;
    }
  })
  .listen(3000);

console.log(
  `🦊 Elysia is running at ${app.server?.hostname}:${app.server?.port}`
);

// Initialize WhatsApp
console.log("Starting WhatsApp...");
connectWhatsApp().catch(err => console.error(err));

// Schedule Digest
// Set to run every day at 8:00 AM IST
cron.schedule("0 8 * * *", async () => {
    console.log("Running scheduled email digest...");
    try {
        const emails = await fetchEmails();
        const digest = await buildDigest(emails);
        await broadcast(digest);
    } catch (e) {
        console.error("Scheduled digest failed", e);
    }
}, {
    timezone: "Asia/Kolkata"
});

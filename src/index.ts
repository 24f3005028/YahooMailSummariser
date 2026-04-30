import { Elysia, t } from "elysia";
import { swagger } from "@elysiajs/swagger";
import cron from "node-cron";
import "dotenv/config";
import { connectWhatsApp, broadcast, isConnected } from "./whatsapp";
import { fetchEmails } from "./email";
import { buildDigest, emailCache } from "./ai";

// ── Shared digest runner ─────────────────────────────────────────────────────
async function runDigest() {
  const emails = await fetchEmails();
  const digest = await buildDigest(emails);
  await broadcast(digest);
  return { emails, digest };
}

// ── Elysia app ────────────────────────────────────────────────────────────────
const app = new Elysia()

  // ── Swagger UI at /docs ───────────────────────────────────────────────────
  .use(
    swagger({
      path: "/docs",
      documentation: {
        info: {
          title: "HS Traders — Email Summariser",
          version: "1.0.51",
          description:
            "WhatsApp email digest agent for hstraders_amritsar@yahoo.com. " +
            "Use the **POST /trigger** endpoint to fire a digest immediately. " +
            "The scheduler runs automatically every day at **8:00 AM IST**.",
          contact: { name: "HS Traders", email: "hstraders_amritsar@yahoo.com" },
        },
        tags: [
          { name: "Digest",  description: "Trigger and inspect email digests" },
          { name: "Status",  description: "Health and connection checks" },
        ],
      },
    })
  )

  // ── Redirect root → Swagger UI ────────────────────────────────────────────
  .get("/", ({ redirect }) => redirect("/docs"), {
    detail: { hide: true },   // don't show this redirect in the docs
  })

  // ── GET /status ───────────────────────────────────────────────────────────
  .get("/status", () => ({
    status:      "running",
    whatsapp:    isConnected() ? "connected" : "disconnected",
    cachedEmails: emailCache.length,
    time:        new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
    nextDigest:  "08:00 IST daily",
  }), {
    detail: {
      tags:    ["Status"],
      summary: "Health check",
      description:
        "Returns the current server state: WhatsApp connection status, " +
        "number of emails cached in memory from the last digest run, " +
        "and current IST time.",
      responses: {
        200: {
          description: "Server is healthy",
          content: {
            "application/json": {
              example: {
                status:       "running",
                whatsapp:     "connected",
                cachedEmails: 12,
                time:         "30/04/2026, 08:00:00 am",
                nextDigest:   "08:00 IST daily",
              },
            },
          },
        },
      },
    },
  })

  // ── POST /trigger ─────────────────────────────────────────────────────────
  .post("/trigger", async () => {
    console.log("\n🔔 Manual digest triggered via Swagger UI...");
    try {
      const { emails, digest } = await runDigest();
      console.log(`✅ Manual digest complete — ${emails.length} emails processed.`);
      return {
        success:      true,
        emailsFetched: emails.length,
        digest,
        sentAt:       new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }),
      };
    } catch (e: any) {
      console.error("Manual digest failed:", e);
      return {
        success: false,
        error:   e?.message ?? String(e),
      };
    }
  }, {
    detail: {
      tags:    ["Digest"],
      summary: "🚀 Trigger email digest now",
      description:
        "Immediately fetches all emails from **yesterday** across every Yahoo " +
        "folder (INBOX, Junk, etc.), scores them with Gemini AI, builds a " +
        "prioritised digest, and broadcasts it to all configured WhatsApp numbers.\n\n" +
        "⚠️ Requires WhatsApp to be connected (check **/status** first).\n\n" +
        "This is identical to the automatic 8 AM scheduler — safe to call any time.",
      responses: {
        200: {
          description: "Digest sent successfully",
          content: {
            "application/json": {
              example: {
                success:       true,
                emailsFetched: 7,
                digest:        "📊 *Daily Email Digest*\n🔴 CRITICAL / HIGH...",
                sentAt:        "30/04/2026, 10:30:00 am",
              },
            },
          },
        },
      },
    },
  })

  // ── POST /chat ────────────────────────────────────────────────────────────
  .post("/chat", async ({ body }) => {
    const { message, phone } = body;
    const { chat } = await import("./ai");
    const reply = await chat(phone, message);
    return { reply };
  }, {
    body: t.Object({
      message: t.String({ description: "Your question about the emails", example: "Which orders came in yesterday?" }),
      phone:   t.String({ description: "Recipient phone (with country code)", example: "919803013890" }),
    }),
    detail: {
      tags:    ["Digest"],
      summary: "💬 Ask AI about emails",
      description:
        "Send a question about yesterday's emails. The AI uses the cached digest " +
        "as context. Replies in both English and Hindi. Trigger a digest first if " +
        "the cache is empty.",
      responses: {
        200: {
          description: "AI reply",
          content: {
            "application/json": {
              example: { reply: "Payment of ₹45,000 received.\n\n₹45,000 का भुगतान प्राप्त हुआ।" },
            },
          },
        },
      },
    },
  })

  .listen(3000);

console.log(`🦊 Elysia is running at http://${app.server?.hostname}:${app.server?.port}`);
console.log(`📖 Swagger docs  →  http://localhost:3000/docs`);
console.log(`🔔 Trigger digest →  http://localhost:3000/docs  (POST /trigger)\n`);

// ── WhatsApp ─────────────────────────────────────────────────────────────────
console.log("Starting WhatsApp...");
connectWhatsApp().catch(err => console.error(err));

// ── Daily scheduler — 8:00 AM IST ────────────────────────────────────────────
cron.schedule("0 8 * * *", async () => {
  console.log("\n⏰ Scheduled digest running (8:00 AM IST)...");
  try {
    const { emails } = await runDigest();
    console.log(`✅ Scheduled digest complete — ${emails.length} emails processed.`);
  } catch (e) {
    console.error("Scheduled digest failed:", e);
  }
}, { timezone: "Asia/Kolkata" });

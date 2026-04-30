import { GoogleGenerativeAI } from "@google/generative-ai";
import { EmailItem } from "./email";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

// ── Model fallback chain ──────────────────────────────────────────────────────
//  CONFIRMED free-tier quotas for this project (April 2026):
//
//  ✅ gemini-3.1-flash-lite  → 15 RPM / 500 RPD  ★ primary (most quota)
//  ✅ gemini-2.5-flash-lite  → 10 RPM /  20 RPD
//  ✅ gemini-2.5-flash       →  5 RPM /  20 RPD
//  ✅ gemini-3.0-flash       →  5 RPM /  20 RPD  — last resort
//
//  ❌ gemini-2.0-flash / gemini-2.0-flash-lite  → 0/0/0 on this project
//  ❌ gemini-1.5-flash / gemini-1.5-flash-8b    → 404 (deprecated in v1beta)
const MODEL_CHAIN = [
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash-lite',
  'gemini-2.5-flash',
  'gemini-3.0-flash',
] as const;

function getModel(name: string) {
  return genAI.getGenerativeModel({ model: name });
}

function retryAfterMs(err: any): number {
  try {
    const match = (err?.message ?? '').match(/retry in ([\d.]+)s/);
    if (match) return Math.ceil(parseFloat(match[1])) * 1000;
  } catch { /* ignore */ }
  return 5000;
}

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

export interface ScoredEmail extends EmailItem {
  importance: number;
  category: 'critical' | 'high' | 'important' | 'fyi' | 'spam';
  summary: string;
  detailed_summary?: string;
}

export let emailCache: ScoredEmail[] = [];
export const chatHistory = new Map<string, any[]>();
export function setEmailCache(emails: ScoredEmail[]) { emailCache = emails; }

function parseGeminiJSON(raw: string): { scored: any[] } {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if (fence) s = fence[1].trim();
  return JSON.parse(s);
}

async function callWithFallback(prompt: string, payload: string): Promise<string> {
  for (const modelName of MODEL_CHAIN) {
    try {
      console.log(`🤖 Trying model: ${modelName}`);
      const result = await getModel(modelName).generateContent([prompt, payload]);
      const text   = result.response.text();
      console.log(`   ✅ ${modelName} OK (${text.length} chars)`);
      return text;
    } catch (err: any) {
      const status = err?.status ?? err?.statusCode;
      if (status === 404) {
        console.warn(`   ⚠️  ${modelName} → 404 — skipping`);
        continue;
      }
      if (status === 429 || status === 503) {
        const wait = retryAfterMs(err);
        console.warn(`   ⏳ ${modelName} rate-limited (${status}) — waiting ${(wait/1000).toFixed(1)}s...`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
  throw new Error('All Gemini models exhausted.');
}

// ── Main digest builder ───────────────────────────────────────────────────────
export async function buildDigest(emails: EmailItem[]): Promise<string> {
  if (!emails || emails.length === 0) {
    console.log('📩 No emails to process.');
    return 'No new emails today.';
  }

  console.log(`\n🤖 Building AI digest for ${emails.length} email(s)...`);

  console.log('\n📋 Emails being sent to Gemini:');
  console.log('   #    UID    Folder          Subject');
  console.log('   ' + '-'.repeat(80));
  emails.forEach((e, i) => {
    console.log(
      `   ${String(i + 1).padStart(3)}  ` +
      `${String(e.id).padEnd(6)}  ` +
      `${e.folder.padEnd(14)}  ` +
      `"${e.subject.substring(0, 50)}"`
    );
  });
  console.log('');

  // ── System prompt ──────────────────────────────────────────────────────────
  // KEY RULE: summaries must be extracted FROM THE BODY (snippet field),
  // NOT paraphrased from the subject line.
  const systemPrompt = `
You are an email summarizer for HS Traders, Amritsar — a textile/yarn trading business.

Each email has: id, folder, sender, subject, snippet (first ~500 chars of body), date.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
IMPORTANCE SCORING
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
9-10 CRITICAL : Bank debits/credits, UPI/NEFT/RTGS/IMPS transactions, legal/tax
7-8  HIGH      : New orders, supplier invoices, GST notices, insurance maturity
5-6  IMPORTANT : Account statements, document requests, service confirmations
3-4  FYI       : Bank feedback surveys, service request updates, webinars, promos
0-2  SPAM      : Unsolicited bulk mail, phishing, marketing from Bulk folder

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SUMMARY RULES — READ CAREFULLY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. ALWAYS read the snippet (email body) — DO NOT just paraphrase the subject line.
   Subject: "View: Account update for your HDFC Bank A/c"
   BAD summary → "HDFC Bank account update alert."
   GOOD summary → "HDFC Debit ₹5,000.00 → Motilal Oswal MF NACH | A/c ***8XXX"

2. For BANK TRANSACTION emails (HDFC InstaAlerts, ICICI Alerts, Kotak, etc.):
   Extract from body: transaction type (Debit/Credit), exact ₹ amount, merchant/payee,
   account number (last 4 digits), and date/time if present.
   Format: "[Bank] [Debit/Credit] ₹[amount] → [payee] | A/c ***[last4]"
   Example: "HDFC Debit ₹1,500.00 → Amazon Pay | A/c ***8231"
   Example: "ICICI Credit ₹13,78,163 | Invoice from Vinayak International"
   Example: "HDFC NACH Debit ₹5,000 → Motilal Oswal MF | A/c ***8XXX"

3. For INVOICE emails:
   Extract: vendor name, invoice amount, invoice number if present.
   Format: "Invoice ₹[amount] from [vendor] — [inv# if available]"

4. For ACCOUNT STATEMENTS:
   Extract: bank, account, period, opening/closing balance if present.
   Format: "HDFC Statement Apr 2026 | A/c ***8XXX | Bal: ₹X,XX,XXX"

5. For INSURANCE/POLICY emails:
   Extract: policy number, type, premium amount or maturity value.

6. For FYI/SPAM: one short line is fine. Do not over-explain.

7. detailed_summary — provide ONLY for CRITICAL and HIGH emails:
   2-3 sentences with all key figures from the body (amounts, dates, merchant, reference no).
   Leave blank ("") for IMPORTANT/FYI/SPAM.

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
OUTPUT FORMAT
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Return ONLY raw JSON — no markdown fences, no explanation:
{
  "scored": [
    {
      "id": <number>,
      "importance": <0-10>,
      "category": "critical|high|important|fyi|spam",
      "summary": "<specific 1-line from body — not the subject>",
      "detailed_summary": "<2-3 sentences for critical/high only, else empty string>"
    }
  ]
}
`;

  const payload = JSON.stringify(emails.map(e => ({
    id:      e.id,
    folder:  e.folder,
    sender:  e.sender,
    subject: e.subject,
    snippet: e.snippet,   // ← this is the first 500 chars of body — USE THIS
    date:    e.date ?? '',
  })));

  try {
    const raw = await callWithFallback(systemPrompt, payload);

    let parsed: { scored: any[] };
    try {
      parsed = parseGeminiJSON(raw);
    } catch {
      console.error('❌ JSON parse failed. Raw (first 600):\n', raw.substring(0, 600));
      throw new Error('JSON parse failure');
    }

    const scoredMap = new Map(parsed.scored.map((s: any) => [s.id, s]));
    const enriched: ScoredEmail[] = emails.map(e => {
      const s = scoredMap.get(e.id);
      return s ? { ...e, ...s } : { ...e, importance: 5, category: 'fyi' as const, summary: e.subject };
    });
    setEmailCache(enriched);

    const emo: Record<string, string> = { critical:'🔴', high:'🟡', important:'🔵', fyi:'⚪', spam:'🗑️' };
    console.log('\n📊 AI scoring results:');
    enriched.forEach(e =>
      console.log(`   ${emo[e.category]??'❓'} [${String(e.importance).padEnd(2)}] ${e.category.padEnd(9)} | "${e.summary.substring(0, 70)}"`)
    );

    const critical  = enriched.filter(e => ['critical','high'].includes(e.category));
    const important = enriched.filter(e => e.category === 'important');
    const fyi       = enriched.filter(e => e.category === 'fyi').slice(0, 6);
    const spam      = enriched.filter(e => e.category === 'spam');
    console.log(`\n   🔴 ${critical.length} crit/high  🔵 ${important.length} important  ⚪ ${fyi.length} fyi  🗑️ ${spam.length} spam\n`);

    // ── WhatsApp message ────────────────────────────────────────────────────
    const day = new Date().toLocaleDateString('en-IN', {
      weekday: 'long', day: 'numeric', month: 'long', timeZone: 'Asia/Kolkata'
    });
    let d = `📊 *Daily Email Digest*\n_${day}_\n\n`;
    d += `📨 *${emails.length} emails* | 🔴 ${critical.length} priority | 🗑️ ${spam.length} spam\n\n`;

    if (critical.length > 0) {
      d += '🔴 *CRITICAL / HIGH*\n' + '━'.repeat(28) + '\n';
      critical.forEach(e => {
        d += `🔘 *${e.summary}*\n`;
        if (e.detailed_summary) d += `${e.detailed_summary}\n`;
        d += '\n';
      });
    }
    if (important.length > 0) {
      d += '🔵 *IMPORTANT*\n';
      important.forEach(e => { d += `• ${e.summary}\n`; });
      d += '\n';
    }
    if (fyi.length > 0) {
      d += '⚪ *FYI*\n';
      fyi.forEach(e => { d += `• ${e.summary}\n`; });
      d += '\n';
    }
    if (spam.length > 0) d += `🗑️ _${spam.length} spam/bulk ignored_\n`;

    return d.trim();

  } catch (err) {
    console.error('🚨 All AI models failed — plain fallback.', (err as Error)?.message);
    const fb: ScoredEmail[] = emails.map(e => ({
      ...e, importance: 5, category: 'fyi' as const, summary: e.subject
    }));
    setEmailCache(fb);
    let d = `📊 *Daily Email Digest (AI unavailable)*\n\n📨 ${emails.length} emails:\n\n`;
    fb.slice(0, 15).forEach((e, i) => { d += `${i+1}. *${e.subject}*\n   _${e.sender}_\n\n`; });
    if (emails.length > 15) d += `_...and ${emails.length - 15} more_\n`;
    return d.trim();
  }
}

// ── Conversational chat ───────────────────────────────────────────────────────
export async function chat(phoneNumber: string, userMessage: string): Promise<string> {
  if (!chatHistory.has(phoneNumber)) chatHistory.set(phoneNumber, []);
  const history = chatHistory.get(phoneNumber)!;

  const ctx = emailCache.length > 0
    ? emailCache.map(e =>
        `[${e.category.toUpperCase()}] ${e.subject} | From: ${e.sender} | ` +
        `Summary: ${e.summary}${e.detailed_summary ? ' | ' + e.detailed_summary : ''}`
      ).join('\n')
    : 'No emails loaded yet — ask user to trigger a digest first.';

  const sys =
    `You are a helpful assistant for HS Traders, Amritsar (textile/yarn business).\n` +
    `Here are the emails processed today:\n${ctx}\n\n` +
    `Answer in BOTH English and Hindi (Devanagari). Be specific — include ₹ amounts, dates, names.`;

  const chatCtx = [
    { role: 'user',  parts: [{ text: sys }] },
    { role: 'model', parts: [{ text: 'Samajh gaya. Kya jaanna hai?' }] },
    ...history.slice(-18),
  ];

  console.log(`💬 Chat [${phoneNumber}]: "${userMessage.substring(0, 70)}"`);

  for (const modelName of MODEL_CHAIN) {
    try {
      const session = getModel(modelName).startChat({ history: chatCtx });
      const result  = await session.sendMessage(userMessage);
      const reply   = result.response.text();
      history.push({ role:'user',  parts:[{ text: userMessage }] });
      history.push({ role:'model', parts:[{ text: reply }] });
      if (history.length > 20) history.splice(0, history.length - 20);
      console.log(`   ✅ Reply (${modelName}, ${reply.length} chars)`);
      return reply;
    } catch (err: any) {
      const status = err?.status ?? err?.statusCode;
      if (status === 404) { console.warn(`   ⚠️  ${modelName} 404 — skip`); continue; }
      if (status === 429 || status === 503) {
        const wait = retryAfterMs(err);
        console.warn(`   ⏳ ${modelName} rate-limited — waiting ${(wait/1000).toFixed(1)}s...`);
        await sleep(wait);
        continue;
      }
      console.error('Chat error:', err?.message ?? err);
      return 'Sorry, trouble answering right now. Please try again.';
    }
  }
  return 'All AI models rate-limited. Please try again in a minute.';
}

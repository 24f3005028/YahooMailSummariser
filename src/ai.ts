import { GoogleGenerativeAI } from "@google/generative-ai";
import { EmailItem } from "./email";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

// ── Model fallback chain ────────────────────────────────────────────────
//
//  CONFIRMED from Google AI Studio rate limits dashboard (April 2026)
//  for this specific project/API key:
//
//  ❌ gemini-2.0-flash       →  0 / 0 / 0  (NO quota on free tier)
//  ❌ gemini-2.0-flash-lite   →  0 / 0 / 0  (NO quota on free tier)
//  ❌ gemini-1.5-flash        →  404 (deprecated in v1beta)
//  ❌ gemini-1.5-flash-8b     →  404 (deprecated in v1beta)
//
//  ✅ gemini-3.1-flash-lite   → 15 RPM / 250K TPM / 500 RPD  ★ BEST free tier
//  ✅ gemini-2.5-flash-lite   → 10 RPM / 250K TPM /  20 RPD
//  ✅ gemini-2.5-flash        →  5 RPM / 250K TPM /  20 RPD
//  ✅ gemini-3.0-flash        →  5 RPM / 250K TPM /  20 RPD
//
const MODEL_CHAIN = [
  'gemini-3.1-flash-lite',  // 15 RPM, 500 RPD  — most quota by far
  'gemini-2.5-flash-lite',  // 10 RPM,  20 RPD
  'gemini-2.5-flash',       //  5 RPM,  20 RPD
  'gemini-3.0-flash',       //  5 RPM,  20 RPD  — last resort
] as const;

function getModel(name: string) {
  return genAI.getGenerativeModel({ model: name });
}

// ── Parse retry-after seconds from Gemini 429 error body ─────────────────
function retryAfterMs(err: any): number {
  // Error body may contain: "Please retry in 44.075185225s."
  try {
    const msg: string = err?.message ?? '';
    const match = msg.match(/retry in ([\d.]+)s/);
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

// ── Strip markdown fences from Gemini JSON response ─────────────────────
function parseGeminiJSON(raw: string): { scored: any[] } {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if (fence) s = fence[1].trim();
  return JSON.parse(s);
}

// ── Call Gemini — 4-tier fallback + respect retry-after on 429 ──────────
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
        console.warn(`   ⚠️  ${modelName} → 404 Not Found — skipping`);
        continue;
      }

      if (status === 429 || status === 503) {
        const wait = retryAfterMs(err);
        console.warn(`   ⏳ ${modelName} rate-limited (${status}) — waiting ${(wait/1000).toFixed(1)}s then next model...`);
        await sleep(wait);
        continue;
      }

      throw err; // unexpected — surface it
    }
  }
  throw new Error('All Gemini models exhausted (rate limits / 404 on all).');
}

// ── Main digest builder ────────────────────────────────────────────────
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

  const systemPrompt = `
You are an email summarizer for HS Traders, Amritsar — a textile/yarn trading firm.
Score importance:
9-10 CRITICAL: bank alerts, UPI/NEFT/RTGS transactions, legal, urgent business orders
7-8  HIGH:     new orders, supplier quotes, GST notices, invoice received
5-6  IMPORTANT: shipping updates, account statements, business newsletters
3-4  FYI:      promos, feedback requests, general notifications
0-2  SPAM:     phishing, unsolicited bulk mail, folder=Bulk emails

Return ONLY raw JSON (no markdown fences, no explanation):
{
  "scored": [
    {
      "id": <number matching input id>,
      "importance": <0-10>,
      "category": "critical|high|important|fyi|spam",
      "summary": "<one concise line>",
      "detailed_summary": "<2-3 sentences with amounts/dates, HIGH+CRITICAL only>"
    }
  ]
}
`;

  const payload = JSON.stringify(emails.map(e => ({
    id:      e.id,
    folder:  e.folder,
    sender:  e.sender,
    subject: e.subject,
    snippet: e.snippet,
    date:    e.date ?? '',
  })));

  try {
    const raw = await callWithFallback(systemPrompt, payload);

    let parsed: { scored: any[] };
    try {
      parsed = parseGeminiJSON(raw);
    } catch {
      console.error('❌ JSON parse failed. Raw response (first 600 chars):\n', raw.substring(0, 600));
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
      console.log(`   ${emo[e.category]??'❓'} [${String(e.importance).padEnd(2)}] ${e.category.padEnd(9)} | "${e.subject.substring(0, 55)}"`)
    );

    const critical  = enriched.filter(e => ['critical','high'].includes(e.category));
    const important = enriched.filter(e => e.category === 'important');
    const fyi       = enriched.filter(e => e.category === 'fyi').slice(0, 6);
    const spam      = enriched.filter(e => e.category === 'spam');
    console.log(`\n   🔴 ${critical.length} crit/high  🔵 ${important.length} important  ⚪ ${fyi.length} fyi  🗑️ ${spam.length} spam\n`);

    const day = new Date().toLocaleDateString('en-IN', { weekday:'long', day:'numeric', month:'long', timeZone:'Asia/Kolkata' });
    let d = `📊 *Daily Email Digest*\n_${day}_\n\n`;
    d += `📨 *${emails.length} emails* | 🔴 ${critical.length} priority | 🗑️ ${spam.length} spam\n\n`;

    if (critical.length > 0) {
      d += '🔴 *CRITICAL / HIGH*\n━'.repeat(1) + '━'.repeat(27) + '\n';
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
    console.error('🚨 All AI models failed. Sending plain fallback digest.', (err as Error)?.message);
    const fb: ScoredEmail[] = emails.map(e => ({ ...e, importance: 5, category: 'fyi' as const, summary: e.subject }));
    setEmailCache(fb);

    let d = `📊 *Daily Email Digest (AI unavailable)*\n\n📨 ${emails.length} emails from yesterday:\n\n`;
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
        `[${e.category.toUpperCase()}] Subject: ${e.subject} | From: ${e.sender} | ` +
        `Summary: ${e.summary}${e.detailed_summary ? ' | Detail: ' + e.detailed_summary : ''}`
      ).join('\n')
    : 'No emails loaded. Ask the user to trigger a digest first.';

  const sys = `You are a helpful assistant for HS Traders, Amritsar (textile/yarn).
Recent emails:
${ctx}

Answer in BOTH English and Hindi (Devanagari). Be concise and specific with amounts/dates.`;

  const chatCtx = [
    { role: 'user',  parts: [{ text: sys }] },
    { role: 'model', parts: [{ text: 'Samajh gaya. Batao kya jaanna hai?' }] },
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

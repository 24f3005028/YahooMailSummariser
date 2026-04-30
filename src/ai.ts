import { GoogleGenerativeAI } from "@google/generative-ai";
import { EmailItem } from "./email";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

// ── Model fallback chain ───────────────────────────────────────────────────
// gemini-2.5-pro   → 0 RPM free tier (what caused your 429)
// gemini-2.0-flash → 15 RPM / 1500 RPD free tier  ✔ USE THIS
// gemini-1.5-flash → 15 RPM / 1500 RPD free tier  ✔ FALLBACK
const PRIMARY_MODEL   = 'gemini-2.0-flash';
const FALLBACK_MODEL  = 'gemini-1.5-flash';

function getModel(modelName: string) {
  return genAI.getGenerativeModel({ model: modelName });
}

export interface ScoredEmail extends EmailItem {
  importance: number;
  category: 'critical' | 'high' | 'important' | 'fyi' | 'spam';
  summary: string;
  detailed_summary?: string;
}

export let emailCache: ScoredEmail[] = [];
export const chatHistory = new Map<string, any[]>();

export function setEmailCache(emails: ScoredEmail[]) {
  emailCache = emails;
}

// ── Parse Gemini JSON response — strips markdown fences ─────────────────
function parseGeminiJSON(raw: string): { scored: any[] } {
  let s = raw.trim();
  // Strip ```json ... ``` or ``` ... ```
  const fenceMatch = s.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if (fenceMatch) s = fenceMatch[1].trim();
  return JSON.parse(s);
}

// ── Call Gemini with automatic model fallback ────────────────────────
async function callWithFallback(prompt: string, payload: string): Promise<string> {
  for (const modelName of [PRIMARY_MODEL, FALLBACK_MODEL]) {
    try {
      console.log(`🤖 Calling Gemini model: ${modelName}`);
      const model = getModel(modelName);
      const result = await model.generateContent([prompt, payload]);
      const text = result.response.text();
      console.log(`   ✅ ${modelName} responded (${text.length} chars)`);
      return text;
    } catch (err: any) {
      const status = err?.status ?? err?.statusCode;
      if (status === 429 || status === 503) {
        console.warn(`   ⚠️  ${modelName} returned ${status} — trying next model...`);
        continue;   // try fallback
      }
      throw err;    // unexpected error — don’t swallow
    }
  }
  throw new Error('All Gemini models exhausted (rate limits hit on all).');
}

// ── Main digest builder ────────────────────────────────────────────────
export async function buildDigest(emails: EmailItem[]): Promise<string> {
  if (!emails || emails.length === 0) {
    console.log('📩 No emails to process.');
    return 'No new emails today.';
  }

  console.log(`\n🤖 Building AI digest for ${emails.length} email(s)...`);

  // Print a quick table of everything going to AI
  console.log('\n📋 Emails being sent to Gemini:');
  console.log('   #    UID    Folder          Subject');
  console.log('   ' + '-'.repeat(80));
  emails.forEach((e, i) => {
    console.log(
      `   ${String(i+1).padStart(3)}  ` +
      `${String(e.id).padEnd(6)}  ` +
      `${e.folder.padEnd(14)}  ` +
      `"${e.subject.substring(0, 50)}"`
    );
  });
  console.log('');

  const systemPrompt = `
You are an email summarizer for HS Traders, Amritsar — a textile/yarn trading firm.
Score importance based on this rubric:
9-10 CRITICAL: bank alerts, UPI transactions, legal, urgent orders
7-8  HIGH:     new orders, supplier quotes, GST notices
5-6  IMPORTANT: shipping updates, business newsletters
3-4  FYI:      promos, general notifications
0-2  SPAM:     phishing, unsolicited bulk mail, Bulk Mail folder items

Return pure JSON (no markdown) containing a \`scored\` array:
{
  "scored": [
    {
      "id": 123,
      "importance": 9,
      "category": "critical",
      "summary": "SBI: ₹45,000 credited",
      "detailed_summary": "Payment of ₹45,000 received from Sharma Textiles."
    }
  ]
}
For HIGH and CRITICAL: provide \`detailed_summary\` (2-3 sentences with key figures).
For FYI/IMPORTANT: provide only \`summary\` (1 short line).
For SPAM: just provide \`summary\` = \"[SPAM] \" + subject.
`;

  const emailsPayload = JSON.stringify(emails.map(e => ({
    id:      e.id,
    folder:  e.folder,
    sender:  e.sender,
    subject: e.subject,
    snippet: e.snippet,
    date:    e.date ?? '',
  })));

  try {
    const responseText = await callWithFallback(systemPrompt, emailsPayload);
    let parsed: { scored: any[] };

    try {
      parsed = parseGeminiJSON(responseText);
    } catch (parseErr) {
      console.error('❌ Failed to parse Gemini JSON:\n', responseText.substring(0, 500));
      throw new Error('JSON parse failure');
    }

    const scoredMap = new Map(parsed.scored.map((s: any) => [s.id, s]));

    const enrichedEmails: ScoredEmail[] = emails.map(e => {
      const scoreData = scoredMap.get(e.id);
      if (scoreData) return { ...e, ...scoreData };
      return { ...e, importance: 5, category: 'fyi', summary: e.subject };
    });

    setEmailCache(enrichedEmails);

    // ── Log the scoring results ─────────────────────────────────────────
    console.log('\n📊 AI scoring results:');
    const catEmoji: Record<string, string> = {
      critical: '🔴', high: '🟡', important: '🔵', fyi: '⚪', spam: '🗑️'
    };
    enrichedEmails.forEach(e => {
      console.log(
        `   ${catEmoji[e.category] ?? '❓'} [${String(e.importance).padEnd(2)}] ` +
        `${e.category.padEnd(9)} | "${e.subject.substring(0, 50)}"`
      );
    });

    const critical  = enrichedEmails.filter(e => ['critical', 'high'].includes(e.category));
    const important = enrichedEmails.filter(e => e.category === 'important');
    const fyi       = enrichedEmails.filter(e => e.category === 'fyi').slice(0, 6);
    const spam      = enrichedEmails.filter(e => e.category === 'spam');

    console.log(
      `\n   Summary → 🔴 ${critical.length} critical/high  ` +
      `🔵 ${important.length} important  ` +
      `⚪ ${fyi.length} fyi  ` +
      `🗑️ ${spam.length} spam\n`
    );

    // ── Build WhatsApp message ──────────────────────────────────────────
    let digest = `📊 *Daily Email Digest*\n_${new Date().toLocaleDateString('en-IN', { weekday:'long', day:'numeric', month:'long', timeZone:'Asia/Kolkata' })}_\n\n`;
    digest += `📨 *${emails.length} emails* fetched | 🔴 ${critical.length} priority | 🗑️ ${spam.length} spam\n\n`;

    if (critical.length > 0) {
      digest += '🔴 *CRITICAL / HIGH PRIORITY*\n' + '━'.repeat(28) + '\n';
      critical.forEach(e => {
        digest += `🔘 *${e.summary}*\n`;
        if (e.detailed_summary) digest += `${e.detailed_summary}\n`;
        digest += '\n';
      });
    }

    if (important.length > 0) {
      digest += '🔵 *IMPORTANT*\n';
      important.forEach(e => { digest += `• ${e.summary}\n`; });
      digest += '\n';
    }

    if (fyi.length > 0) {
      digest += '⚪ *FYI*\n';
      fyi.forEach(e => { digest += `• ${e.summary}\n`; });
      digest += '\n';
    }

    if (spam.length > 0) {
      digest += `🗑️ _${spam.length} spam/bulk emails ignored_\n`;
    }

    return digest.trim();

  } catch (err) {
    console.error('❌ Gemini digest failed completely, using plain fallback.', (err as Error)?.message);

    const enrichedFallback: ScoredEmail[] = emails.map(e => ({
      ...e, importance: 5, category: 'fyi', summary: e.subject
    }));
    setEmailCache(enrichedFallback);

    let digest = `📊 *Daily Email Digest (AI unavailable)*\n\n`;
    digest += `📨 ${emails.length} emails received yesterday:\n\n`;
    enrichedFallback.slice(0, 15).forEach((e, i) => {
      digest += `${i + 1}. *${e.subject}*\n   _${e.sender}_\n\n`;
    });
    if (emails.length > 15) {
      digest += `_...and ${emails.length - 15} more_\n`;
    }
    return digest.trim();
  }
}

// ── Conversational chat using cached emails as context ─────────────────
export async function chat(phoneNumber: string, userMessage: string): Promise<string> {
  if (!chatHistory.has(phoneNumber)) chatHistory.set(phoneNumber, []);
  const history = chatHistory.get(phoneNumber)!;

  const contextStr = emailCache.length > 0
    ? emailCache.map(e =>
        `[${e.category.toUpperCase()}] Subject: ${e.subject} | From: ${e.sender} | Summary: ${e.summary}${e.detailed_summary ? ' | Detail: ' + e.detailed_summary : ''}`
      ).join('\n')
    : 'No emails loaded yet. Tell the user to trigger a digest first.';

  const systemPrompt =
    `You are a helpful assistant for HS Traders, Amritsar (textile/yarn business).\n` +
    `Here are the recent emails:\n${contextStr}\n\n` +
    `Answer in both English and Hindi (Devanagari). Be concise and specific.`;

  const historyForChat = [
    { role: 'user',  parts: [{ text: systemPrompt }] },
    { role: 'model', parts: [{ text: 'Samajh gaya. Kya chahiye aapko?' }] },
    ...history.slice(-18),  // last 18 turns (9 exchanges)
  ];

  console.log(`💬 Chat request from ${phoneNumber}: "${userMessage.substring(0, 60)}"`);

  for (const modelName of [PRIMARY_MODEL, FALLBACK_MODEL]) {
    try {
      const model = getModel(modelName);
      const session = model.startChat({ history: historyForChat });
      const result  = await session.sendMessage(userMessage);
      const reply   = result.response.text();

      history.push({ role: 'user',  parts: [{ text: userMessage }] });
      history.push({ role: 'model', parts: [{ text: reply }] });
      if (history.length > 20) history.splice(0, history.length - 20);

      console.log(`   ✅ Chat reply (${modelName}): ${reply.substring(0, 80)}...`);
      return reply;
    } catch (err: any) {
      const status = err?.status ?? err?.statusCode;
      if (status === 429 || status === 503) {
        console.warn(`   ⚠️  ${modelName} rate limited for chat, trying fallback...`);
        continue;
      }
      console.error('Chat error:', err?.message ?? err);
      return 'Sorry, I am having trouble answering right now. Please try again in a moment.';
    }
  }
  return 'All AI models are currently rate limited. Please try again in a minute.';
}

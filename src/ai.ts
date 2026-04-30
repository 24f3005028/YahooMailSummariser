import { GoogleGenerativeAI } from "@google/generative-ai";
import { appendFile } from "node:fs/promises";
import { EmailItem, AttachmentInfo } from "./email";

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
  'gemini-3.1-flash-lite-preview', // 15 RPM / 500 RPD ★ primary
  'gemini-2.5-flash-lite',         // 10 RPM /  20 RPD
  'gemini-2.5-flash',              // 5  RPM /  20 RPD
  'gemini-3-flash-preview',        // 5  RPM /  20 RPD — last resort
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

type DigestLanguage = 'en' | 'hi' | 'pa';

function getDigestLanguage(): DigestLanguage {
  const lang = (process.env.DIGEST_LANGUAGE ?? 'en').trim().toLowerCase();
  if (lang === 'hi' || lang === 'pa') return lang;
  return 'en';
}

function getLanguageInstruction(lang: DigestLanguage): string {
  if (lang === 'pa') {
    return 'Write all summary and detailed_summary fields in Punjabi (Gurmukhi script, ਪੰਜਾਬੀ). Keep amounts, numbers, and account digits unchanged.';
  }
  if (lang === 'hi') {
    return 'Write all summary and detailed_summary fields in Hindi (Devanagari script, हिंदी). Keep amounts, numbers, and account digits unchanged.';
  }
  return 'Write all summary and detailed_summary fields in English.';
}

type DigestLabels = {
  title: string;
  transactions: string;
  keyUpdates: string;
  otherNotes: string;
  skipped: string;
  generated: string;
  aiUnavailableTitle: string;
  scanned: (total: number, tx: number, updates: number, spam: number) => string;
  spamLine: (n: number) => string;
  fyiMore: (n: number) => string;
  noNewEmails: string;
  fallbackMore: (n: number) => string;
  openEmailNote: string;
};

function getLabels(lang: DigestLanguage): DigestLabels {
  if (lang === 'pa') {
    return {
      title: 'ਰੋਜ਼ਾਨਾ ਈਮੇਲ ਸੰਖੇਪ',
      transactions: '--- ਲੈਣ-ਦੇਣ ---',
      keyUpdates: '--- ਮਹੱਤਵਪੂਰਨ ਅਪਡੇਟ ---',
      otherNotes: '--- ਹੋਰ ਨੋਟਸ ---',
      skipped: '--- ਛੱਡੇ ਗਏ ---',
      generated: 'ਤਿਆਰ',
      aiUnavailableTitle: 'ਰੋਜ਼ਾਨਾ ਈਮੇਲ ਸੰਖੇਪ (AI ਉਪਲਬਧ ਨਹੀਂ)',
      scanned: (total, tx, updates, spam) => `${total} ਈਮੇਲ ਸਕੈਨ | ${tx} ਲੈਣ-ਦੇਣ | ${updates} ਅਪਡੇਟ | ${spam} ਸਪੈਮ ਅਣਡਿੱਠਾ`,
      spamLine: n => `${n} ਸਪੈਮ/ਬਲਕ ਈਮੇਲ ਨਹੀਂ ਦਿਖਾਏ।`,
      fyiMore: n => `${n} ਹੋਰ ਜਾਣਕਾਰੀ ਵਾਲੀਆਂ ਈਮੇਲ ਨਹੀਂ ਦਿਖਾਈਆਂ।`,
      noNewEmails: 'ਅੱਜ ਕੋਈ ਨਵੀਂ ਈਮੇਲ ਨਹੀਂ।',
      fallbackMore: n => `...ਅਤੇ ਹੋਰ ${n} ਈਮੇਲ।`,
      openEmailNote: 'ਵੇਰਵਾ ਲਈ ਅਸਲ ਈਮੇਲ ਖੋਲ੍ਹੋ।',
    };
  }
  if (lang === 'hi') {
    return {
      title: 'दैनिक ईमेल सारांश',
      transactions: '--- लेन-देन ---',
      keyUpdates: '--- मुख्य अपडेट ---',
      otherNotes: '--- अन्य नोट्स ---',
      skipped: '--- छोड़े गए ---',
      generated: 'तैयार',
      aiUnavailableTitle: 'दैनिक ईमेल सारांश (AI उपलब्ध नहीं)',
      scanned: (total, tx, updates, spam) => `${total} ईमेल स्कैन | ${tx} लेन-देन | ${updates} अपडेट | ${spam} स्पैम अनदेखा`,
      spamLine: n => `${n} स्पैम/बल्क ईमेल नहीं दिखाए।`,
      fyiMore: n => `${n} अतिरिक्त जानकारी ईमेल नहीं दिखाए।`,
      noNewEmails: 'आज कोई नया ईमेल नहीं।',
      fallbackMore: n => `...और ${n} ईमेल।`,
      openEmailNote: 'विवरण के लिए असली ईमेल खोलें।',
    };
  }
  return {
    title: 'DAILY EMAIL DIGEST',
    transactions: '--- TRANSACTIONS ---',
    keyUpdates: '--- KEY UPDATES ---',
    otherNotes: '--- OTHER NOTES ---',
    skipped: '--- SKIPPED ---',
    generated: 'Generated',
    aiUnavailableTitle: 'DAILY EMAIL DIGEST (AI unavailable)',
    scanned: (total, tx, updates, spam) => `${total} emails scanned | ${tx} transactions | ${updates} key updates | ${spam} spam ignored`,
    spamLine: n => `${n} spam/bulk email(s) not shown.`,
    fyiMore: n => `${n} additional FYI email(s) not shown.`,
    noNewEmails: 'No new emails today.',
    fallbackMore: n => `...and ${n} more.`,
    openEmailNote: 'Please open the email for full details.',
  };
}

function getLocaleForLang(lang: DigestLanguage): string {
  if (lang === 'hi') return 'hi-IN';
  if (lang === 'pa') return 'pa-IN';
  return 'en-IN';
}

function getTransactionsOmittedLine(lang: DigestLanguage, count: number): string {
  if (lang === 'hi') return `${count} लेन-देन ईमेल सारांश से छोड़े गए।`;
  if (lang === 'pa') return `${count} ਲੈਣ-ਦੇਣ ਈਮੇਲ ਸੰਖੇਪ ਤੋਂ ਹਟਾਏ ਗਏ।`;
  return `${count} transaction email(s) omitted from digest.`;
}

function normalizeSummaryText(text: string): string {
  return (text || '').replace(/\s+/g, ' ').trim();
}

function formatDateShort(raw?: string): string {
  if (!raw) return '';
  const dt = new Date(raw);
  if (Number.isNaN(dt.getTime())) return '';
  return dt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    timeZone: 'Asia/Kolkata',
  });
}

function extractAmount(text: string): string {
  const m = text.match(/(?:INR|Rs\.?)\s*([0-9][0-9,]*(?:\.\d+)?)/i);
  return m ? m[1] : '';
}

function hasAmount(text: string): boolean {
  return Boolean(extractAmount(text));
}

function formatAmount(raw: string): string {
  const normalized = raw.replace(/,/g, '');
  const num = Number(normalized);
  if (Number.isNaN(num)) return raw;
  const hasFraction = Math.abs(num % 1) > 0;
  return num.toLocaleString('en-IN', {
    minimumFractionDigits: hasFraction ? 2 : 0,
    maximumFractionDigits: hasFraction ? 2 : 0,
  });
}

function extractLast4(text: string): string {
  const patterns = [
    /(?:A\/c|Account)\s*(?:ending in|ending|number|no\.?|:)?\s*[*xX]*\s*(\d{4})/i,
    /[xX*]{2,}(\d{4})/,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return m[1];
  }
  return '';
}

function extractParty(text: string): string {
  const patterns = [
    /(?:to|towards)\s+(?:payee\s+)?([A-Za-z0-9&.\- ]{2,50}?)(?:\s*(?:\||on|via|from|$|\.))/i,
    /beneficiary\s+(?:A\/c|account)\s*(?:ending in|ending|:)?\s*([A-Za-z0-9*Xx]{2,30})/i,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) {
      const party = normalizeSummaryText(m[1]).replace(/\s{2,}/g, ' ');
      if (!party) continue;
      if (/(as a thank you|confirm this|report such|click here|please|download|statement|offer|this email|ending|transfer m|your credit facilities)/i.test(party)) continue;
      return party.substring(0, 40).trim();
    }
  }
  return '';
}

function extractPayeeAdded(text: string): string {
  const patterns = [
    /addition of (?:the )?payee\s+['"]?([A-Za-z0-9&.\- ]{2,50})['"]?/i,
    /new payee\s+['"]?([A-Za-z0-9&.\- ]{2,50})['"]?/i,
    /payee\s+['"]?([A-Za-z0-9&.\- ]{2,50})['"]?\s+(?:added|addition)/i,
  ];
  for (const p of patterns) {
    const m = text.match(p);
    if (m) return normalizeSummaryText(m[1]).substring(0, 40);
  }
  return '';
}

function detectBank(text: string): string {
  if (/hdfc/i.test(text)) return 'HDFC';
  if (/icici/i.test(text)) return 'ICICI';
  if (/kotak/i.test(text)) return 'Kotak';
  if (/dcb/i.test(text)) return 'DCB';
  if (/yahoo/i.test(text)) return 'Yahoo';
  return 'Bank';
}

function isGovernmentOrTaxEmail(e: Pick<EmailItem, 'sender' | 'subject' | 'snippet'>): boolean {
  const t = `${e.sender} ${e.subject} ${e.snippet}`.toLowerCase();
  return /(income\s*tax|incometax|gst|cbdt|itr|tds|challan|e-?filing|gov\.in|nic\.in|epfo|mca\.gov|sebi|compliance|legal notice|notice under)/i.test(t);
}

function isImportantBankNonTxnEmail(e: Pick<EmailItem, 'sender' | 'subject' | 'snippet'> & { summary?: string; category?: string }): boolean {
  const t = `${e.sender} ${e.subject} ${e.snippet} ${e.summary ?? ''}`.toLowerCase();
  const bankRelated = /(hdfc|icici|kotak|dcb|axis|sbi|bank|netbanking|instaalerts|instabiz|yahoo app password)/i.test(t);
  if (!bankRelated) return false;
  if (isRealTransactionSource(t)) return false;
  if (/(statement available|feedback|survey|webinar|promotion|offer)/i.test(t)) return false;
  if (/(payee added|new payee|addition of the payee|security|app password|document submission|credit facilities|service request|account closure|kyc|limit renewal)/i.test(t)) {
    return true;
  }
  return (e.category === 'critical' || e.category === 'high');
}

function looksLikeTransaction(text: string): boolean {
  return /(debit|debited|credit|credited|neft|rtgs|imps|nach|instabiz|transaction|netbanking payment|payment of rs|utr|imps reference|ref\.?\s*no)/i.test(text);
}

function looksLikeLogin(text: string): boolean {
  return /(login|sign in|signed in|app password|new device|security alert)/i.test(text);
}

function looksLikePayeeAddition(text: string): boolean {
  return /(addition of (?:the )?payee|new payee|payee added|payee addition)/i.test(text);
}

function looksLikePromoOrInfo(text: string): boolean {
  return /(webinar|feedback|survey|activate upi autopay|set it once|this mailbox is not monitored|offer|download the statement|statement available|my documents)/i.test(text);
}

function looksLikePolicyOrDocumentNotice(text: string): boolean {
  return /(policy statement|prudential|insurance|credit facilities|document submission|facility\/limit renewal|client id)/i.test(text);
}

function isRealTransactionSource(text: string): boolean {
  const t = text.toLowerCase();
  if (looksLikePayeeAddition(t)) return false;
  if (looksLikePolicyOrDocumentNotice(t)) return false;
  if (looksLikePromoOrInfo(t) && !hasAmount(t)) return false;
  if (!looksLikeTransaction(t)) return false;
  if (!hasAmount(t) && !/(imps reference|utr|transaction id|debited|credited)/i.test(t)) return false;
  return true;
}

function localizeTxType(txType: string, lang: DigestLanguage): string {
  if (lang === 'hi') {
    const map: Record<string, string> = {
      Debit: 'डेबिट',
      Credit: 'क्रेडिट',
      RTGS: 'RTGS',
      NEFT: 'NEFT',
      IMPS: 'IMPS',
      NACH: 'NACH',
      UPI: 'UPI',
      Txn: 'लेन-देन',
    };
    return map[txType] ?? txType;
  }
  if (lang === 'pa') {
    const map: Record<string, string> = {
      Debit: 'ਡੈਬਿਟ',
      Credit: 'ਕ੍ਰੈਡਿਟ',
      RTGS: 'RTGS',
      NEFT: 'NEFT',
      IMPS: 'IMPS',
      NACH: 'NACH',
      UPI: 'UPI',
      Txn: 'ਲੈਣ-ਦੇਣ',
    };
    return map[txType] ?? txType;
  }
  return txType;
}

function compactSummary(e: EmailItem, aiSummary: string, lang: DigestLanguage): string {
  const summary = normalizeSummaryText(aiSummary);
  const source = `${e.subject} ${e.snippet} ${summary}`;
  const bank = detectBank(source);
  const date = formatDateShort(e.date);

  if (looksLikePayeeAddition(source)) {
    const payee = extractPayeeAdded(source);
    const last4 = extractLast4(source);
    const text = lang === 'hi'
      ? `${bank} नया payee जोड़ा गया${payee ? `: ${payee}` : ''}`
      : lang === 'pa'
      ? `${bank} ਨਵਾਂ payee ਜੋੜਿਆ ਗਿਆ${payee ? `: ${payee}` : ''}`
      : `${bank} New payee added${payee ? `: ${payee}` : ''}`;
    const parts = [text];
    if (last4) parts.push(`| A/c ***${last4}`);
    if (date) parts.push(`| ${date}`);
    return normalizeSummaryText(parts.join(' '));
  }

  if (isRealTransactionSource(source)) {
    const amountRaw = extractAmount(source);
    const amount = amountRaw ? formatAmount(amountRaw) : '';
    const last4 = extractLast4(source);
    const party = extractParty(source);
    let txType = 'Txn';
    if (/debit/i.test(source)) txType = 'Debit';
    else if (/credit/i.test(source)) txType = 'Credit';
    else if (/rtgs/i.test(source)) txType = 'RTGS';
    else if (/neft/i.test(source)) txType = 'NEFT';
    else if (/imps/i.test(source)) txType = 'IMPS';
    else if (/nach/i.test(source)) txType = 'NACH';
    else if (/upi/i.test(source)) txType = 'UPI';

    const parts: string[] = [];
    const localizedType = localizeTxType(txType, lang);
    parts.push(`${bank} ${localizedType}${amount ? ` Rs.${amount}` : ''}`);
    if (party) parts.push(`-> ${party}`);
    if (last4) parts.push(`| A/c ***${last4}`);
    if (date) parts.push(`| ${date}`);
    return normalizeSummaryText(parts.join(' '));
  }

  if (looksLikeLogin(source)) {
    if (/app password/i.test(source) && /yahoo/i.test(source)) {
      let action = 'activity';
      if (/generated/i.test(source)) action = 'generated';
      else if (/deleted/i.test(source)) action = 'deleted';
      else if (/used/i.test(source)) action = 'used';
      if (lang === 'hi') {
        const hiAction = action === 'generated' ? 'बनाया गया' : action === 'deleted' ? 'हटाया गया' : action === 'used' ? 'इस्तेमाल हुआ' : 'गतिविधि';
        return normalizeSummaryText(`Yahoo ऐप पासवर्ड ${hiAction}${date ? ` | ${date}` : ''}`);
      }
      if (lang === 'pa') {
        const paAction = action === 'generated' ? 'ਬਣਾਇਆ ਗਿਆ' : action === 'deleted' ? 'ਹਟਾਇਆ ਗਿਆ' : action === 'used' ? 'ਵਰਤਿਆ ਗਿਆ' : 'ਐਕਟਿਵਿਟੀ';
        return normalizeSummaryText(`Yahoo ਐਪ ਪਾਸਵਰਡ ${paAction}${date ? ` | ${date}` : ''}`);
      }
      return normalizeSummaryText(`Yahoo app password ${action}${date ? ` | ${date}` : ''}`);
    }
    const last4 = extractLast4(source);
    const loginText = lang === 'hi'
      ? `${bank} नेटबैंकिंग लॉगिन अलर्ट`
      : lang === 'pa'
      ? `${bank} ਨੈੱਟਬੈਂਕਿੰਗ ਲਾਗਇਨ ਅਲਰਟ`
      : `${bank} NetBanking login alert`;
    const parts = [loginText];
    if (last4) parts.push(`| A/c ***${last4}`);
    if (date) parts.push(`| ${date}`);
    return normalizeSummaryText(parts.join(' '));
  }

  const oneLine = summary.split(/[.!?]\s+/)[0] || summary;
  return normalizeSummaryText(oneLine);
}

function isTransactionEmail(e: Pick<EmailItem, 'subject' | 'snippet' | 'sender'> & { summary?: string }): boolean {
  return isRealTransactionSource(`${e.subject} ${e.snippet} ${e.sender} ${e.summary ?? ''}`);
}

function softDetail(e: EmailItem, fallback: string, openEmailNote: string): string {
  const ai = normalizeSummaryText(fallback || '');
  if (ai) return ai;
  const first = normalizeSummaryText((e.snippet || '').split(/[.!?]\s+/)[0] || '');
  if (first) return first.substring(0, 180);
  return openEmailNote;
}

function withAttachmentNote(summary: string, attachments: AttachmentInfo[]): string {
  const clean = normalizeSummaryText(summary);
  if (!attachments || attachments.length === 0) return clean;
  if (/attachment/i.test(clean)) return clean;
  const names = attachments
    .map(a => normalizeSummaryText(a.filename))
    .filter(Boolean)
    .join(', ');
  return names ? `${clean} | Attachment: ${names}` : clean;
}

function parseGeminiJSON(raw: string): { scored: any[] } {
  let s = raw.trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]+?)\s*```/);
  if (fence) s = fence[1].trim();
  return JSON.parse(s);
}

async function logEmailsUsedForSummary(emails: EmailItem[]): Promise<void> {
  const entry = {
    generatedAt: new Date().toISOString(),
    totalEmails: emails.length,
    emails: emails.map(e => ({
      id: e.id,
      folder: e.folder,
      sender: e.sender,
      subject: e.subject,
      date: e.date ?? '',
      snippet: e.snippet,
      attachments: e.attachments.map(a => ({
        filename: a.filename,
        sizeKb: a.sizeKb,
        contentType: a.contentType,
      })),
    })),
  };

  const block =
    `\n\n=== DIGEST INPUT ${entry.generatedAt} ===\n` +
    `${JSON.stringify(entry, null, 2)}\n`;

  try {
    await appendFile('email_bodies_log.txt', block, 'utf8');
  } catch (err: any) {
    console.warn(`⚠️ Could not write email_bodies_log.txt: ${err?.message ?? err}`);
  }
}

async function callGroqFallback(prompt: string, payload: string): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY?.trim();
  if (!apiKey) throw new Error('GROQ_API_KEY not configured');

  const model = process.env.GROQ_MODEL?.trim() || 'llama-3.1-8b-instant';
  console.log(`🤖 Trying Groq fallback model: ${model}`);

  const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      messages: [
        { role: 'system', content: prompt },
        { role: 'user', content: payload },
      ],
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Groq HTTP ${response.status}: ${body.substring(0, 240)}`);
  }

  const data = await response.json() as any;
  const text = data?.choices?.[0]?.message?.content;
  if (!text || typeof text !== 'string') {
    throw new Error('Groq returned empty content');
  }
  console.log(`   ✅ Groq fallback OK (${text.length} chars)`);
  return text;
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

  try {
    return await callGroqFallback(prompt, payload);
  } catch (groqErr: any) {
    throw new Error(`All Gemini models exhausted; Groq fallback failed: ${groqErr?.message ?? groqErr}`);
  }
}

// ── Main digest builder ───────────────────────────────────────────────────────
export async function buildDigest(emails: EmailItem[]): Promise<string> {
  const lang = getDigestLanguage();
  const labels = getLabels(lang);
  const langInstruction = getLanguageInstruction(lang);

  if (!emails || emails.length === 0) {
    console.log('📩 No emails to process.');
    return labels.noNewEmails;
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
      `"${e.subject.substring(0, 50)}"` +
      (e.attachments.length > 0 ? `  [${e.attachments.length} attachment(s)]` : '')
    );
  });
  console.log('');
  await logEmailsUsedForSummary(emails);

  // ── System prompt ──────────────────────────────────────────────────────────
  const systemPrompt = `
You are an email summarizer for HS Traders, Amritsar — a textile/yarn trading business.
${langInstruction}

Each email has: id, folder, sender, subject, snippet (first ~600 chars of body, stripped from
HTML if necessary), date, hasAttachments (boolean), attachmentNames (comma-separated filenames).

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
IMPORTANCE SCORING
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
9-10 CRITICAL : Bank debits/credits, UPI/NEFT/RTGS/IMPS transactions, legal/tax notices,
               invoice receipts, document submission deadlines, overdue payments
7-8  HIGH      : New orders, supplier invoices, GST matters, insurance premium due, loan/OD alerts
5-6  IMPORTANT : Account statements, document requests, service confirmations, bank correspondence
3-4  FYI       : Bank feedback surveys, service request status updates, webinars, informational
0-2  SPAM      : Unsolicited bulk mail, phishing attempts, promotional marketing

━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
SUMMARY RULES — READ CAREFULLY
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━

1. ALWAYS read the snippet (email body) — DO NOT just paraphrase the subject line.
   Subject: "View: Account update for your HDFC Bank A/c"
   BAD summary  → "HDFC Bank account update alert."
   GOOD summary → "HDFC Debit Rs.5,000 → Motilal Oswal MF NACH | A/c ***1980"

2. For BANK TRANSACTION emails (HDFC InstaAlerts, ICICI Alerts, Kotak, NACH mailer):
   Extract from snippet: transaction type (Debit/Credit), exact amount, merchant/payee,
   account last 4 digits, date/time if present.
   Format: "[Bank] [Debit/Credit] Rs.[amount] -> [payee] | A/c ***[last4] | [date]"
   Examples:
   - "HDFC Debit Rs.1,500 -> Amazon Pay | A/c ***8231 | 30-Apr"
   - "HDFC NACH Debit Rs.5,000 -> Motilal Oswal MF | A/c ***1980 | 28-Apr"
   - "ICICI Credit Rs.13,78,163 | Vinayak International | A/c ***XXXX"

3. For INVOICE emails:
   Extract: vendor name, invoice amount, invoice number.
   Format: "Invoice Rs.[amount] from [vendor] — Inv# [number] | [date]"

4. For ACCOUNT STATEMENTS:
   Extract: bank, account last 4, period, closing balance if visible.
   Format: "[Bank] Statement [period] | A/c ***[last4] | Bal: Rs.[X] if available"

5. For DOCUMENT SUBMISSION / BANK CORRESPONDENCE:
   Extract: what documents are due, deadline date, contact person/branch.

6. For BANK LOGIN / SECURITY ALERTS (netbanking login, app password, new device):
   MUST be one concise line with account/user context and date if available.
   Format:
   - "[Bank] NetBanking login [Success/Failed] | A/c ***[last4] | [date/time]"
   - "Yahoo app password [generated/used/deleted] | [device/location] | [date]"

7. For INSURANCE / POLICY emails:
   Extract: policy number, type, premium amount or due date.

8. For FYI/SPAM: one short, factual line is sufficient.

9. STYLE IS STRICTLY COMPACT:
   - summary MUST be a single line only.
   - Keep summary under 140 characters when possible.
   - No long paragraph wording like "An online transaction was made...".
   - Prefer compact tokens: amount, type, payee, account, date.

10. detailed_summary rules:
    - For TRANSACTION emails: keep detailed_summary as empty string ("").
    - For non-transaction critical/high/important emails: 1 short plain sentence
      (max ~25 words) with practical context or action.
    - For FYI/SPAM: empty string.

11. Attachments — if hasAttachments is true, note it in the summary:
   Append " | Attachment: [filename]" to the summary line.
   This is important — attachments cannot be forwarded via WhatsApp so the user
   must open the original email to access the document.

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
      "detailed_summary": "<short sentence or empty>"
    }
  ]
}
`;

  const payload = JSON.stringify(emails.map(e => ({
    id:              e.id,
    folder:          e.folder,
    sender:          e.sender,
    subject:         e.subject,
    snippet:         e.snippet,
    date:            e.date ?? '',
    hasAttachments:  e.attachments.length > 0,
    attachmentNames: e.attachments.map(a => a.filename).join(', '),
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
      if (!s) return { ...e, importance: 5, category: 'fyi' as const, summary: normalizeSummaryText(e.subject) };
      const compact = compactSummary(e, s.summary ?? e.subject, lang);
      const tx = isTransactionEmail({ ...e, summary: compact });
      return {
        ...e,
        ...s,
        summary: compact,
        detailed_summary: tx ? '' : normalizeSummaryText(s.detailed_summary ?? ''),
      };
    });
    setEmailCache(enriched);

    const emo: Record<string, string> = { critical:'🔴', high:'🟡', important:'🔵', fyi:'⚪', spam:'🗑️' };
    console.log('\n📊 AI scoring results:');
    enriched.forEach(e =>
      console.log(`   ${emo[e.category]??'❓'} [${String(e.importance).padEnd(2)}] ${e.category.padEnd(9)} | "${e.summary.substring(0, 70)}"`)
    );

    const transactions = enriched.filter(e => isTransactionEmail(e));
    const selectedIds = new Set<number>();
    enriched.forEach(e => {
      if (isTransactionEmail(e)) return;
      if (isGovernmentOrTaxEmail(e) || isImportantBankNonTxnEmail(e)) selectedIds.add(e.id);
    });
    const keyUpdates = enriched.filter(e => selectedIds.has(e.id));
    const fyi: ScoredEmail[] = [];
    const spam      = enriched.filter(e => e.category === 'spam');
    console.log(`\n   💸 ${transactions.length} transactions (omitted)  🔔 ${keyUpdates.length} key updates  ⚪ ${fyi.length} fyi  🗑️ ${spam.length} spam\n`);

    // ── WhatsApp message — professional, no emojis ──────────────────────────
    const locale = getLocaleForLang(lang);
    const day = new Date().toLocaleDateString(locale, {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric',
      timeZone: 'Asia/Kolkata',
    });
    const time = new Date().toLocaleTimeString(locale, {
      hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata', hour12: true,
    });

    let d = `*${labels.title}*\n`;
    d += `${day} — ${labels.generated} ${time} IST\n\n`;
    d += `${labels.scanned(emails.length, 0, keyUpdates.length, spam.length)}\n`;
    d += `${getTransactionsOmittedLine(lang, transactions.length)}\n`;

    if (keyUpdates.length > 0) {
      d += `\n${labels.keyUpdates}\n`;
      keyUpdates.forEach((e, i) => {
        const line = withAttachmentNote(e.summary, e.attachments);
        d += `${i + 1}. ${line}\n`;
        const detail = softDetail(e, e.detailed_summary ?? '', labels.openEmailNote);
        if (detail) d += `   ${detail}\n`;
      });
    }

    if (fyi.length > 0) {
      d += `\n${labels.otherNotes}\n`;
      fyi.forEach(e => {
        const line = withAttachmentNote(e.summary, e.attachments);
        d += `- ${line}\n`;
      });
    }

    const totalSkipped = enriched.length - keyUpdates.length - fyi.length - spam.length;
    if (spam.length > 0 || totalSkipped > 0) {
      d += `\n${labels.skipped}\n`;
      if (spam.length > 0) d += `${labels.spamLine(spam.length)}\n`;
      const otherFyi = enriched.filter(e => !isTransactionEmail(e) && e.category === 'fyi').length - fyi.length;
      if (otherFyi > 0) d += `${labels.fyiMore(otherFyi)}\n`;
    }

    return d.trim();

  } catch (err) {
    console.error('🚨 All AI models failed — plain fallback.', (err as Error)?.message);
    const fb: ScoredEmail[] = emails.map(e => ({
      ...e, importance: 5, category: 'fyi' as const, summary: e.subject,
      detailed_summary: '',
    }));
    setEmailCache(fb);
    let d = `*${labels.aiUnavailableTitle}*\n\n${emails.length} emails:\n\n`;
    fb.slice(0, 15).forEach((e, i) => {
      d += `${i + 1}. *${e.subject}*\n   ${e.sender}\n`;
      if (e.attachments.length > 0) {
        d += `   [Attachment: ${e.attachments.map(a => a.filename).join(', ')}]\n`;
      }
      d += '\n';
    });
    if (emails.length > 15) d += `${labels.fallbackMore(emails.length - 15)}\n`;
    return d.trim();
  }
}

// ── Conversational chat ───────────────────────────────────────────────────────
export async function chat(phoneNumber: string, userMessage: string): Promise<string> {
  if (!chatHistory.has(phoneNumber)) chatHistory.set(phoneNumber, []);
  const history = chatHistory.get(phoneNumber)!;

  const ctx = emailCache.length > 0
    ? emailCache.map(e => {
        const attNote = e.attachments?.length > 0
          ? ` | Attachments: ${e.attachments.map(a => a.filename).join(', ')}`
          : '';
        return (
          `[${e.category.toUpperCase()}] ${e.subject} | From: ${e.sender} | ` +
          `Summary: ${e.summary}` +
          (e.detailed_summary ? ` | ${e.detailed_summary}` : '') +
          attNote
        );
      }).join('\n')
    : 'No emails loaded yet — ask user to trigger a digest first.';

  const sys =
    `You are a helpful assistant for HS Traders, Amritsar (textile/yarn business).\n` +
    `Here are the emails processed today:\n${ctx}\n\n` +
    `Answer in BOTH English and Hindi (Devanagari). Be specific — include Rs. amounts, dates, names.\n` +
    `If the user asks about an attachment, remind them they need to open the original email to access it.`;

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

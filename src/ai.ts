import { GoogleGenerativeAI } from "@google/generative-ai";
import { EmailItem } from "./email";

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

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

export async function buildDigest(emails: EmailItem[]): Promise<string> {
  if (!emails || emails.length === 0) return "No new emails today.";

  const model = genAI.getGenerativeModel({ model: "gemini-2.5-pro" });

  const emailsPayload = emails.map(e => ({
    id: e.id,
    folder: e.folder,
    sender: e.sender,
    subject: e.subject,
    snippet: e.snippet
  }));

  const systemPrompt = `
You are an email summarizer for HS Traders, Amritsar — a textile/yarn trading firm.
Score importance based on this rubric:
9-10 CRITICAL: bank alerts, UPI transactions, legal, urgent orders
7-8  HIGH:     new orders, supplier quotes, GST notices
5-6  IMPORTANT: shipping updates, business newsletters
3-4  FYI:      promos, general notifications
0-2  SPAM:     phishing, unsolicited bulk mail

Return pure JSON containing a \`scored\` array. Example:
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
For HIGH and CRITICAL, provide \`detailed_summary\` (2-3 sentences).
For others, provide only \`summary\` (1 line).
`;

  try {
    const result = await model.generateContent([
      systemPrompt, 
      JSON.stringify(emailsPayload)
    ]);
    const responseText = result.response.text();
    
    // Parse JSON
    let jsonStr = responseText;
    if (jsonStr.includes('```json')) {
      jsonStr = jsonStr.split('```json')[1].split('```')[0].trim();
    } else if (jsonStr.includes('```')) {
      jsonStr = jsonStr.split('```')[1].split('```')[0].trim();
    }
    
    let parsed: { scored: Omit<ScoredEmail, 'folder'|'sender'|'subject'|'snippet'>[] } = { scored: [] };
    try {
        parsed = JSON.parse(jsonStr);
    } catch {
        throw new Error("Failed to parse JSON");
    }

    const scoredMap = new Map(parsed.scored.map(s => [s.id, s]));
    
    const enrichedEmails: ScoredEmail[] = emails.map(e => {
      const scoreData = scoredMap.get(e.id);
      if (scoreData) {
        return { ...e, ...scoreData };
      }
      return { ...e, importance: 5, category: 'fyi', summary: e.subject };
    });

    setEmailCache(enrichedEmails);

    const critical = enrichedEmails.filter(e => ['critical', 'high'].includes(e.category));
    const other = enrichedEmails.filter(e => !['critical', 'high', 'spam'].includes(e.category)).slice(0, 6);
    
    let digest = "📊 *Daily Email Digest*\n\n";
    
    if (critical.length > 0) {
      digest += "🔴 *CRITICAL / HIGH PRIORITY*\n";
      critical.forEach(e => {
        digest += `*${e.summary}*\n${e.detailed_summary}\n\n`;
      });
    }

    if (other.length > 0) {
      digest += "⚪ *FYI*\n";
      other.forEach(e => {
        digest += `- ${e.summary}\n`;
      });
    }

    return digest;
  } catch (err) {
    console.error("Gemini pass 1 error, using fallback.", err);
    const enrichedEmails: ScoredEmail[] = emails.map(e => ({
      ...e,
      importance: 5,
      category: 'fyi',
      summary: e.subject
    }));
    setEmailCache(enrichedEmails);
    
    let digest = "📊 *Daily Email Digest (Fallback)*\n\n";
    enrichedEmails.slice(0,10).forEach(e => {
        digest += `- ${e.summary}\n`;
    });
    return digest;
  }
}

export async function chat(phoneNumber: string, userMessage: string): Promise<string> {
  const model = genAI.getGenerativeModel({ model: "gemini-2.5-pro" });
  
  if (!chatHistory.has(phoneNumber)) {
    chatHistory.set(phoneNumber, []);
  }
  const history = chatHistory.get(phoneNumber)!;

  const contextStr = emailCache.map(e => 
    `Subject: ${e.subject} | From: ${e.sender} | Summary: ${e.summary} | Detailed: ${e.detailed_summary || ''}`
  ).join("\n");

  const systemPrompt = `You are a helpful assistant for HS Traders.
  Here are the recent emails:\n${contextStr}\n
  Answer the user's question about these emails in simple, polite terms.
  Provide the answer in both English and Hindi.`;

  const messages = [
    { role: "user", parts: [{ text: systemPrompt }] },
    { role: "model", parts: [{ text: "Got it. How can I help?" }] },
    ...history,
    { role: "user", parts: [{ text: userMessage }] }
  ];

  try {
    const chatSession = model.startChat({ history: messages.slice(0, -1) });
    const result = await chatSession.sendMessage(userMessage);
    const reply = result.response.text();
    
    history.push({ role: "user", parts: [{ text: userMessage }] });
    history.push({ role: "model", parts: [{ text: reply }] });
    
    if (history.length > 20) {
      history.splice(0, history.length - 20);
    }
    
    return reply;
  } catch (err) {
    console.error("Chat error", err);
    return "Sorry, I am having trouble answering right now.";
  }
}
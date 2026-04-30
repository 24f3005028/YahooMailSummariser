import { ImapFlow } from 'imapflow';
import { simpleParser, ParsedMail } from 'mailparser';

export interface EmailItem {
  id: number;
  folder: string;
  sender: string;
  subject: string;
  snippet: string;
}

export async function fetchEmails(): Promise<EmailItem[]> {
  const client = new ImapFlow({
    host: 'imap.mail.yahoo.com',
    port: 993,
    secure: true,
    auth: {
      user: process.env.YAHOO_EMAIL || '',
      pass: process.env.YAHOO_APP_PASSWORD || ''
    },
    logger: false
  });

  const emails: EmailItem[] = [];

  try {
    await client.connect();
    
    // Fetch from INBOX and Bulk Mail
    const folders = ['INBOX', 'Bulk Mail'];
    
    // Start of the day before
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);
    const since = yesterday;

    for (const folder of folders) {
      try {
        const lock = await client.getMailboxLock(folder);
        try {
          for await (const message of client.fetch({ since }, { envelope: true, source: true })) {
            const rawSource = message.source?.toString('utf-8') || '';
            if (!rawSource) continue;
            
            const parsed: ParsedMail = await simpleParser(rawSource);
            
            let bodyText = parsed.text || '';
            // Truncate to 3000 chars
            if (bodyText.length > 3000) {
              bodyText = bodyText.substring(0, 3000);
            }
            // Snippet of 500 chars for AI
            const snippet = bodyText.substring(0, 500);

            emails.push({
              id: message.uid,
              folder: folder,
              sender: parsed.from?.text || (message.envelope?.from?.[0]?.address) || 'Unknown',
              subject: parsed.subject || message.envelope?.subject || 'No Subject',
              snippet: snippet
            });
          }
        } finally {
          lock.release();
        }
      } catch (err) {
        console.error(`Folder ${folder} skipped or error:`, err);
      }
    }
  } catch (err) {
    console.error('Yahoo IMAP Connection Error:', err);
  } finally {
    await client.logout();
  }

  return emails;
}

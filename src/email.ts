import { ImapFlow, ListResponse } from 'imapflow';
import { simpleParser, ParsedMail } from 'mailparser';

export interface AttachmentInfo {
  filename: string;
  sizeKb: number;
  contentType: string;
  disposition?: string;
}

export interface EmailItem {
  id: number;
  folder: string;
  sender: string;
  subject: string;
  snippet: string;
  date?: string;
  attachments: AttachmentInfo[];
}

// Folders to ALWAYS skip — no useful mail here
const SKIP_FOLDERS = new Set([
  'Drafts', 'Draft', 'Sent', 'Sent Messages', 'Sent Items',
  'Trash', 'Deleted Messages', 'Deleted Items',
  'Archive', 'Outbox',
]);

/**
 * Strip HTML tags to extract readable plain text.
 * Used as fallback when an email has no text/plain part (e.g. HDFC InstaAlerts,
 * ICICI transaction confirmations — both are HTML-only emails).
 */
function stripHtml(html: string): string {
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/div>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&rsquo;/gi, "'")
    .replace(/&lsquo;/gi, "'")
    .replace(/[ \t]{2,}/g, ' ')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l.length > 0)
    .join('\n')
    .trim();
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
    logger: false,
    // Yahoo drops idle connections after 20 min — increase socket timeout
    socketTimeout: 30000,
  });

  const emails: EmailItem[] = [];

  try {
    await client.connect();
    console.log('\n✅ Connected to Yahoo IMAP\n');

    // ── Step 1: Discover ALL folders dynamically ──────────────────────────
    const allFolders: ListResponse[] = await client.list();

    console.log(`📂 All folders found on Yahoo account (${allFolders.length} total):`);
    allFolders.forEach(f => {
      const willSkip = SKIP_FOLDERS.has(f.name) || f.flags?.has('\\Noselect');
      console.log(`   ${willSkip ? '⏭️  SKIP' : '✅ SCAN'}  "${f.path}"  (name: "${f.name}")`);
    });

    // Filter to selectable, non-skipped folders
    const foldersToScan = allFolders.filter(f =>
      !f.flags?.has('\\Noselect') &&
      !SKIP_FOLDERS.has(f.name) &&
      !f.name.toLowerCase().includes('draft') &&
      !f.name.toLowerCase().includes('sent') &&
      !f.name.toLowerCase().includes('trash') &&
      !f.name.toLowerCase().includes('deleted') &&
      !f.name.toLowerCase().includes('archive')
    );

    console.log(`\n🔍 Will scan ${foldersToScan.length} folder(s):`);
    foldersToScan.forEach(f => console.log(`   → "${f.path}"`));

    // ── Step 2: Strict yesterday window in IST (00:00 to 23:59:59) ───────
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowUtcMs = Date.now();
    const nowIstMs = nowUtcMs + IST_OFFSET_MS;
    const nowIst = new Date(nowIstMs);
    const y = nowIst.getUTCFullYear();
    const m = nowIst.getUTCMonth();
    const d = nowIst.getUTCDate();

    // today 00:00 IST converted to UTC instant
    const todayStartUtcMs = Date.UTC(y, m, d, 0, 0, 0, 0) - IST_OFFSET_MS;
    const yesterdayStart = new Date(todayStartUtcMs - 24 * 60 * 60 * 1000);
    const todayStart = new Date(todayStartUtcMs);

    console.log(
      `\n📅 Fetching emails for STRICT yesterday only: ` +
      `${yesterdayStart.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST ` +
      `to ${new Date(todayStart.getTime() - 1).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST\n`
    );

    let globalIndex = 1;

    // ── Step 3: Fetch from each folder ───────────────────────────────────
    for (const folder of foldersToScan) {
      console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
      console.log(`📁 Scanning folder: "${folder.path}"`);

      const lock = await client.getMailboxLock(folder.path);
      let folderCount = 0;

      try {
        const status = await client.status(folder.path, { messages: true, unseen: true });
        console.log(`   Total messages in folder: ${status.messages ?? 'unknown'} | Unseen: ${status.unseen ?? 'unknown'}`);

        for await (const message of client.fetch({ since: yesterdayStart, before: todayStart }, {
          envelope: true,
          source: true,
        })) {
          const rawSource = message.source?.toString('utf-8') || '';
          if (!rawSource) continue;

          let parsed: ParsedMail;
          try {
            parsed = await simpleParser(rawSource);
          } catch {
            console.warn(`   ⚠️  Failed to parse message UID ${message.uid} — skipping`);
            continue;
          }

          const sender = parsed.from?.text
            || message.envelope?.from?.[0]?.address
            || 'Unknown';
          const subject = parsed.subject
            || message.envelope?.subject
            || 'No Subject';
          const dateStr = parsed.date?.toISOString()
            || message.envelope?.date?.toISOString()
            || '';

          // ── Body extraction ────────────────────────────────────────────
          // Priority: text/plain → stripped HTML → empty string
          // HDFC InstaAlerts and ICICI transaction emails are HTML-only,
          // so parsed.text is empty for those. The HTML fallback captures
          // the transaction details (amount, A/c number, merchant).
          let bodyText = '';
          if (parsed.text && parsed.text.trim().length > 10) {
            bodyText = parsed.text;
          } else if (parsed.html && parsed.html.trim().length > 0) {
            bodyText = stripHtml(parsed.html);
            console.log(`   ℹ️  UID ${message.uid} — no plain text, used HTML fallback (${bodyText.length} chars after strip)`);
          }

          if (bodyText.length > 3000) bodyText = bodyText.substring(0, 3000);
          const snippet = bodyText.substring(0, 600);

          // ── Attachment extraction ──────────────────────────────────────
          const attachments: AttachmentInfo[] = (parsed.attachments || [])
            .filter(att => att.size && att.size > 0)          // skip inline 1x1 tracking pixels
            .filter(att => {
              const ct = att.contentType || '';
              // Keep only real documents — exclude inline images
              return !ct.startsWith('image/') || att.contentDisposition === 'attachment';
            })
            .map(att => ({
              filename:    att.filename || `attachment.${att.contentType?.split('/')[1] || 'bin'}`,
              sizeKb:      Math.round((att.size || 0) / 1024 * 10) / 10,
              contentType: att.contentType || 'application/octet-stream',
              disposition: att.contentDisposition,
            }));

          // ── Per-email console log ──────────────────────────────────────
          const attNote = attachments.length > 0
            ? ` [${attachments.length} attachment(s): ${attachments.map(a => a.filename).join(', ')}]`
            : '';
          console.log(
            `   [${String(globalIndex).padStart(3, ' ')}] UID:${String(message.uid).padEnd(6)} ` +
            `| ${folder.path.padEnd(12)} ` +
            `| From: ${sender.substring(0, 30).padEnd(30)} ` +
            `| Subject: "${subject.substring(0, 50)}"` +
            attNote
          );
          if (snippet.length === 0) {
            console.warn(`   ⚠️  UID ${message.uid} — body is empty after both plain and HTML extraction`);
          }

          emails.push({
            id: message.uid,
            folder: folder.path,
            sender,
            subject,
            snippet,
            date: dateStr,
            attachments,
          });

          folderCount++;
          globalIndex++;
        }

        console.log(`   ✅ Done — ${folderCount} email(s) fetched from "${folder.path}"`);

      } catch (err: any) {
        if (err?.mailboxMissing) {
          console.warn(`   ⚠️  Folder "${folder.path}" reported missing by server — skipping`);
        } else {
          console.error(`   ❌ Error in "${folder.path}":`, err?.message ?? err);
        }
      } finally {
        lock.release();
      }
    }

  } catch (err) {
    console.error('❌ Yahoo IMAP Connection Error:', err);
  } finally {
    try { await client.logout(); } catch { /* already disconnected */ }
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`📬 TOTAL emails fetched across all folders: ${emails.length}`);
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  }

  return emails;
}

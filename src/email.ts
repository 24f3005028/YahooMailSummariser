import { ImapFlow, ListResponse } from 'imapflow';
import { simpleParser, ParsedMail } from 'mailparser';

export interface EmailItem {
  id: number;
  folder: string;
  sender: string;
  subject: string;
  snippet: string;
  date?: string;
}

// Folders to ALWAYS skip — no useful mail here
const SKIP_FOLDERS = new Set([
  'Drafts', 'Draft', 'Sent', 'Sent Messages', 'Sent Items',
  'Trash', 'Deleted Messages', 'Deleted Items',
  'Archive', 'Outbox',
]);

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
      !f.flags?.has('\\Noselect') &&           // can't SELECT virtual folders
      !SKIP_FOLDERS.has(f.name) &&              // skip drafts/sent/trash etc
      !f.name.toLowerCase().includes('draft') &&
      !f.name.toLowerCase().includes('sent') &&
      !f.name.toLowerCase().includes('trash') &&
      !f.name.toLowerCase().includes('deleted') &&
      !f.name.toLowerCase().includes('archive')
    );

    console.log(`\n🔍 Will scan ${foldersToScan.length} folder(s):`);
    foldersToScan.forEach(f => console.log(`   → "${f.path}"`));

    // ── Step 2: Date range — midnight yesterday to now ───────────────────
    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    yesterday.setHours(0, 0, 0, 0);
    console.log(`\n📅 Fetching emails since: ${yesterday.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })} IST\n`);

    let globalIndex = 1;

    // ── Step 3: Fetch from each folder ───────────────────────────────────
    for (const folder of foldersToScan) {
      console.log(`\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━`);
      console.log(`📁 Scanning folder: "${folder.path}"`);

      const lock = await client.getMailboxLock(folder.path);
      let folderCount = 0;

      try {
        // Check how many messages exist total first
        const status = await client.status(folder.path, { messages: true, unseen: true });
        console.log(`   Total messages in folder: ${status.messages ?? 'unknown'} | Unseen: ${status.unseen ?? 'unknown'}`);

        for await (const message of client.fetch({ since: yesterday }, {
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

          let bodyText = parsed.text || '';
          if (bodyText.length > 3000) bodyText = bodyText.substring(0, 3000);
          const snippet = bodyText.substring(0, 500);

          // ── Per-email console log ─────────────────────────────────────
          console.log(
            `   [${String(globalIndex).padStart(3, ' ')}] UID:${String(message.uid).padEnd(6)} ` +
            `| ${folder.path.padEnd(12)} ` +
            `| From: ${sender.substring(0, 30).padEnd(30)} ` +
            `| Subject: "${subject.substring(0, 55)}"`
          );

          emails.push({
            id: message.uid,
            folder: folder.path,
            sender,
            subject,
            snippet,
            date: dateStr,
          });

          folderCount++;
          globalIndex++;
        }

        console.log(`   ✅ Done — ${folderCount} email(s) fetched from "${folder.path}"`);

      } catch (err: any) {
        // Non-fatal: log clearly and move on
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

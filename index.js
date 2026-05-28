const express = require('express');
const { google } = require('googleapis');
const { WebClient } = require('@slack/web-api');
const { createClient } = require('@supabase/supabase-js');
require('dotenv').config();

const app = express();
app.use(express.json());

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const slack = new WebClient(process.env.SLACK_BOT_TOKEN);

const oauth2Client = new google.auth.OAuth2(
  process.env.GOOGLE_CLIENT_ID,
  process.env.GOOGLE_CLIENT_SECRET,
  process.env.GOOGLE_REDIRECT_URI
);

async function getAuthenticatedClient() {
  const { data: tokenData } = await supabase
    .from('auth_tokens')
    .select('refresh_token')
    .eq('service', 'google_life_ops')
    .single();

  if (!tokenData) throw new Error("No refresh token found. Run /auth first.");
  oauth2Client.setCredentials({ refresh_token: tokenData.refresh_token });
  const { credentials } = await oauth2Client.refreshAccessToken();
  oauth2Client.setCredentials(credentials);
  return oauth2Client;
}

async function scanAndCategorizeEmails(auth) {
  const gmail = google.gmail({ version: 'v1', auth });
  const receipts = [];
  const res = await gmail.users.messages.list({ userId: 'me', q: 'is:unread newer_than:2d' });
  const messages = res.data.messages || [];

  for (const msg of messages) {
    const detail = await gmail.users.messages.get({ userId: 'me', id: msg.id });
    const thread = detail.data;
    const subject = thread.payload.headers.find(h => h.name === 'Subject')?.value || "No Subject";
    const body = thread.snippet;

    let category = '🟡 Action';
    if (/medical|doctor|health/i.test(subject + body)) category = '🔴 Medical';
    else if (/course|learning|study/i.test(subject + body)) category = '🟣 Learning';
    else if (/job|offer|interview|career/i.test(subject + body)) category = '🔵 Career';
    else if (/invoice|bill|payment/i.test(subject + body)) category = '🟠 Financial';

    receipts.push({
      id: thread.id,
      subject,
      category,
      link: `https://mail.google.com/mail/u/0/#inbox/${thread.id}`
    });
  }
  return receipts;
}

app.get('/auth', (req, res) => {
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    prompt: 'consent',
    scope: ['https://www.googleapis.com/auth/gmail.modify', 'https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/tasks'],
  });
  res.redirect(url);
});

app.get('/oauth2callback', async (req, res) => {
  const { code } = req.query;
  const { tokens } = await oauth2Client.getToken(code);
  await supabase.from('auth_tokens').upsert({ service: 'google_life_ops', refresh_token: tokens.refresh_token });
  res.send("Authentication successful! Hermes is now linked.");
});

app.post('/run/life-ops', async (req, res) => {
  try {
    const auth = await getAuthenticatedClient();
    const emailReceipts = await scanAndCategorizeEmails(auth);
    const reportText = emailReceipts.map(r => `${r.category} | ${r.subject} | <${r.link}|Link>`).join('\n');
    await slack.chat.postMessage({
      channel: process.env.SLACK_CHANNEL_ID,
      text: `*Life-Ops Scan Complete*\n\n${reportText || 'No new urgent items.'}`
    });
    res.status(200).json({ status: 'success', processed: emailReceipts.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log('Life-Ops Engine Online'));

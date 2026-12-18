'use strict';

const FALLBACK_EMAIL = process.env.FEEDBACK_TO_EMAIL || '493832816@qq.com';
const MAX_TOPIC = 80;
const MAX_NAME = 60;
const MAX_CONTACT = 120;
const MAX_MESSAGE = 2000;
const MAX_PAGE = 240;
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_REQUESTS = 5;

// Best-effort per-instance rate limiter (resets on cold start).
const rateBuckets = new Map();

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Cache-Control', 'no-store');
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function isRateLimited(ip) {
  const now = Date.now();
  const entries = (rateBuckets.get(ip) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (entries.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(ip, entries);
    return true;
  }
  entries.push(now);
  rateBuckets.set(ip, entries);
  return false;
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLen);
}

function detectWebhookType(url) {
  const explicit = (process.env.FEEDBACK_WEBHOOK_TYPE || '').trim().toLowerCase();
  if (['feishu', 'lark', 'wecom', 'dingtalk', 'generic'].includes(explicit)) {
    return explicit === 'lark' ? 'feishu' : explicit;
  }
  const lower = url.toLowerCase();
  if (lower.includes('open.feishu.cn') || lower.includes('open.larksuite.com')) return 'feishu';
  if (lower.includes('qyapi.weixin.qq.com')) return 'wecom';
  if (lower.includes('oapi.dingtalk.com')) return 'dingtalk';
  return 'generic';
}

function buildPlainText(entry) {
  const lines = [
    '【CyberFrank 官网新留言】',
    `主题：${entry.topic}`,
    `称呼：${entry.name || '匿名访客'}`,
    `联系方式：${entry.contact || '未留'}`,
    `来源：${entry.page || 'https://cyberfrank.is-a.dev/'}`,
    `时间：${entry.timestamp}`,
    '---',
    entry.message,
  ];
  return lines.join('\n');
}

async function sendWebhook(url, entry, text) {
  const kind = detectWebhookType(url);
  let body;
  if (kind === 'feishu') {
    body = { msg_type: 'text', content: { text } };
  } else if (kind === 'wecom' || kind === 'dingtalk') {
    body = { msgtype: 'text', text: { content: text } };
  } else {
    body = { text, content: text, ...entry };
  }

  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });

  if (!resp.ok) {
    throw new Error(`Webhook HTTP ${resp.status}`);
  }

  const raw = await resp.text();
  if (raw) {
    try {
      const data = JSON.parse(raw);
      if (typeof data.code === 'number' && data.code !== 0) {
        throw new Error(`Webhook error code=${data.code}: ${data.msg || ''}`);
      }
      if (typeof data.errcode === 'number' && data.errcode !== 0) {
        throw new Error(`Webhook errcode=${data.errcode}: ${data.errmsg || ''}`);
      }
      if (typeof data.StatusCode === 'number' && data.StatusCode !== 0) {
        throw new Error(`Webhook StatusCode=${data.StatusCode}: ${data.StatusMessage || ''}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Webhook ')) throw err;
    }
  }
}

async function sendResend(apiKey, entry, text) {
  const from = process.env.FEEDBACK_FROM_EMAIL || 'CyberFrank Feedback <onboarding@resend.dev>';
  const to = (process.env.FEEDBACK_TO_EMAIL || FALLBACK_EMAIL)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const payload = {
    from,
    to,
    subject: `[CyberFrank 留言] ${entry.topic}`,
    text,
  };

  const resp = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });

  if (!resp.ok) {
    const detail = await resp.text().catch(() => '');
    throw new Error(`Resend HTTP ${resp.status}: ${detail.slice(0, 200)}`);
  }
}

function getConfiguredChannels() {
  const webhookUrl = (process.env.FEEDBACK_WEBHOOK_URL || '').trim();
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  return { webhookUrl, resendKey, configured: Boolean(webhookUrl || resendKey) };
}

module.exports = async function handler(req, res) {
  setCorsHeaders(res);

  if (req.method === 'OPTIONS') {
    return res.status(204).end();
  }

  const { webhookUrl, resendKey, configured } = getConfiguredChannels();

  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, configured, method: 'POST' });
  }

  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, code: 'METHOD_NOT_ALLOWED', error: '仅支持 POST 请求。' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      return res.status(400).json({ ok: false, code: 'INVALID_JSON', error: '请求格式不正确。' });
    }
  }
  if (!body || typeof body !== 'object') {
    return res.status(400).json({ ok: false, code: 'INVALID_BODY', error: '缺少留言内容。' });
  }

  // Honeypot field: silently pretend success for bots.
  if (typeof body.website === 'string' && body.website.trim().length > 0) {
    return res.status(200).json({ ok: true });
  }

  const ip = getClientIp(req);
  if (isRateLimited(ip)) {
    return res.status(429).json({
      ok: false,
      code: 'RATE_LIMITED',
      error: '提交过于频繁，请 10 分钟后再试，或直接发邮件联系。',
      fallbackEmail: FALLBACK_EMAIL,
    });
  }

  const topic = cleanText(body.topic, MAX_TOPIC) || '其他建议';
  const name = cleanText(body.name, MAX_NAME);
  const contact = cleanText(body.contact, MAX_CONTACT);
  const message = cleanText(body.message, MAX_MESSAGE);
  const page = cleanText(body.page || req.headers.origin || '', MAX_PAGE);

  if (message.length < 5) {
    return res.status(400).json({
      ok: false,
      code: 'MESSAGE_TOO_SHORT',
      error: '请至少填写 5 个字的留言内容。',
    });
  }

  if (!configured) {
    return res.status(503).json({
      ok: false,
      code: 'NOT_CONFIGURED',
      error: '站内推送通道尚未完成配置，请使用下方邮箱或 GitHub 通道发送。',
      fallbackEmail: FALLBACK_EMAIL,
    });
  }

  const timestamp = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  }) + ' (UTC+8)';

  const entry = { topic, name, contact, message, page, timestamp };
  const text = buildPlainText(entry);

  const tasks = [];
  if (webhookUrl) tasks.push(sendWebhook(webhookUrl, entry, text));
  if (resendKey) tasks.push(sendResend(resendKey, entry, text));

  const results = await Promise.allSettled(tasks);
  const succeeded = results.filter((r) => r.status === 'fulfilled').length;

  if (succeeded === 0) {
    const reasons = results
      .filter((r) => r.status === 'rejected')
      .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
    console.error('Feedback delivery failed:', reasons.join(' | '));
    return res.status(502).json({
      ok: false,
      code: 'DELIVERY_FAILED',
      error: '留言推送暂时失败，请使用下方邮箱或 GitHub 通道发送。',
      fallbackEmail: FALLBACK_EMAIL,
    });
  }

  return res.status(200).json({ ok: true, delivered: succeeded });
};

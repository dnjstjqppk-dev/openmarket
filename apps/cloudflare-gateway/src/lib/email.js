// apps/cloudflare-gateway/src/lib/email.js
// Outbound mail via the Resend HTTP API (no SDK dependency).
// Fail-closed: without RESEND_API_KEY + EMAIL_FROM nothing is sent and callers
// keep their honest NOT_INTEGRATED messaging. EMAIL_FROM must be a domain the
// operator verified in Resend (DNS), otherwise the provider rejects the send.

export function emailConfigured(env) {
  return Boolean(env.RESEND_API_KEY && /.+@.+\..+/.test(String(env.EMAIL_FROM || '')));
}

export function storefrontBaseUrl(env) {
  return String(env.PUBLIC_STOREFRONT_URL || 'https://olmoa.com').replace(/\/+$/, '');
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

/** Throws on provider failure so the caller can answer 503 (retryable), never a fake "sent". */
export async function sendEmail(env, { to, subject, html, text }) {
  const body = { from: env.EMAIL_FROM, to: [to], subject, html };
  // Korean webmail (Naver/Daum) scores HTML-only mail as spam-like: always ship a plain-text part.
  if (text) body.text = text;
  // The sender is a no-reply address; replies go to customer service when one is configured.
  if (EMAIL_RE.test(String(env.EMAIL_REPLY_TO || ''))) body.reply_to = [env.EMAIL_REPLY_TO];
  let res;
  try {
    res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      // A hung provider must not hold the buyer's request open.
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    throw new Error(`EMAIL_SEND_FAILED network ${e && e.name ? e.name : ''}`.trim());
  }
  if (!res.ok) {
    const detail = await res.text().then((t) => t.slice(0, 300)).catch(() => '');
    throw new Error(`EMAIL_SEND_FAILED ${res.status} ${detail}`.trim());
  }
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// One transactional layout: heading, short body, a button, the raw link (some clients strip buttons),
// a safety line and a no-reply footer. Inline styles only — mail clients drop <style> blocks.
function actionMail({ subject, heading, lines, cta, link, note }) {
  const href = esc(link);
  const html = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>`
    + '<body style="margin:0;padding:0;background:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,\'Apple SD Gothic Neo\',\'Malgun Gothic\',sans-serif;color:#1d1d1f;">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f7;padding:24px 12px;"><tr><td align="center">'
    + '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#ffffff;border-radius:12px;padding:32px 28px;">'
    + '<tr><td style="font-size:20px;font-weight:800;letter-spacing:-0.3px;padding-bottom:20px;">OLMOA</td></tr>'
    + `<tr><td style="font-size:18px;font-weight:700;padding-bottom:12px;">${esc(heading)}</td></tr>`
    + lines.map((l) => `<tr><td style="font-size:14px;line-height:1.6;color:#424245;padding-bottom:8px;">${esc(l)}</td></tr>`).join('')
    + `<tr><td style="padding:20px 0;"><a href="${href}" style="display:inline-block;background:#1d1d1f;color:#ffffff;text-decoration:none;font-size:15px;font-weight:700;padding:12px 24px;border-radius:8px;">${esc(cta)}</a></td></tr>`
    + `<tr><td style="font-size:12px;line-height:1.5;color:#6e6e73;padding-bottom:16px;">버튼이 열리지 않으면 아래 주소를 브라우저에 붙여 넣어 주세요.<br><a href="${href}" style="color:#0066cc;word-break:break-all;">${href}</a></td></tr>`
    + `<tr><td style="font-size:12px;line-height:1.5;color:#6e6e73;border-top:1px solid #e5e5ea;padding-top:16px;">${esc(note)}<br>이 메일은 발신 전용입니다. 문의는 OLMOA 고객센터를 이용해 주세요.</td></tr>`
    + '</table></td></tr></table></body></html>';
  const text = ['OLMOA', '', heading, '', ...lines, '', `${cta}: ${link}`, '', note, '이 메일은 발신 전용입니다. 문의는 OLMOA 고객센터를 이용해 주세요.'].join('\n');
  return { subject, html, text };
}

export function resetPasswordMail(env, link) {
  return actionMail({
    subject: '[OLMOA] 비밀번호 재설정 안내',
    heading: '비밀번호 재설정',
    lines: ['비밀번호 재설정을 요청하셨습니다.', '아래 버튼을 눌러 30분 안에 새 비밀번호를 설정해 주세요.'],
    cta: '비밀번호 재설정하기',
    link,
    note: '본인이 요청하지 않았다면 이 메일을 무시해 주세요. 비밀번호는 바뀌지 않습니다.'
  });
}

export function verifyEmailMail(env, link) {
  return actionMail({
    subject: '[OLMOA] 이메일 주소 인증',
    heading: '이메일 주소 인증',
    lines: ['OLMOA 가입을 환영합니다.', '아래 버튼을 눌러 이메일 인증을 완료해 주세요. 링크는 24시간 동안 유효합니다.'],
    cta: '이메일 인증하기',
    link,
    note: '본인이 가입하지 않았다면 이 메일을 무시해 주세요.'
  });
}

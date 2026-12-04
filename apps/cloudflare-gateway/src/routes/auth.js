// apps/cloudflare-gateway/src/routes/auth.js
// Unified authentication. Every role logs in with a users-table account and a PBKDF2 password.

import { hashPassword, verifyPassword, randomToken, sha256Hex } from '../utils/crypto-auth.js';
import { issueToken, issueRefreshToken, useRefreshToken, requireAuth, ACCESS_TOKEN_TTL_SECONDS, ACCESS_COOKIE, REFRESH_COOKIE, parseCookies, attachAuthCookies, clearAuthCookieHeaders } from '../lib/auth.js';

function withCookies(res, values) {
  for (const v of values) res.headers.append('Set-Cookie', v);
  return res;
}
import { json, readJson, bad, unauthorized, conflict, str, HttpError, unavailable } from '../lib/http.js';
import { emailConfigured, sendEmail, storefrontBaseUrl, resetPasswordMail, verifyEmailMail } from '../lib/email.js';
import { newId, sqlNow } from '../lib/ids.js';
import { grantCreditStatements, getActiveOperator } from '../lib/ledger.js';
import { exportCustomerData, withdrawalBlockers, withdrawCustomer } from '../services/privacy.js';
import { ipAllowed, clientIp, twoFactorRequired } from '../lib/admin-policy.js';
import { verifyAdminSecondFactor } from './admin-security.js';
import { currentLegalVersion } from './legal.js';

const MAX_FAILED = 5;
const LOCK_MS = 15 * 60 * 1000;
const WELCOME_CREDIT = 10000;
const ROLE_ALIASES = { ADMIN: 'ROLE_ADMIN', ROLE_ADMIN: 'ROLE_ADMIN', PARTNER: 'ROLE_PARTNER', ROLE_PARTNER: 'ROLE_PARTNER', CUSTOMER: 'ROLE_CUSTOMER', ROLE_CUSTOMER: 'ROLE_CUSTOMER' };

export function validatePassword(pw) {
  if (typeof pw !== 'string' || pw.length < 10 || pw.length > 128) throw bad('WEAK_PASSWORD', '비밀번호는 10자 이상 128자 이하여야 합니다.');
  const classes = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) throw bad('WEAK_PASSWORD', '비밀번호는 영문 대/소문자, 숫자, 특수문자 중 3종류 이상을 포함해야 합니다.');
}

export function publicUser(u) {
  return { id: u.id, email: u.email, full_name: u.full_name, name: u.full_name, phone: u.phone, role: u.role, email_verified: u.email_verified, locale: u.locale || 'ko-KR' };
}

/** 6-2: storefront locale tags (sub-path mirrors /en /ja). */
export const STORE_LOCALES = ['ko-KR', 'en-US', 'ja-JP', 'zh-TW'];
export function requireLocale(raw) {
  const v = String(raw || '').trim();
  if (!STORE_LOCALES.includes(v)) throw bad('INVALID_LOCALE', '지원하지 않는 언어입니다.');
  return v;
}

// At most one mail per account per minute and three per hour, counted from the issued tokens
// (reset-token pruning keeps the newest three unused rows, so the hourly cap stays observable).
const MAIL_TOKEN_TABLES = new Set(['password_reset_tokens', 'email_verification_tokens']);
export async function mailThrottled(env, table, userId) {
  if (!MAIL_TOKEN_TABLES.has(table)) throw new Error(`mailThrottled: unknown table ${table}`);
  const row = await env.DB.prepare(
    `SELECT COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-60 seconds') THEN 1 ELSE 0 END), 0) AS last_minute, COUNT(*) AS last_hour
       FROM ${table} WHERE user_id = ? AND created_at >= datetime('now', '-1 hour')`
  ).bind(userId).first();
  return Number(row?.last_minute || 0) >= 1 || Number(row?.last_hour || 0) >= 3;
}

export async function handleAuthRoutes(request, url, env, corsHeaders) {
  if (!url.pathname.startsWith('/api/v1/auth')) return null;
  const p = url.pathname;

  if (p === '/api/v1/auth/login' && request.method === 'POST') {
    const body = await readJson(request);
    const email = str(body.email, { field: '이메일', max: 254 }).toLowerCase();
    const password = typeof body.password === 'string' ? body.password : '';
    const expectedRole = ROLE_ALIASES[String(body.role || 'CUSTOMER').toUpperCase()] || 'ROLE_CUSTOMER';
    if (!email || !password) throw bad('CREDENTIALS_REQUIRED', '이메일과 비밀번호를 입력해 주세요.');

    const user = await env.DB.prepare('SELECT * FROM users WHERE LOWER(email) = ?').bind(email).first();
    const generic = unauthorized('이메일 또는 비밀번호가 올바르지 않습니다.');
    if (!user) { await verifyPassword(password, 'pbkdf2:100000:00:00'); throw generic; }
    // P2-SEC-09: the password is verified BEFORE the lock is revealed. A wrong password
    // always yields the generic 401 (locked or not); the 423 goes only to a caller who
    // already knows the password — i.e. the real owner, who needs the "wait" guidance.
    const ok = await verifyPassword(password, user.password_hash);
    const locked = user.locked_until && user.locked_until > sqlNow();
    if (locked && ok) throw new HttpError(423, 'ACCOUNT_LOCKED', '로그인 시도가 너무 많아 잠시 잠겼습니다. 15분 후 다시 시도해 주세요.');
    if (locked) throw generic;
    if (!ok) {
      const fails = Number(user.failed_login_count || 0) + 1;
      await env.DB.prepare('UPDATE users SET failed_login_count = ?, locked_until = ? WHERE id = ?')
        .bind(fails >= MAX_FAILED ? 0 : fails, fails >= MAX_FAILED ? sqlNow(LOCK_MS) : null, user.id).run();
      throw generic;
    }
    if (Number(user.is_active) !== 1) throw new HttpError(403, 'ACCOUNT_DISABLED', '비활성화된 계정입니다.');
    if (user.role !== expectedRole) throw generic; // do not reveal which role the account has
    let mfa = false;
    if (user.role === 'ROLE_ADMIN') {
      if (!ipAllowed(env, clientIp(request))) throw new HttpError(403, 'ADMIN_IP_NOT_ALLOWED', '허용되지 않은 위치에서의 관리자 로그인입니다.');
      if (user.totp_enabled_at) {
        if (!body.otp && !body.recovery_code) throw new HttpError(401, 'OTP_REQUIRED', '인증 앱의 6자리 코드를 입력해 주세요.');
        if (!(await verifyAdminSecondFactor(env, user, { otp: body.otp, recoveryCode: body.recovery_code }))) {
          const fails = Number(user.failed_login_count || 0) + 1;
          await env.DB.prepare('UPDATE users SET failed_login_count = ?, locked_until = ? WHERE id = ?')
            .bind(fails >= MAX_FAILED ? 0 : fails, fails >= MAX_FAILED ? sqlNow(LOCK_MS) : null, user.id).run();
          throw new HttpError(401, 'OTP_INVALID', '인증 코드가 올바르지 않거나 이미 사용되었습니다.');
        }
        mfa = true;
      }
    }
    await env.DB.prepare('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?').bind(user.id).run();

    let partner = null;
    if (user.role === 'ROLE_PARTNER') {
      partner = await env.DB.prepare('SELECT id, business_name, status, sales_model FROM partners WHERE owner_user_id = ?').bind(user.id).first();
      if (!partner) throw new HttpError(403, 'PARTNER_PROFILE_MISSING', '입점사 정보가 연결되지 않은 판매자 계정입니다.');
    }
    const token = await issueToken(env, user, partner, { mfa });
    const refreshToken = await issueRefreshToken(env, user, { mfa });
    const payload = {
      role: user.role, token, refresh_token: refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user: publicUser(user),
      ...(user.role === 'ROLE_ADMIN' ? { admin_role: user.admin_role, mfa_enabled: Boolean(user.totp_enabled_at), mfa_setup_required: !user.totp_enabled_at && twoFactorRequired(env) } : {}),
      ...(user.role === 'ROLE_CUSTOMER' ? { customer_id: user.id } : {}),
      ...(partner ? { partner_id: partner.id, partner } : {})
    };
    // P0-2: JSON tokens stay for native/mobile clients; web apps use the
    // httpOnly cookies and MUST NOT persist the JSON tokens (see web auth stores).
    return attachAuthCookies(json(corsHeaders, { success: true, ...payload, data: payload }), env, { token, refreshToken });
  }

  // P2-SEC-07: rotate a single-use refresh token into a fresh access + refresh pair.
  // P0-2: the presented token comes from the JSON body (native) or the
  // httpOnly refresh cookie (web); rotation re-sets both cookies.
  if (p === '/api/v1/auth/refresh' && request.method === 'POST') {
    const body = await readJson(request);
    const raw = str(body.refresh_token, { field: '리프레시 토큰', max: 200 }) || parseCookies(request)[REFRESH_COOKIE] || '';
    if (!raw) throw bad('REFRESH_TOKEN_REQUIRED', '리프레시 토큰이 필요합니다.');
    const { user, mfa } = await useRefreshToken(env, raw);
    let partner = null;
    if (user.role === 'ROLE_PARTNER') {
      partner = await env.DB.prepare('SELECT id, business_name, status, sales_model FROM partners WHERE owner_user_id = ?').bind(user.id).first();
      if (!partner) throw new HttpError(403, 'PARTNER_PROFILE_MISSING', '입점사 정보가 연결되지 않은 판매자 계정입니다.');
    }
    const token = await issueToken(env, user, partner, { mfa });
    const refreshToken = await issueRefreshToken(env, user, { mfa });
    const payload = {
      role: user.role, token, refresh_token: refreshToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user: publicUser(user),
      ...(user.role === 'ROLE_ADMIN' ? { admin_role: user.admin_role, mfa_enabled: Boolean(user.totp_enabled_at) } : {}),
      ...(user.role === 'ROLE_CUSTOMER' ? { customer_id: user.id } : {}),
      ...(partner ? { partner_id: partner.id, partner } : {})
    };
    return attachAuthCookies(json(corsHeaders, { success: true, ...payload, data: payload }), env, { token, refreshToken });
  }

  if (p === '/api/v1/auth/register' && request.method === 'POST') {
    const body = await readJson(request);
    const email = str(body.email, { field: '이메일', max: 254, required: true }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw bad('INVALID_EMAIL', '이메일 형식이 올바르지 않습니다.');
    const fullName = str(body.full_name || body.name, { field: '성명', max: 50, required: true });
    const phone = str(body.phone, { field: '휴대폰 번호', max: 20, required: true });
    if (!/^01[016789]-?\d{3,4}-?\d{4}$/.test(phone)) throw bad('INVALID_PHONE', '휴대폰 번호 형식이 올바르지 않습니다.');
    if (body.agree_terms !== true || body.agree_privacy !== true) throw bad('CONSENT_REQUIRED', '이용약관 및 개인정보 수집·이용에 동의해 주세요.');
    validatePassword(body.password);

    const exists = await env.DB.prepare('SELECT id FROM users WHERE LOWER(email) = ?').bind(email).first();
    if (exists) throw conflict('EMAIL_TAKEN', '이미 등록된 이메일입니다.');
    const userId = newId('usr');
    const hash = await hashPassword(body.password);
    // 5-6: each consent row stores the agreed document version. Explicit client
    // values win (older apps); otherwise the server fills the current versions.
    const explicitTerms = str(body.terms_version, { max: 40 }) || null;
    const explicitPrivacy = str(body.privacy_version, { max: 40 }) || null;
    const termsVersion = explicitTerms || (await currentLegalVersion(env, 'TERMS')) || null;
    const privacyVersion = explicitPrivacy || explicitTerms || (await currentLegalVersion(env, 'PRIVACY')) || null;
    const marketingVersion = explicitTerms || explicitPrivacy || termsVersion;
    const st = [
      env.DB.prepare(`INSERT INTO users (id, email, password_hash, full_name, phone, role, is_active) VALUES (?, ?, ?, ?, ?, 'ROLE_CUSTOMER', 1)`)
        .bind(userId, email, hash, fullName, phone),
      // P2R-03: the required consents are history rows, stored atomically with the account.
      env.DB.prepare('INSERT INTO user_consents (id, user_id, consent_type, consented, terms_version) VALUES (?, ?, ?, 1, ?)')
        .bind(newId('cns'), userId, 'TERMS_OF_SERVICE', termsVersion),
      env.DB.prepare('INSERT INTO user_consents (id, user_id, consent_type, consented, terms_version) VALUES (?, ?, ?, 1, ?)')
        .bind(newId('cns'), userId, 'PRIVACY_POLICY', privacyVersion),
      ...(typeof body.agree_marketing === 'boolean'
        ? [env.DB.prepare('INSERT INTO user_consents (id, user_id, consent_type, consented, terms_version) VALUES (?, ?, ?, ?, ?)')
            .bind(newId('cns'), userId, 'MARKETING', body.agree_marketing ? 1 : 0, marketingVersion)]
        : [])
    ];
    // NEW-P0-02: no credit at signup. The welcome grant moves to email verification
    // (verify-email below) so throwaway accounts cannot fund orders.
    try {
      await env.DB.batch(st);
    } catch (e) {
      if (String(e.message).includes('UNIQUE')) throw conflict('EMAIL_TAKEN', '이미 등록된 이메일입니다.');
      throw e;
    }
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    const token = await issueToken(env, user, null);
    const payload = { role: 'ROLE_CUSTOMER', token, customer_id: userId, user: publicUser(user), welcome_credit: 0, expiresIn: 43200 };
    return attachAuthCookies(json(corsHeaders, { success: true, message: '회원가입이 완료되었습니다.', ...payload, data: payload }, 201), env, { token });
  }

  const isSessionProbe = p === '/api/v1/auth/session';
  if ((p === '/api/v1/auth/me' || p === '/api/v1/auth/profile' || isSessionProbe) && request.method === 'GET') {
    // A visitor with no credential at all (no bearer, no access cookie, and no refresh cookie —
    // which the browser sends on /api/v1/auth/*) has nothing to refresh. /auth/session says so with a
    // 200 (web apps probe it on every boot, so a guest page view logs no failed request); /auth/me keeps
    // its 401 contract with code NO_SESSION. A present but invalid credential stays a 401 on both.
    const ck = parseCookies(request);
    if (!request.headers.get('Authorization') && !ck[ACCESS_COOKIE] && !ck[REFRESH_COOKIE]) {
      if (isSessionProbe) return json(corsHeaders, { success: true, authenticated: false, data: null });
      throw new HttpError(401, 'NO_SESSION', '로그인이 필요합니다.');
    }
    const me = await requireAuth(request, env);
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(me.userId).first();
    const credit = await env.DB.prepare('SELECT COALESCE(SUM(amount_delta), 0) AS b FROM user_credits WHERE user_id = ?').bind(me.userId).first('b');
    const coupons = await env.DB.prepare(
      'SELECT COUNT(*) AS c FROM user_coupons uc JOIN coupons c ON c.id = uc.coupon_id WHERE uc.user_id = ? AND uc.is_used = 0 AND c.is_active = 1 AND c.expires_at > ?'
    ).bind(me.userId, sqlNow()).first('c');
    const wish = await env.DB.prepare('SELECT COUNT(*) AS c FROM wishlists WHERE user_id = ?').bind(me.userId).first('c');
    const { results: consents } = await env.DB.prepare(
      `SELECT consent_type, consented, terms_version, created_at AS consented_at FROM user_consents WHERE user_id = ?
       AND rowid IN (SELECT MAX(rowid) FROM user_consents WHERE user_id = ? GROUP BY consent_type) ORDER BY consent_type`
    ).bind(me.userId, me.userId).all();
    const adminInfo = user.role === 'ROLE_ADMIN' ? { admin: { role: user.admin_role, mfa_enabled: Boolean(user.totp_enabled_at), mfa_setup_required: !user.totp_enabled_at && twoFactorRequired(env) } } : {};
    return json(corsHeaders, { success: true, ...(isSessionProbe ? { authenticated: true } : {}), data: { user: publicUser(user), partner_id: me.partnerId, credit_balance: credit, available_coupons: coupons, wishlist_count: wish, consents, ...adminInfo } });
  }

  if (p === '/api/v1/auth/profile' && (request.method === 'PUT' || request.method === 'PATCH')) {
    const me = await requireAuth(request, env);
    const body = await readJson(request);
    const user = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(me.userId).first();
    const fullName = body.full_name !== undefined ? str(body.full_name, { field: '성명', max: 50, required: true }) : user.full_name;
    const phone = body.phone !== undefined ? str(body.phone, { field: '휴대폰 번호', max: 20, required: true }) : user.phone;
    const locale = body.locale !== undefined ? requireLocale(body.locale) : (user.locale || 'ko-KR');
    let hash = user.password_hash;
    let tokenVersion = Number(user.token_version || 0);
    if (body.new_password !== undefined) {
      if (!(await verifyPassword(String(body.current_password || ''), user.password_hash))) throw bad('CURRENT_PASSWORD_MISMATCH', '현재 비밀번호가 일치하지 않습니다.');
      validatePassword(body.new_password);
      hash = await hashPassword(body.new_password);
      tokenVersion += 1; // revoke all other sessions
    }
    await env.DB.prepare('UPDATE users SET full_name = ?, phone = ?, password_hash = ?, token_version = ?, password_changed_at = CASE WHEN ? THEN CURRENT_TIMESTAMP ELSE password_changed_at END, locale = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .bind(fullName, phone, hash, tokenVersion, body.new_password !== undefined ? 1 : 0, locale, me.userId).run();
    // P2R-03: marketing opt-in/out appends a history row; latest row per type is current.
    if (typeof body.agree_marketing === 'boolean') {
      await env.DB.prepare('INSERT INTO user_consents (id, user_id, consent_type, consented, terms_version) VALUES (?, ?, ?, ?, ?)')
        .bind(newId('cns'), me.userId, 'MARKETING', body.agree_marketing ? 1 : 0, str(body.terms_version, { max: 40 }) || null).run();
    }
    const updated = await env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(me.userId).first();
    const token = tokenVersion !== Number(user.token_version || 0) ? await issueToken(env, updated, me.partner, { mfa: me.mfa }) : undefined;
    return attachAuthCookies(json(corsHeaders, { success: true, message: '회원 정보가 수정되었습니다.', data: { user: publicUser(updated), token } }), env, { token });
  }

  // O10: 개인정보 열람 (data-subject export) and 회원 탈퇴 (withdrawal).
  if (p === '/api/v1/auth/privacy/export' && request.method === 'GET') {
    const me = await requireAuth(request, env, ['ROLE_CUSTOMER']);
    return json(corsHeaders, { success: true, data: await exportCustomerData(env, me, request) });
  }

  if (p === '/api/v1/auth/withdraw/precheck' && request.method === 'GET') {
    const me = await requireAuth(request, env, ['ROLE_CUSTOMER']);
    const blockers = await withdrawalBlockers(env, me.userId);
    const credit = await env.DB.prepare('SELECT COALESCE(SUM(amount_delta), 0) AS b FROM user_credits WHERE user_id = ?').bind(me.userId).first('b');
    return json(corsHeaders, { success: true, data: { can_withdraw: blockers.length === 0, blockers, credit_balance: credit } });
  }

  if (p === '/api/v1/auth/withdraw' && request.method === 'POST') {
    const me = await requireAuth(request, env);
    if (me.role !== 'ROLE_CUSTOMER') throw conflict('WITHDRAWAL_NOT_SELF_SERVICE', '판매자·운영자 계정은 정산·계약 정리 후 운영자 절차로 해지합니다.');
    const body = await readJson(request);
    if (body.confirm !== true) throw bad('CONFIRM_REQUIRED', '탈퇴 안내를 확인하고 동의해 주세요.');
    const user = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(me.userId).first();
    if (!(await verifyPassword(String(body.password || ''), user.password_hash))) throw bad('CURRENT_PASSWORD_MISMATCH', '비밀번호가 일치하지 않습니다.');
    const r = await withdrawCustomer(env, me, { acknowledgeCreditForfeit: body.acknowledge_credit_forfeit === true, request });
    return json(corsHeaders, { success: true, message: '회원 탈퇴가 완료되었습니다. 법령에 따라 보관하는 거래 기록은 보관 기간이 끝나면 파기됩니다.', data: r });
  }

  if (p === '/api/v1/auth/logout-all' && request.method === 'POST') {
    const me = await requireAuth(request, env);
    await env.DB.prepare('UPDATE users SET token_version = token_version + 1 WHERE id = ?').bind(me.userId).run();
    return withCookies(json(corsHeaders, { success: true, message: '모든 기기에서 로그아웃되었습니다.' }), clearAuthCookieHeaders(env));
  }

  // P0-2: single-device web logout. Revokes the presented refresh token (body
  // or httpOnly cookie) when there is one and always clears both cookies. The
  // access JWT itself stays valid until its 1h expiry, but it is httpOnly so
  // clearing the cookie removes the browser's ability to present it.
  if (p === '/api/v1/auth/logout' && request.method === 'POST') {
    const body = await readJson(request);
    const raw = str(body.refresh_token, { field: '리프레시 토큰', max: 200 }) || parseCookies(request)[REFRESH_COOKIE] || '';
    if (raw) {
      await env.DB.prepare('DELETE FROM refresh_tokens WHERE token_hash = ?').bind(await sha256Hex(raw)).run();
    }
    return withCookies(json(corsHeaders, { success: true, message: '로그아웃되었습니다.' }), clearAuthCookieHeaders(env));
  }

  if (p === '/api/v1/auth/forgot-password' && request.method === 'POST') {
    const body = await readJson(request);
    const email = str(body.email, { field: '이메일', max: 254, required: true }).toLowerCase();
    const user = await env.DB.prepare('SELECT id FROM users WHERE LOWER(email) = ?').bind(email).first();
    let devToken;
    // NOTE: the answer below depends on provider configuration, not on whether the address exists (no enumeration).
    // Per-recipient cap (the IP limiter alone lets anyone flood a stranger's inbox and burn the provider quota):
    // a throttled request issues nothing and gets the same answer; the mail already sent stays valid.
    if (user && !(await mailThrottled(env, 'password_reset_tokens', user.id))) {
      // P2-SEC-09: at most 3 live reset tokens per account — prune older unused ones
      // (used tokens stay for the audit trail). rowid breaks created_at ties.
      await env.DB.prepare(`DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL AND id NOT IN (
          SELECT id FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 2
        )`).bind(user.id, user.id).run();
      const token = randomToken(32);
      await env.DB.prepare('INSERT INTO password_reset_tokens (id, user_id, token, expires_at) VALUES (?, ?, ?, ?)')
        .bind(newId('prt'), user.id, await sha256Hex(token), new Date(Date.now() + 30 * 60 * 1000).toISOString()).run();
      // The raw token is only exposed in local development; production buyers get it by mail.
      if (env.ENVIRONMENT === 'development') devToken = token;
      if (emailConfigured(env)) {
        const mail = resetPasswordMail(env, `${storefrontBaseUrl(env)}/forgot-password?token=${token}`);
        try {
          await sendEmail(env, { to: email, ...mail });
        } catch {
          throw unavailable('EMAIL_SEND_FAILED', '재설정 메일 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
        }
        // sent; unknown addresses get the identical answer below
      }
    }
    // No mail provider is integrated, so nothing is sent: say so instead of "안내가 발송됩니다" (a buyer would
    // wait for a mail that never comes). Same answer for registered and unknown addresses (no enumeration).
    return json(corsHeaders, {
      success: true,
      message: emailConfigured(env) ? '재설정 안내 메일을 발송했습니다. 메일함에서 30분 안에 링크를 열어 주세요.' : '현재 이메일 발송 기능이 연동되어 있지 않아 재설정 안내 메일을 보내지 못합니다. 고객센터로 문의해 주세요.',
      email_delivery: emailConfigured(env) ? 'SENT' : 'NOT_INTEGRATED',
      ...(devToken ? { dev_reset_token: devToken } : {})
    });
  }

  if (p === '/api/v1/auth/reset-password' && request.method === 'POST') {
    const body = await readJson(request);
    const token = str(body.token, { field: '토큰', max: 200, required: true });
    validatePassword(body.new_password);
    const row = await env.DB.prepare('SELECT * FROM password_reset_tokens WHERE token = ? AND used_at IS NULL').bind(await sha256Hex(token)).first();
    if (!row || new Date(row.expires_at).getTime() < Date.now()) throw bad('INVALID_TOKEN', '유효하지 않거나 만료된 토큰입니다.');
    const hash = await hashPassword(body.new_password);
    const res = await env.DB.batch([
      env.DB.prepare('UPDATE password_reset_tokens SET used_at = CURRENT_TIMESTAMP WHERE id = ? AND used_at IS NULL').bind(row.id),
      env.DB.prepare('UPDATE users SET password_hash = ?, password_changed_at = CURRENT_TIMESTAMP, token_version = token_version + 1, failed_login_count = 0, locked_until = NULL WHERE id = ?').bind(hash, row.user_id)
    ]);
    if (!res[0].meta || res[0].meta.changes !== 1) throw bad('INVALID_TOKEN', '이미 사용된 토큰입니다.');
    return json(corsHeaders, { success: true, message: '비밀번호가 재설정되었습니다.' });
  }

  if (p === '/api/v1/auth/send-verification' && request.method === 'POST') {
    const me = await requireAuth(request, env);
    const acct = await env.DB.prepare('SELECT email_verified FROM users WHERE id = ?').bind(me.userId).first();
    if (acct && Number(acct.email_verified) === 1) return json(corsHeaders, { success: true, already_verified: true, message: '이미 인증된 이메일입니다.' });
    if (await mailThrottled(env, 'email_verification_tokens', me.userId)) {
      throw new HttpError(429, 'EMAIL_THROTTLED', '인증 메일을 방금 보냈습니다. 메일함(스팸함 포함)을 확인하시고, 1분 뒤에 다시 요청해 주세요.');
    }
    const token = randomToken(24);
    await env.DB.prepare('INSERT INTO email_verification_tokens (id, user_id, token, expires_at) VALUES (?, ?, ?, ?)')
      .bind(newId('evt'), me.userId, await sha256Hex(token), new Date(Date.now() + 24 * 3600 * 1000).toISOString()).run();
    if (emailConfigured(env)) {
      const account = await env.DB.prepare('SELECT email FROM users WHERE id = ?').bind(me.userId).first();
      const mail = verifyEmailMail(env, `${storefrontBaseUrl(env)}/verify-email?token=${token}`);
      try {
        await sendEmail(env, { to: account.email, ...mail });
      } catch {
        throw unavailable('EMAIL_SEND_FAILED', '인증 메일 발송에 실패했습니다. 잠시 후 다시 시도해 주세요.');
      }
      return json(corsHeaders, { success: true, message: '인증 메일을 발송했습니다. 메일함에서 24시간 안에 링크를 열어 주세요.', email_delivery: 'SENT' });
    }
    return json(corsHeaders, { success: true, message: '현재 이메일 발송 기능이 연동되어 있지 않아 인증 메일을 보내지 못합니다. 고객센터로 문의해 주세요.', email_delivery: 'NOT_INTEGRATED', ...(env.ENVIRONMENT === 'development' ? { dev_verification_token: token } : {}) });
  }

  if (p === '/api/v1/auth/verify-email' && request.method === 'POST') {
    const body = await readJson(request);
    const token = str(body.token, { field: '토큰', max: 200, required: true });
    const row = await env.DB.prepare('SELECT * FROM email_verification_tokens WHERE token = ? AND verified_at IS NULL').bind(await sha256Hex(token)).first();
    if (!row || new Date(row.expires_at).getTime() < Date.now()) throw bad('INVALID_TOKEN', '유효하지 않거나 만료된 토큰입니다.');
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET email_verified = 1 WHERE id = ?').bind(row.user_id),
      env.DB.prepare('UPDATE email_verification_tokens SET verified_at = CURRENT_TIMESTAMP WHERE id = ?').bind(row.id)
    ]);
    // NEW-P0-02: the welcome grant lands here — once per user, after verification.
    // The SELECT-then-INSERT races under concurrency; ux_user_credits_user_reference
    // collapses the loser into UNIQUE, which is success-with-zero (already granted).
    let welcomeGranted = 0;
    const operator = await getActiveOperator(env);
    if (operator) {
      const dup = await env.DB.prepare('SELECT id FROM user_credits WHERE user_id = ? AND reference_id = ?')
        .bind(row.user_id, `welcome:${row.user_id}`).first();
      if (!dup) {
        try {
          await env.DB.batch(grantCreditStatements(env, { userId: row.user_id, amount: WELCOME_CREDIT, reason: '신규 가입 웰컴 적립금(이메일 인증)', referenceId: `welcome:${row.user_id}`, entityId: operator.id, txnType: 'WELCOME_CREDIT' }));
          welcomeGranted = WELCOME_CREDIT;
        } catch (e) {
          if (!String(e && e.message || '').includes('UNIQUE')) throw e;
        }
      }
    }
    return json(corsHeaders, { success: true, message: '이메일이 인증되었습니다.', welcome_credit_granted: welcomeGranted });
  }

  if (p === '/api/v1/auth/social-login' && request.method === 'POST') {
    // Previously trusted a client-supplied e-mail (account takeover, audit E08). Disabled until the
    // provider's OAuth code exchange + ID-token verification is implemented with real client credentials.
    return json(corsHeaders, { success: false, code: 'SOCIAL_LOGIN_NOT_INTEGRATED', error: '소셜 로그인은 아직 제공되지 않습니다.' }, 501);
  }

  return null;
}

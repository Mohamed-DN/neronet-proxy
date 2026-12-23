/**
 * Cookie handling utilities for Console Session Hardening (ADR 0018 / WP-105)
 */

function isCookieSecure(req) {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  if (process.env.NODE_ENV === 'production') return true;
  return Boolean(req && (req.secure || req.headers['x-forwarded-proto'] === 'https'));
}

function parseCookies(req) {
  const cookies = {};
  const cookieHeader = req.headers.cookie;
  if (cookieHeader) {
    cookieHeader.split(';').forEach((part) => {
      const [name, ...rest] = part.trim().split('=');
      if (name) {
        const value = rest.join('=');
        try {
          cookies[name] = decodeURIComponent(value);
        } catch {
          cookies[name] = value; // not one of ours, which are always encoded
        }
      }
    });
  }
  return cookies;
}

function cookieParser(req, res, next) {
  req.cookies = parseCookies(req);
  next();
}

function setAuthCookies(req, res, { token, refreshToken }) {
  const secure = isCookieSecure(req);

  if (token) {
    res.cookie('token', token, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/api',
      secure,
      maxAge: 15 * 60 * 1000 // 15 minutes
    });
  }

  if (refreshToken) {
    res.cookie('refreshToken', refreshToken, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/api/auth/refresh',
      secure,
      maxAge: 7 * 24 * 60 * 60 * 1000 // 7 days
    });
  }
}

function clearAuthCookies(res) {
  res.clearCookie('token', {
    path: '/api',
    httpOnly: true,
    sameSite: 'Strict'
  });
  res.clearCookie('refreshToken', {
    path: '/api/auth/refresh',
    httpOnly: true,
    sameSite: 'Strict'
  });
}

const OIDC_COOKIE = 'neronet_oidc';

function oidcCookieOptions(req) {
  return { httpOnly: true, sameSite: 'Strict', path: '/api/auth/oidc', secure: isCookieSecure(req) };
}

/** Ties a sign-in at an identity provider to the browser that started it. */
function setOidcCookie(req, res, pending, maxAge) {
  res.cookie(OIDC_COOKIE, pending, { ...oidcCookieOptions(req), maxAge });
}

function takeOidcCookie(req, res) {
  res.clearCookie(OIDC_COOKIE, oidcCookieOptions(req));
  return parseCookies(req)[OIDC_COOKIE] || null;
}

module.exports = {
  setOidcCookie,
  takeOidcCookie,
  isCookieSecure,
  parseCookies,
  cookieParser,
  setAuthCookies,
  clearAuthCookies
};

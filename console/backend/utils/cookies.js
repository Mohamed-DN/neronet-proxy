/**
 * Cookie handling utilities for Console Session Hardening (ADR 0018 / WP-105)
 */

function isCookieSecure(req) {
  if (process.env.COOKIE_SECURE === 'true') return true;
  if (process.env.COOKIE_SECURE === 'false') return false;
  if (process.env.NODE_ENV === 'production') return true;
  return Boolean(req && (req.secure || req.headers['x-forwarded-proto'] === 'https'));
}

const OIDC_COOKIE = 'neronet_oidc';

/**
 * The cookies that have the same name for everybody. A page at a neighbouring name of the domain could set one of them for
 * us with `Domain=`, and sign somebody in as another person. With this prefix a browser takes a cookie only from the host
 * itself. The credentials of the console carry their own unguessable names (utils/browserCredentials.js).
 */
const FIXED = ['token', 'refreshToken', OIDC_COOKIE];
const nameOf = (req, name) => (isCookieSecure(req) ? `__Host-${name}` : name);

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
  if (isCookieSecure(req)) {
    for (const name of FIXED) {
      const own = cookies[nameOf(req, name)];
      if (own === undefined) delete cookies[name];
      else cookies[name] = own;
    }
  }
  return cookies;
}

function cookieParser(req, res, next) {
  req.cookies = parseCookies(req);
  next();
}

// The prefix asks for the whole host as the path.
const optionsOf = (req) => ({ httpOnly: true, sameSite: 'Strict', path: '/', secure: isCookieSecure(req) });

function setAuthCookies(req, res, { token, refreshToken }) {
  if (token) {
    res.cookie(nameOf(req, 'token'), token, { ...optionsOf(req), maxAge: 15 * 60 * 1000 }); // 15 minutes
  }
  if (refreshToken) {
    res.cookie(nameOf(req, 'refreshToken'), refreshToken, { ...optionsOf(req), maxAge: 7 * 24 * 60 * 60 * 1000 }); // 7 days
  }
}

function clearAuthCookies(req, res) {
  for (const name of ['token', 'refreshToken']) res.clearCookie(nameOf(req, name), optionsOf(req));
}

/** Ties a sign-in at an identity provider to the browser that started it. */
function setOidcCookie(req, res, pending, maxAge) {
  res.cookie(nameOf(req, OIDC_COOKIE), pending, { ...optionsOf(req), maxAge });
}

function takeOidcCookie(req, res) {
  res.clearCookie(nameOf(req, OIDC_COOKIE), optionsOf(req));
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

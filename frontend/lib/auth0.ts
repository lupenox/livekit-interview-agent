import 'server-only';
import { Auth0Client } from '@auth0/nextjs-auth0/server';

let client: Auth0Client | undefined;

// One trusted issuer and one explicit origin. Do not infer either from the request.
export function config() {
  const domain = process.env.AUTH0_DOMAIN?.trim().toLowerCase();
  const base = process.env.APP_BASE_URL?.trim();
  const secret = process.env.AUTH0_SECRET;
  if (!domain || !/^[a-z0-9.-]+$/.test(domain) || !base ||
      !secret || !/^[0-9a-f]{64}$/i.test(secret) ||
      !process.env.AUTH0_CLIENT_ID?.trim() || !process.env.AUTH0_CLIENT_SECRET?.trim()) {
    return null;
  }
  try {
    const url = new URL(base);
    const local = ['localhost', '127.0.0.1'].includes(url.hostname) && url.protocol === 'http:';
    if ((!local && url.protocol !== 'https:') || url.origin !== base) return null;
    return { domain, origin: url.origin, issuer: 'https://' + domain + '/', secure: !local };
  } catch {
    return null;
  }
}

export function auth0() {
  const settings = config();
  if (!settings) throw new Error('Missing private beta configuration.');
  return client ??= new Auth0Client({
    domain: settings.domain,
    appBaseUrl: settings.origin,
    enableAccessTokenEndpoint: false,
    enableConnectAccountEndpoint: false,
    enableTelemetry: false,
    authorizationParameters: { scope: 'openid profile email' },
    session: {
      absoluteDuration: 8 * 3600,
      inactivityDuration: 3600,
      cookie: {
        name: settings.secure ? '__Host-mockmate' : 'mockmateLocal',
        sameSite: 'lax', secure: settings.secure, path: '/',
      },
    },
  });
}

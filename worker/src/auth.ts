export interface AuthEnv {
  AUTH_MODE?: string; // "discord" | "password" | "none"
  SESSION_SECRET?: string;
  SESSION_TTL_SECONDS?: string;
  // Discord OAuth2 mode
  DISCORD_CLIENT_ID?: string;
  DISCORD_CLIENT_SECRET?: string;
  DISCORD_GUILD_ID?: string;
  DISCORD_ROLE_ID?: string;
  ALLOW_ANY_DISCORD_USER?: string; // Set "true" only if intentionally allowing any Discord user without DISCORD_GUILD_ID
  // Password mode
  MAP_PASSWORD?: string;
}

const PW_FAIL_WINDOW_MS = 10 * 60 * 1000;
const PW_MAX_FAILS = 10;
const pwFailMap = new Map<string, { count: number; resetAt: number }>();

function checkPasswordRateLimit(ip: string): boolean {
  const now = Date.now();
  const rec = pwFailMap.get(ip);
  if (!rec) return true;
  if (now > rec.resetAt) {
    pwFailMap.delete(ip);
    return true;
  }
  return rec.count < PW_MAX_FAILS;
}

function recordPasswordFailure(ip: string): void {
  const now = Date.now();
  const rec = pwFailMap.get(ip);
  if (!rec || now > rec.resetAt) {
    if (pwFailMap.size > 1000) pwFailMap.clear();
    pwFailMap.set(ip, { count: 1, resetAt: now + PW_FAIL_WINDOW_MS });
  } else {
    rec.count += 1;
  }
}

export interface SessionPayload {
  sub: string;
  name: string;
  exp: number;
}

const COOKIE_NAME = 'rail_map_session';
const STATE_COOKIE = 'rail_map_oauth_state';

function toBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(str: string): Uint8Array<ArrayBuffer> {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign', 'verify']
  );
}

export async function signSession(payload: SessionPayload, secret: string): Promise<string> {
  const body = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await hmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return `${body}.${toBase64Url(new Uint8Array(sig))}`;
}

export async function verifySession(token: string, secret: string): Promise<SessionPayload | null> {
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sigStr = token.slice(dot + 1);
  try {
    const key = await hmacKey(secret);
    const ok = await crypto.subtle.verify(
      'HMAC',
      key,
      fromBase64Url(sigStr),
      new TextEncoder().encode(body)
    );
    if (!ok) return null;
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(body))) as SessionPayload;
    if (!parsed || typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function parseCookies(header: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

async function timingSafeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const ha = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(a)));
  const hb = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(b)));
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha[i] ^ hb[i];
  return diff === 0;
}

function cookieFlags(url: URL, maxAge: number): string {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

function htmlPage(title: string, body: string): Response {
  return new Response(
    `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="icon" type="image/x-icon" href="/favicon.ico" sizes="any">
<link rel="apple-touch-icon" href="/apple-touch-icon.png" sizes="180x180">
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0d1117;color:#e6edf3;font-family:system-ui,-apple-system,sans-serif}
.card{width:min(380px,92vw);background:#161b22;border:1px solid #30363d;border-radius:12px;padding:24px;box-shadow:0 12px 32px rgba(0,0,0,.4)}
h1{margin:0 0 8px;font-size:18px}p{margin:0 0 18px;font-size:13px;color:#8b949e;line-height:1.5}
.btn{display:block;width:100%;padding:10px 14px;border:none;border-radius:8px;background:#5865f2;color:#fff;font-size:14px;font-weight:600;text-align:center;text-decoration:none;cursor:pointer;box-sizing:border-box}
.btn:hover{filter:brightness(1.08)}
input{width:100%;padding:10px 12px;margin-bottom:12px;border-radius:8px;border:1px solid #30363d;background:#0d1117;color:#e6edf3;font-size:14px;box-sizing:border-box}
.err{background:rgba(248,81,73,.15);border:1px solid #f85149;color:#ffa198;border-radius:8px;padding:8px 10px;font-size:12.5px;margin-bottom:12px}
</style></head><body><div class="card">${body}</div></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  );
}

export async function requireAuth(request: Request, env: AuthEnv): Promise<Response | null> {
  const mode = (env.AUTH_MODE || 'discord').toLowerCase();
  if (mode === 'none') return null;

  const secret = env.SESSION_SECRET || '';
  if (!secret) {
    return new Response('Server misconfigured: SESSION_SECRET is not set', { status: 500 });
  }

  const cookies = parseCookies(request.headers.get('Cookie'));
  const token = cookies[COOKIE_NAME];
  if (token) {
    const session = await verifySession(token, secret);
    if (session) return null;
  }

  const url = new URL(request.url);
  // Return 401 for API/tile fetches so the viewer can show a clean prompt instead of HTML
  if (
    url.pathname.startsWith('/tiles/') ||
    url.pathname.startsWith('/hm/') ||
    url.pathname.startsWith('/bldg/') ||
    url.pathname.startsWith('/ground/') ||
    url.pathname.startsWith('/data/') ||
    url.pathname.startsWith('/v/') ||
    url.pathname === '/api/live' ||
    url.pathname === '/api/vehicles' ||
    url.pathname === '/api/stream' ||
    url.pathname === '/manifest.json'
  ) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: {
        'Content-Type': 'application/json',
        'Cache-Control': 'no-store',
        // Long-lived private map data must not remain usable on a shared browser
        // profile after the session becomes invalid.
        'Clear-Site-Data': '"cache"',
      },
    });
  }

  const redirectRes = Response.redirect(`${url.origin}/auth/login`, 302);
  const headers = new Headers(redirectRes.headers);
  headers.set('Clear-Site-Data', '"cache"');
  return new Response(redirectRes.body, { status: redirectRes.status, headers });
}

export async function handleAuthRoute(request: Request, env: AuthEnv): Promise<Response> {
  const url = new URL(request.url);
  const mode = (env.AUTH_MODE || 'discord').toLowerCase();
  const ttl = Number(env.SESSION_TTL_SECONDS || 86400);
  const secret = env.SESSION_SECRET || '';

  if (url.pathname === '/auth/logout') {
    return new Response(null, {
      status: 302,
      headers: {
        Location: '/auth/login',
        'Set-Cookie': `${COOKIE_NAME}=; ${cookieFlags(url, 0)}`,
        // Purge cached private map data on explicit logout (shared-device safety).
        'Clear-Site-Data': '"cache"',
      },
    });
  }

  if (mode === 'none') {
    return Response.redirect(`${url.origin}/`, 302);
  }

  if (mode === 'password') {
    if (request.method === 'POST' && url.pathname === '/auth/login') {
      const clientIp = request.headers.get('CF-Connecting-IP') || request.headers.get('X-Forwarded-For') || 'unknown';
      if (!checkPasswordRateLimit(clientIp)) {
        return new Response(
          '試行回数が上限に達しました。しばらく待ってから再試行してください。',
          { status: 429, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '600', 'Cache-Control': 'no-store' } }
        );
      }
      const form = await request.formData();
      const pw = String(form.get('password') || '');
      if (env.MAP_PASSWORD && (await timingSafeEqual(pw, env.MAP_PASSWORD))) {
        pwFailMap.delete(clientIp);
        const token = await signSession(
          { sub: 'password', name: 'Member', exp: Math.floor(Date.now() / 1000) + ttl },
          secret
        );
        return new Response(null, {
          status: 302,
          headers: {
            Location: '/',
            'Set-Cookie': `${COOKIE_NAME}=${encodeURIComponent(token)}; ${cookieFlags(url, ttl)}`,
          },
        });
      }
      recordPasswordFailure(clientIp);
      await new Promise((r) => setTimeout(r, 400));
      return htmlPage(
        'ログイン - Rail Map',
        `<h1>Rail Map ログイン</h1><div class="err">パスワードが違います</div>
        <form method="POST" action="/auth/login"><input type="password" name="password" placeholder="パスワード" autofocus required><button class="btn" type="submit">ログイン</button></form>`
      );
    }
    return htmlPage(
      'ログイン - Rail Map',
      `<h1>Rail Map ログイン</h1><p>鯖民向けパスワードを入力してください。</p>
      <form method="POST" action="/auth/login"><input type="password" name="password" placeholder="パスワード" autofocus required><button class="btn" type="submit">ログイン</button></form>`
    );
  }

  // Discord OAuth2 mode
  const allowAnyDiscord = (env.ALLOW_ANY_DISCORD_USER || '').toLowerCase() === 'true';
  if (url.pathname === '/auth/login') {
    if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) {
      return htmlPage('設定未完了', '<h1>Discord OAuth 設定未完了</h1><p>DISCORD_CLIENT_ID / DISCORD_CLIENT_SECRET を Wrangler secret に設定してください。</p>');
    }
    if (!env.DISCORD_GUILD_ID && !allowAnyDiscord) {
      return htmlPage('設定未完了', '<h1>Discord サーバー制限が未設定です</h1><p>安全のため DISCORD_GUILD_ID を設定してください（全 Discord ユーザーに許可する場合のみ ALLOW_ANY_DISCORD_USER="true" を明示設定）。</p>');
    }
    if (url.searchParams.get('go') === '1') {
      const state = toBase64Url(crypto.getRandomValues(new Uint8Array(24)));
      const scopes = ['identify'];
      if (!env.DISCORD_GUILD_ID && !allowAnyDiscord) {
      return Response.redirect(`${url.origin}/auth/login?err=guild`, 302);
    }
    if (env.DISCORD_GUILD_ID) {
        scopes.push(env.DISCORD_ROLE_ID ? 'guilds.members.read' : 'guilds');
      }
      const params = new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID,
        redirect_uri: `${url.origin}/auth/callback`,
        response_type: 'code',
        scope: scopes.join(' '),
        state,
      });
      return new Response(null, {
        status: 302,
        headers: {
          Location: `https://discord.com/api/oauth2/authorize?${params.toString()}`,
          'Set-Cookie': `${STATE_COOKIE}=${encodeURIComponent(state)}; ${cookieFlags(url, 600)}`,
        },
      });
    }
    const err = url.searchParams.get('err');
    const errHtml = err ? `<div class="err">${err === 'guild' ? '対象 Discord サーバーのメンバー権限を確認できませんでした。' : 'ログインに失敗しました。もう一度お試しください。'}</div>` : '';
    return htmlPage(
      'Discord ログイン - Rail Map',
      `<h1>Rail Map</h1><p>サーバーメンバー限定の路線・地形マップです。Discord アカウントでログインしてください。</p>${errHtml}<a class="btn" href="/auth/login?go=1">Discord でログイン</a>`
    );
  }

  if (url.pathname === '/auth/callback') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookies = parseCookies(request.headers.get('Cookie'));
    if (!code || !state || cookies[STATE_COOKIE] !== state) {
      return Response.redirect(`${url.origin}/auth/login?err=state`, 302);
    }

    const tokenRes = await fetch('https://discord.com/api/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: env.DISCORD_CLIENT_ID || '',
        client_secret: env.DISCORD_CLIENT_SECRET || '',
        grant_type: 'authorization_code',
        code,
        redirect_uri: `${url.origin}/auth/callback`,
      }),
    });
    if (!tokenRes.ok) {
      return Response.redirect(`${url.origin}/auth/login?err=token`, 302);
    }
    const tok = (await tokenRes.json()) as { access_token?: string };
    if (!tok.access_token) {
      return Response.redirect(`${url.origin}/auth/login?err=token`, 302);
    }

    const userRes = await fetch('https://discord.com/api/users/@me', {
      headers: { Authorization: `Bearer ${tok.access_token}` },
    });
    if (!userRes.ok) {
      return Response.redirect(`${url.origin}/auth/login?err=user`, 302);
    }
    const user = (await userRes.json()) as { id: string; username: string; global_name?: string };

    if (!env.DISCORD_GUILD_ID && !allowAnyDiscord) {
      return Response.redirect(`${url.origin}/auth/login?err=guild`, 302);
    }
    if (env.DISCORD_GUILD_ID) {
      if (env.DISCORD_ROLE_ID) {
        const memRes = await fetch(
          `https://discord.com/api/users/@me/guilds/${encodeURIComponent(env.DISCORD_GUILD_ID)}/member`,
          { headers: { Authorization: `Bearer ${tok.access_token}` } }
        );
        if (!memRes.ok) {
          return Response.redirect(`${url.origin}/auth/login?err=guild`, 302);
        }
        const mem = (await memRes.json()) as { roles?: string[] };
        if (!mem.roles || !mem.roles.includes(env.DISCORD_ROLE_ID)) {
          return Response.redirect(`${url.origin}/auth/login?err=guild`, 302);
        }
      } else {
        const gRes = await fetch('https://discord.com/api/users/@me/guilds', {
          headers: { Authorization: `Bearer ${tok.access_token}` },
        });
        if (!gRes.ok) {
          return Response.redirect(`${url.origin}/auth/login?err=guild`, 302);
        }
        const guilds = (await gRes.json()) as Array<{ id: string }>;
        if (!guilds.some((g) => g.id === env.DISCORD_GUILD_ID)) {
          return Response.redirect(`${url.origin}/auth/login?err=guild`, 302);
        }
      }
    }

    const sessionToken = await signSession(
      {
        sub: user.id,
        name: user.global_name || user.username,
        exp: Math.floor(Date.now() / 1000) + ttl,
      },
      secret
    );

    const headers = new Headers({ Location: '/' });
    headers.append('Set-Cookie', `${COOKIE_NAME}=${encodeURIComponent(sessionToken)}; ${cookieFlags(url, ttl)}`);
    headers.append('Set-Cookie', `${STATE_COOKIE}=; ${cookieFlags(url, 0)}`);
    return new Response(null, { status: 302, headers });
  }

  return new Response('Not Found', { status: 404 });
}

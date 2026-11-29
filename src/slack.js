// Slack adapter: uses the browser `d` cookie to get a session token (xoxc),
// then calls the Web API directly. No headless browser.

const tokenCache = new Map(); // workspace -> xoxc token

function cookieFor(workspace) {
  const key = `SLACK_D_COOKIE_${workspace.replace(/[^a-z0-9]/gi, '_').toUpperCase()}`;
  const raw = process.env[key] || process.env.SLACK_D_COOKIE;
  if (!raw) throw new Error(`no d cookie configured (${key} or SLACK_D_COOKIE)`);
  // Slack expects the URL-encoded form; accept either.
  return raw.includes('%') ? raw : encodeURIComponent(raw);
}

async function getToken(workspace) {
  if (tokenCache.has(workspace)) return tokenCache.get(workspace);
  // The workspace page occasionally comes back without the token (seen once on
  // a cold first request), so retry a couple of times before declaring the cookie dead.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const res = await fetch(`https://${workspace}.slack.com/`, {
      headers: { Cookie: `d=${cookieFor(workspace)}`, 'User-Agent': 'Mozilla/5.0 (Macintosh)' },
      redirect: 'follow',
    });
    const html = await res.text();
    const m = html.match(/"api_token":"(xoxc-[^"]+)"/);
    if (m) {
      tokenCache.set(workspace, m[1]);
      return m[1];
    }
    if (/\/signin|sign_in/.test(res.url)) break; // genuinely logged out, no point retrying
    await new Promise((r) => setTimeout(r, 500 * attempt));
  }
  throw new Error('cookie expired or invalid (no session token on workspace page)');
}

export async function call(workspace, method, params = {}) {
  const token = await getToken(workspace);
  const body = new URLSearchParams({ token });
  for (const [k, v] of Object.entries(params)) {
    body.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  let res, json;
  // Slack rate-limits rapid profile changes; honour Retry-After rather than failing the press.
  for (let attempt = 1; attempt <= 4; attempt++) {
    res = await fetch(`https://${workspace}.slack.com/api/${method}`, {
      method: 'POST',
      headers: { Cookie: `d=${cookieFor(workspace)}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    json = await res.json();
    if (json.error !== 'ratelimited' || attempt === 4) break;
    const waitS = Number(res.headers.get('retry-after')) || 2 * attempt;
    console.log(`  ${workspace} ${method} rate-limited, retrying in ${waitS}s`);
    await new Promise((r) => setTimeout(r, waitS * 1000));
  }
  if (!json.ok) {
    if (['invalid_auth', 'not_authed', 'token_revoked'].includes(json.error)) tokenCache.delete(workspace);
    throw new Error(`${method}: ${json.error}`);
  }
  return json;
}

export async function applyPreset(workspace, p) {
  const expiration = p.expireMinutes ? Math.floor(Date.now() / 1000) + p.expireMinutes * 60 : 0;
  // Run the three independent calls in parallel.
  await Promise.all([
    call(workspace, 'users.profile.set', {
      profile: { status_text: p.text, status_emoji: p.emoji, status_expiration: expiration },
    }),
    call(workspace, 'users.setPresence', { presence: p.presence }),
    p.dndMinutes > 0
      ? call(workspace, 'dnd.setSnooze', { num_minutes: p.dndMinutes })
      : call(workspace, 'dnd.endSnooze').catch((e) => {
          if (!/snooze_not_active/.test(e.message)) throw e; // nothing to end is fine
        }),
  ]);
}

export async function readBack(workspace) {
  const [{ profile }, presence, dnd] = await Promise.all([
    call(workspace, 'users.profile.get'),
    call(workspace, 'users.getPresence'),
    call(workspace, 'dnd.info'),
  ]);
  return {
    text: profile.status_text,
    emoji: profile.status_emoji,
    expires: profile.status_expiration,
    presence: presence.presence,
    manualAway: presence.manual_away,
    snoozeEnabled: dnd.snooze_enabled,
    snoozeEndsAt: dnd.snooze_endtime,
  };
}

export function workspaces() {
  return (process.env.SLACK_WORKSPACES || '').split(',').map((s) => s.trim()).filter(Boolean);
}

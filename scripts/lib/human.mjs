// The Rollcall turnstile: the box beside a form that says "I am a person", and the question to Rollcall whether its
// token is good. Off until this site has its own: ROLLCALL_TURNSTILE_KEY (public) and ROLLCALL_TURNSTILE_SECRET.
const URL_ = (process.env.ROLLCALL_URL || 'https://rollcall.cleartrust.cc').replace(/\/+$/, ''), KEY = process.env.ROLLCALL_TURNSTILE_KEY || '', SECRET = process.env.ROLLCALL_TURNSTILE_SECRET || '';
const ON = /^rt[a-z0-9]{10,40}$/.test(KEY) && !!SECRET;
export const ORIGIN = ON ? new URL(URL_).origin : '';
export const REFUSED = 'We could not confirm that you are a person. Wait for the green tick beside the form, then send it again.';

/** What the welcome needs to show the box; null when there is none. */
export const turnstile = () => (ON ? { key: KEY, script: `${URL_}/t/turnstile.js`, origin: ORIGIN } : null);

/** May this form go through? Yes when Rollcall cannot be asked: a fault of ours must not close the form. */
export async function isHuman(token, ip) {
  if (!ON) return true;
  try {
    const r = await fetch(`${URL_}/api/turnstile/verify`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ secret: SECRET, response: String(token || ''), remoteip: ip || '' }), signal: AbortSignal.timeout(5000) });
    const j = await r.json(), why = j['error-codes'] || [];
    if (j.success) return true;
    if (r.status >= 500 || why.includes('internal-error') || why.includes('invalid-input-secret')) { console.error(`[human] not checked: ${why.join(', ') || r.status}`); return true; }
    return false;
  } catch (e) { console.error(`[human] not checked: ${e.message}`); return true; }
}

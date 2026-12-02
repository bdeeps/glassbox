// Yieldo agent ads, on hub pages only (never in a box). When an AI agent (ChatGPT-User, Claude-User,
// PerplexityBot ...) is the reader, Yieldo may return one short sponsored paragraph for the page.
// People and search engines never trigger a call. Off until YIELDO_AGENT_KEY is set (the key shown
// on Yieldo's Agent ads page for this site) and the Yieldo address and site key are configured.
import { ads } from './analytics.mjs';

const AGENT = /ChatGPT-User|OAI-SearchBot|GPTBot|Claude-User|Claude-SearchBot|ClaudeBot|Perplexity-User|PerplexityBot|Google-Extended|Gemini-Deep-Research|Meta-ExternalAgent|meta-externalfetcher|Applebot-Extended|MistralAI-User|DuckAssistBot|YouBot|Amazonbot|Bytespider|CCBot|cohere-ai|Diffbot/i;

export async function agentAdHtml(req, pathname, title = '') {
  const a = ads(), secret = process.env.YIELDO_AGENT_KEY;
  const ua = String(req.headers['user-agent'] || '');
  if (!a || !secret || !AGENT.test(ua)) return '';
  try {
    const q = new URLSearchParams({ s: a.key, k: secret, p: pathname, t: title, ua });
    const r = await fetch(`${a.url}/ctx?${q}`, { signal: AbortSignal.timeout(800) });
    const j = await r.json();
    return j.serve && typeof j.html === 'string' ? j.html : '';
  } catch { return ''; }
}

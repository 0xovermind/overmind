// Fetches for the content script, all from public Overmind and DexScreener endpoints (see host_permissions).
// Nothing about the user is sent or stored: only token and wallet addresses that are already on the page.
const API = 'https://api.overmind.ink';
const pairCache = new Map();
const cache = new Map(); // url -> { at, value }

async function json(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}
/** A fetch that is reused for `ttl` ms, so scanning a page never floods the API. */
async function cached(url, ttl) {
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  const value = json(url);
  cache.set(url, { at: Date.now(), value });
  try { return await value; } catch (e) { cache.delete(url); throw e; }
}

async function tokenOfPair(pair) {
  if (pairCache.has(pair)) return pairCache.get(pair);
  const b = await json(`https://api.dexscreener.com/latest/dex/pairs/robinhood/${pair}`);
  const p = (b.pairs ?? [b.pair]).find(Boolean);
  const token = p?.baseToken?.address?.toLowerCase() ?? null;
  pairCache.set(pair, token);
  return token;
}

/** The smart set: the ~300 most profitable wallets, wallet -> { rank, realizedUsd }. Refreshed hourly. */
async function smartSet() {
  const b = await cached(`${API}/traders?limit=300`, 60 * 60_000);
  const m = {};
  for (const t of b.traders ?? []) m[t.wallet.toLowerCase()] = { rank: t.rank, realizedUsd: t.realizedUsd };
  return m;
}

const handlers = {
  /** The card: hive reading, safety check and the token's deployer. */
  async hive(msg) {
    let token = msg.token;
    if (!token && msg.pair) token = await tokenOfPair(msg.pair);
    if (!token) return { token: null };
    const [hive, safety, info] = await Promise.all([
      json(`${API}/hive/${token}`),
      json(`${API}/tokens/${token}/signals`).catch(() => null),
      cached(`${API}/tokens/${token}`, 10 * 60_000).catch(() => null),
    ]);
    return {
      token,
      consensus: hive.consensus ?? null,
      safety: safety?.data ? { ...safety.data, risk: safety.risk_level ?? safety.data.risk } : null,
      deployer: info?.deployer?.toLowerCase() ?? null,
    };
  },
  /** Labels for wallets on the page: smart set ranks, the dev, and wallets that sniped this token's launch. */
  async labels(msg) {
    const smart = await smartSet();
    let snipers = [];
    if (msg.token) {
      const r = await cached(`${API}/v1/tokens/${msg.token}/replay`, 10 * 60_000).catch(() => null);
      snipers = [...new Set((r?.events ?? []).filter((e) => e.tags?.includes('sniper')).map((e) => e.trader.toLowerCase()))];
    }
    return { smart, snipers };
  },
  /** Smart wallets among the token's top 100 holders. */
  async wallets(msg) {
    const [smart, h] = await Promise.all([smartSet(), cached(`${API}/tokens/${msg.token}/holders?limit=100`, 2 * 60_000)]);
    const holders = (h.holders ?? []).filter((x) => !x.excluded);
    const inSet = holders.filter((x) => smart[x.wallet.toLowerCase()]).map((x) => ({ wallet: x.wallet, pct: x.pct, ...smart[x.wallet.toLowerCase()] }));
    return { smartHolders: inSet, holders: holders.length };
  },
  /** Overmind AI's plain-English read of the token (cached on the server too). */
  async explain(msg) {
    const b = await cached(`${API}/v1/hive/${msg.token}/explain`, 30 * 60_000);
    return { text: b.text ?? '' };
  },
  /** Wallet DNA: what kind of trader a wallet is. */
  async dna(msg) {
    const b = await cached(`${API}/v1/wallets/${msg.wallet}/dna`, 30 * 60_000);
    return { archetype: b.archetype, traits: b.traits ?? [], stats: b.stats ?? {} };
  },
  /**
   * Badges on X and Telegram: for each contract address seen on the page, is it a Robinhood Chain token Overmind
   * indexes, and what is the hive reading? Unknown addresses (wallets, other chains) come back as null.
   */
  async peek(msg) {
    const out = {};
    for (const a of (msg.addresses ?? []).slice(0, 12)) out[a] = await peekOne(a).catch(() => null);
    return { tokens: out };
  },
  /** The AI Council's five reads and the vote. */
  async council(msg) {
    const b = await cached(`${API}/v1/ai/council/${msg.token}`, 10 * 60_000);
    return { verdict: b.verdict, bullish: b.bullish, bearish: b.bearish, seats: b.seats ?? [], at: b.at };
  },
  /** What smart money is buying now. */
  async trending(msg) {
    const w = ['1h', '6h', '24h'].includes(msg.window) ? msg.window : '6h';
    const b = await cached(`${API}/hive/trending?window=${w}&scope=all&limit=20`, 60_000);
    return { tokens: b.tokens ?? [] };
  },
  /** The Data API key's tier (pro / queen / partner), for holder alerts. The key stays in this browser. */
  async tier(msg) {
    const key = msg.key ?? (await store()).key;
    if (!key) return { tier: null };
    const r = await fetch(`${API}/partner/me`, { headers: { authorization: `Bearer ${key}` } });
    const b = await r.json().catch(() => ({}));
    return r.ok ? { tier: b.tier } : { tier: null, error: b.message ?? `HTTP ${r.status}` };
  },
  async watch(msg) {
    const s = await store();
    const list = new Set(s.watch);
    if (msg.on) list.add(msg.token); else list.delete(msg.token);
    await chrome.storage.local.set({ watch: [...list].slice(0, 30) });
    return { watch: [...list] };
  },
  async settings() { return await store(); },
};

const peekCache = new Map();
async function peekOne(a) {
  const hit = peekCache.get(a);
  if (hit && Date.now() - hit.at < (hit.v ? 3 * 60_000 : 30 * 60_000)) return hit.v;
  const tok = await fetch(`${API}/tokens/${a}`, { headers: { accept: 'application/json' } });
  let v = null;
  const t = tok.ok ? await tok.json().catch(() => null) : null;
  if (t?.symbol && t.address) {
    const h = await json(`${API}/hive/${a}`).catch(() => ({ consensus: null }));
    const c = h.consensus;
    v = { token: a, symbol: t.symbol, name: t.name, mcap: t.market_cap_usd ?? null, risk: t.risk ?? null, verdict: t.verdict ?? null, launchpad: t.launchpad ?? null,
      score: c && c.voters >= 3 ? Math.round(c.score) : null, buyers: c?.smart_buyers ?? 0, sellers: c?.smart_sellers ?? 0, voters: c?.voters ?? 0 };
  } else if (tok.status !== 404) throw new Error(`HTTP ${tok.status}`);
  peekCache.set(a, { at: Date.now(), v });
  if (peekCache.size > 2000) peekCache.clear();
  return v;
}

// ---------- settings, watchlist and alerts ----------
// chrome.storage.local: { watch: [token], key: 'om_…' (the holder's Data API key, optional), alerts: true,
//   last: { [token]: { side, verdict } }, seenEarly: { [token]: ts } }. Nothing leaves the browser except API calls.
async function store() {
  const s = await chrome.storage.local.get(['watch', 'key', 'alerts', 'last', 'seenEarly']);
  return { watch: s.watch ?? [], key: s.key ?? '', alerts: s.alerts !== false, last: s.last ?? {}, seenEarly: s.seenEarly ?? {} };
}
const sideOf = (c) => (!c || c.voters < 3 ? 'none' : c.score >= 20 ? 'buying' : c.score <= -20 ? 'selling' : 'split');
function notify(id, title, message) {
  chrome.notifications?.create(id, { type: 'basic', iconUrl: 'icons/128.png', title, message, priority: 1 });
}
async function checkAlerts() {
  const s = await store();
  if (!s.alerts) return;
  const last = { ...s.last };
  const tier = s.key ? (await handlers.tier({ key: s.key }).catch(() => ({ tier: null }))).tier : null;
  const pro = tier === 'pro' || tier === 'queen' || tier === 'partner';
  const queen = tier === 'queen' || tier === 'partner';
  // Everyone: the hive flips on a watched token (buying <-> selling).
  for (const t of s.watch.slice(0, 20)) {
    const h = await json(`${API}/hive/${t}`).catch(() => null);
    const c = h?.consensus, side = sideOf(c), prev = last[t]?.side;
    if (prev && prev !== side && (side === 'buying' || side === 'selling') && prev !== 'none')
      notify(`om:${t}:${Date.now()}`, `$${c.symbol ?? 'token'}: smart money ${side === 'buying' ? 'is buying' : 'is selling'}`, `Hive score ${c.score > 0 ? '+' : ''}${Math.round(c.score)} · ${c.smart_buyers} in, ${c.smart_sellers} out (24h)`);
    // Hive Pro: the AI Council's vote changes on a watched token.
    let verdict = last[t]?.verdict ?? null;
    if (pro) {
      const k = await json(`${API}/v1/ai/council/${t}`).catch(() => null);
      if (k?.verdict) {
        if (verdict && verdict !== k.verdict) notify(`om:${t}:c${Date.now()}`, `$${k.symbol}: the AI Council turned ${k.verdict}`, `Vote ${k.bullish}–${k.bearish}. ${(k.seats ?? []).find((x) => x.stance !== 'neutral')?.line ?? ''}`.slice(0, 180));
        verdict = k.verdict;
      }
    }
    last[t] = { side, verdict };
  }
  // Queen (10M $OVHIVE): smart money just found a token (first smart buy within the hour, 2+ smart wallets in).
  const seenEarly = { ...s.seenEarly };
  if (queen) {
    const r = await fetch(`${API}/partner/trending?window=1h&scope=all&limit=30`, { headers: { authorization: `Bearer ${s.key}` } }).then((x) => (x.ok ? x.json() : null)).catch(() => null);
    const now = Date.now() / 1000;
    for (const t of r?.tokens ?? []) {
      if (t.buyers >= 2 && t.first_smart_at && now - t.first_smart_at < 3600 && !seenEarly[t.token]) {
        seenEarly[t.token] = Date.now();
        notify(`om:${t.token}:e${Date.now()}`, `Smart money just found $${t.symbol}`, `${t.buyers} smart wallets in, first buy ${Math.round((now - t.first_smart_at) / 60)} min ago · mcap $${Math.round((t.market_cap_usd ?? 0) / 1000)}K`);
      }
    }
    for (const [k, at] of Object.entries(seenEarly)) if (Date.now() - at > 3 * 86400_000) delete seenEarly[k];
  }
  await chrome.storage.local.set({ last, seenEarly });
}
chrome.alarms?.create('om-alerts', { periodInMinutes: 5 });
chrome.alarms?.onAlarm.addListener((a) => { if (a.name === 'om-alerts') checkAlerts().catch(() => {}); });
chrome.notifications?.onClicked.addListener((id) => {
  const t = id.split(':')[1];
  if (/^0x[0-9a-f]{40}$/.test(t ?? '')) chrome.tabs.create({ url: `https://overmind.ink/token/${t}?ref=extension-alert` });
  chrome.notifications.clear(id);
});

// First install: open the welcome page that explains what the extension does and where to look.
chrome.runtime.onInstalled?.addListener((d) => { if (d.reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('welcome.html') }); });

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  const h = handlers[msg?.type];
  if (!h) return false;
  h(msg).then((r) => reply({ ok: true, ...r })).catch((e) => reply({ ok: false, error: String(e?.message ?? e) }));
  return true; // async reply
});

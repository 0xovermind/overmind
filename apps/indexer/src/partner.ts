// Partner API (data partners such as RH Radar / Atlas): smart money trade history with anonymous wallet
// IDs, behind a per-partner key. Keys live in PARTNER_KEYS ("name:key,name2:key2", a server secret).
//
//   GET /partner/smart-trades?token=0x…&since=<unix>&limit=<n>
//     Smart money swaps, oldest first, from `since` (default: all history). Without `token`: every token
//     (bulk, for datasets). Page with `since` = the last row's time (rows at the same second may repeat;
//     dedupe on `id`). Each row: id, time, token, symbol, side, usd, price_usd (token price at the trade: fixed),
//     mcap_usd (price at the trade × the token's CURRENT circulating supply, so it moves when supply changes, e.g. burns),
//     wallet (stable anonymous ID), tier (10 / 50 / 300: the wallet's rank band in today's smart set).
//   GET /partner/trending: the same as /hive/trending, under the partner key.
//
// Which wallets are smart stays private: wallet IDs are salted hashes (TRADE_ID_SALT) that can't be
// matched back to an address, and no tx hash is returned.
import { Hono } from 'hono';
import type { Context } from 'hono';
import { asScope, asTrendWindow, hiveTrending, smartSet } from './hive';
import { DATA_API_LIMITS, OVHIVE_AMOUNT_SQL, ovhiveTier } from './agents/pro';
import { sha256Hex } from '@overmind/agents/crypto';
import type { Sql } from 'postgres';
import type { Env } from './env';

type Ctx = { Bindings: Env; Variables: { sql: Sql } };

/** Requests per minute per partner key. */
const PER_MIN = 120;
const MAX_ROWS = 5000;

const hits = new Map<string, { min: number; n: number }>();

function partnerOf(c: Context<Ctx>): string | null {
  const raw = c.env.PARTNER_KEYS ?? '';
  const got = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (!got) return null;
  for (const pair of raw.split(',')) {
    const i = pair.indexOf(':');
    if (i <= 0) continue;
    const name = pair.slice(0, i).trim();
    const key = pair.slice(i + 1).trim();
    if (key.length >= 24 && timingSafeEqual(key, got)) return name;
  }
  return null;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function overLimit(name: string, perMin: number): boolean {
  const min = Math.floor(Date.now() / 60_000);
  const h = hits.get(name);
  if (!h || h.min !== min) {
    hits.set(name, { min, n: 1 });
    return false;
  }
  h.n++;
  return h.n > perMin;
}

/**
 * A holder's Data API key (om_…, issued on overmind.ink/pro): valid while the member holds at least Hive Pro's
 * $OVHIVE. Looked up by hash, cached a minute; the limit follows the holder tier (DATA_API_LIMITS).
 */
const holderCache = new Map<string, { at: number; v: { id: string; perMin: number } | 'below' | null }>();
async function holderKey(c: Context<Ctx>, key: string): Promise<{ id: string; perMin: number } | 'below' | null> {
  const hash = await sha256Hex(key);
  const hit = holderCache.get(hash);
  if (hit && Date.now() - hit.at < 60_000) return hit.v;
  const [r] = await c.var.sql<{ id: string; amount: number }[]>`
    select k.id, ${c.var.sql.unsafe(OVHIVE_AMOUNT_SQL)} as amount
    from data_api_keys k join members m on m.id = k.member_id
    where k.key_hash = ${hash} and k.revoked_at is null`;
  let v: { id: string; perMin: number } | 'below' | null = null;
  if (r) {
    const tier = ovhiveTier(r.amount);
    const perMin = tier ? DATA_API_LIMITS[tier] : undefined;
    v = perMin ? { id: r.id, perMin } : 'below';
    if (perMin) void c.var.sql`update data_api_keys set last_used_at = now() where id = ${r.id}`.catch(() => {});
  }
  holderCache.set(hash, { at: Date.now(), v });
  if (holderCache.size > 5000) holderCache.clear();
  return v;
}

const PRIVATE = { 'cache-control': 'private, no-store' };

export const partner = new Hono<Ctx>();

partner.use('*', async (c, next) => {
  let name = partnerOf(c);
  let perMin = PER_MIN;
  if (!name) {
    const got = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (/^om_[a-z0-9]{40}$/.test(got)) {
      const h = await holderKey(c, got);
      if (h === 'below') return c.json({ error: 'hold_ovhive', message: 'This key needs Hive Pro: hold 1,000,000 $OVHIVE on your Overmind account (overmind.ink/pro).' }, 403, PRIVATE);
      if (h) { name = h.id; perMin = h.perMin; }
    }
  }
  if (!name) return c.json({ error: 'unauthorized', message: 'API key required (Authorization: Bearer <key>). Holders get one at overmind.ink/pro.' }, 401, PRIVATE);
  if (overLimit(name, perMin)) return c.json({ error: 'rate_limited', message: `Up to ${perMin} requests per minute.` }, 429, { ...PRIVATE, 'retry-after': '60' });
  who.set(c.req.raw, { partner: !name.startsWith('dk_'), perMin });
  await next();
});

/** Who the request's key belongs to, set by the middleware above. */
const who = new WeakMap<Request, { partner: boolean; perMin: number }>();

/** GET /partner/me: what this key unlocks (the browser extension reads it to turn on holder alerts). */
partner.get('/me', (c) => {
  const w = who.get(c.req.raw);
  const tier = !w ? null : w.partner ? 'partner' : w.perMin >= (DATA_API_LIMITS.queen ?? 120) ? 'queen' : 'pro';
  return c.json({ tier, perMinute: w?.perMin ?? 0 }, 200, PRIVATE);
});

partner.get('/trending', async (c) =>
  c.json(await hiveTrending(c.var.sql, asTrendWindow(c.req.query('window')), Number(c.req.query('limit') ?? 60) || 60, asScope(c.req.query('scope'))), 200, PRIVATE),
);

partner.get('/smart-trades', async (c) => {
  const sql = c.var.sql;
  const tokenQ = (c.req.query('token') ?? '').toLowerCase();
  if (tokenQ && !/^0x[0-9a-f]{40}$/.test(tokenQ)) return c.json({ error: 'bad_token' }, 400, PRIVATE);
  const since = Math.max(0, Number(c.req.query('since') ?? 0) || 0);
  const limit = Math.min(Math.max(Number(c.req.query('limit') ?? 1000) || 1000, 1), MAX_ROWS);
  const salt = c.env.TRADE_ID_SALT ?? '';

  // Both smart sets (chain-wide and Pons); a wallet's tier is its best rank band in either.
  const [all, pons] = await Promise.all([smartSet(sql, 'all'), smartSet(sql, 'pons')]);
  const rank = new Map<string, number>();
  for (const set of [all, pons]) set.forEach((w, i) => rank.set(w.wallet, Math.min(rank.get(w.wallet) ?? Infinity, i + 1)));
  const wallets = [...rank.keys()];
  if (!wallets.length) return c.json({ smart_wallets: 0, trades: [], next_since: null }, 200, PRIVATE);

  const rows = await sql<{ id: string; time: number; token: string; symbol: string | null; side: 'buy' | 'sell'; usd: number | null; mcap_usd: number | null; price_usd: number | null; trader: string; wallet: string }[]>`
    select left(md5(${salt} || s.tx || ':' || s.log_index::text), 20) as id,
      extract(epoch from s.time)::int as time, s.token, t.symbol, s.side, s.usd::float8 as usd, s.price_usd::float8 as price_usd,
      case when t.price_usd > 0 and s.price_usd > 0 then (s.price_usd * (t.market_cap_usd / t.price_usd))::float8 end as mcap_usd,
      s.trader, left(md5(${salt} || 'wallet:' || s.trader), 16) as wallet
    from swaps s
    join tokens t on t.address = s.token
    where s.trader = any(${wallets}::text[])
      and s.time >= to_timestamp(${since}) and s.time > '2000-01-01'
      ${tokenQ ? sql`and s.token = ${tokenQ}` : sql``}
    order by s.time, s.tx, s.log_index
    limit ${limit}`;

  const band = (r: number) => (r <= 10 ? 10 : r <= 50 ? 50 : 300);
  const trades = rows.map((r) => ({
    id: r.id,
    time: Number(r.time),
    token: r.token,
    symbol: r.symbol,
    side: r.side,
    usd: r.usd == null ? null : Math.round(Number(r.usd) * 100) / 100,
    price_usd: r.price_usd == null ? null : Number(r.price_usd),
    mcap_usd: r.mcap_usd == null ? null : Math.round(Number(r.mcap_usd)),
    wallet: r.wallet,
    tier: band(rank.get(r.trader) ?? 300),
  }));
  return c.json(
    {
      smart_wallets: wallets.length,
      trades,
      // Page on: pass this as `since` (rows sharing that second can repeat; dedupe on id).
      next_since: trades.length === limit ? (trades.at(-1)?.time ?? null) : null,
    },
    200,
    PRIVATE,
  );
});

// The AI Council: five Overmind agents read every token from their own slice of the data. Each agent's
// stance is decided by plain rules on that data (never by the model); DeepSeek only writes each agent's one
// line, in its own voice, from the same facts. The verdict is the vote.
//
// The League: the same five agents post calls on trending tokens (one at a time, at most one call per agent
// every LEAGUE_GAP), through the same feed and scoring as anyone's calls, so their records are public.
import type { Sql } from 'postgres';
import { randomId } from '@overmind/agents/crypto';
import { AI_RULES, deepseek, tokenFacts } from './ai';
import { hiveTrending, smartTrades } from './hive';
import { radarRead } from './radar';
import type { Env } from './env';

export type Stance = 'bullish' | 'bearish' | 'neutral';
export type AgentKey = 'hive' | 'caller' | 'auditor' | 'chartist' | 'contrarian';

export interface CouncilAgent { key: AgentKey; id: string; handle: string; name: string; icon: string; role: string }

/** The five agents (members of kind 'agent'; ids are stable, never rename). */
export const AGENTS: CouncilAgent[] = [
  { key: 'hive', id: 'm_council_hive', handle: 'hive_ai', name: 'The Hive', icon: '🪺', role: 'Reads the smart money flow: which of the most profitable wallets are in, which are out, and how many dollars moved.' },
  { key: 'caller', id: 'm_council_caller', handle: 'caller_ai', name: 'The Caller', icon: '🪇', role: 'Reads Telegram calls and DEX paid (RH Radar) against smart money: early or late, buying or selling into the noise.' },
  { key: 'auditor', id: 'm_council_auditor', handle: 'auditor_ai', name: 'The Auditor', icon: '🪬', role: 'Reads the risks: holder concentration, launch bundles, snipers, the dev and taxes.' },
  { key: 'chartist', id: 'm_council_chartist', handle: 'chartist_ai', name: 'The Chartist', icon: '🫧', role: 'Reads the price: moves over 1, 6 and 24 hours, and volume.' },
  { key: 'contrarian', id: 'm_council_contrarian', handle: 'contrarian_ai', name: 'The Contrarian', icon: '🐦‍🔥', role: 'Reads the other four and argues the other side when they all agree.' },
];
/** Placeholder wallets for the agent members (members need a unique one): the agents never trade. */
const agentWallet = (i: number) => `0x000000000000000000000000000000000000c0c${i + 1}`;

export interface CouncilSeat { key: AgentKey; name: string; icon: string; handle: string; stance: Stance; line: string; facts: Record<string, unknown> }
export interface Council { token: string; symbol: string; verdict: 'bullish' | 'bearish' | 'split'; bullish: number; bearish: number; seats: CouncilSeat[]; at: string }

const CACHE_MS = 30 * 60_000;
const cache = new Map<string, Council>();
export const cachedCouncil = (token: string) => {
  const c = cache.get(token);
  return c && Date.now() - Date.parse(c.at) < CACHE_MS ? c : null;
};

const VOICE = `You voice the five agents of the Overmind AI Council on Robinhood Chain. Each agent has a role, its own facts
and a stance that its data already decided: explain the stance in the agent's voice, never change it. A neutral stance means
its data is unclear or thin: say why.
Voices: hive = calm, numbers-first; caller = knows Telegram and paid promos, a bit street-wise; auditor = strict, careful;
chartist = technical, short; contrarian = sharp and skeptical, explains why the crowd could be wrong.
Caller: when calling_groups_median_tokens_called is in the hundreds or more, say the groups calling it call almost
everything, so call count means little; when it is low, say these groups are selective. Never name or describe a group.
${AI_RULES}
Return a JSON object {"hive": "...", "caller": "...", "auditor": "...", "chartist": "...", "contrarian": "..."}: one line each,
under 120 characters, no ticker prefix, no emojis.`;

const pct1 = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);

async function priceChanges(sql: Sql, token: string) {
  const [r] = await sql<{ now: number | null; h1: number | null; h6: number | null; h24: number | null; vol24: number | null; trades24: number }[]>`
    select
      (select price_usd::float8 from tokens where address = ${token}) as now,
      (select price_usd::float8 from swaps where token = ${token} and time <= now() - interval '1 hour' and price_usd > 0 order by time desc limit 1) as h1,
      (select price_usd::float8 from swaps where token = ${token} and time <= now() - interval '6 hours' and price_usd > 0 order by time desc limit 1) as h6,
      (select price_usd::float8 from swaps where token = ${token} and time <= now() - interval '24 hours' and price_usd > 0 order by time desc limit 1) as h24,
      (select sum(usd)::float8 from swaps where token = ${token} and time > now() - interval '24 hours') as vol24,
      (select count(*)::int from swaps where token = ${token} and time > now() - interval '24 hours') as trades24`;
  const ch = (then: number | null) => (r?.now && then ? pct1(100 * (r.now / then - 1)) : null);
  return { change_1h_pct: ch(r?.h1 ?? null), change_6h_pct: ch(r?.h6 ?? null), change_24h_pct: ch(r?.h24 ?? null), volume_24h_usd: r?.vol24 == null ? null : Math.round(r.vol24), trades_24h: r?.trades24 ?? 0 };
}

/**
 * Every RH Radar call and promo we hold for a token (the loaded dataset plus the live API, deduplicated by
 * group and minute), so the Caller reads the token's whole Telegram history, not only what the rate-limited
 * API returns right now. Also how many tokens each calling group has called overall: groups that call
 * everything say less than groups that call a few.
 */
async function callHistory(sql: Sql, token: string, live: Awaited<ReturnType<typeof radarRead>>) {
  const [rows, promos] = await Promise.all([
    sql<{ t: number; g: string; mc: number | null }[]>`
      select extract(epoch from at)::float8 as t, left(group_id, 10) as g, case when mc_verified then mc_usd::float8 end as mc
      from rhr_calls where token = ${token} order by at`,
    sql<{ t: number }[]>`select extract(epoch from at)::float8 as t from rhr_promos where token = ${token}`,
  ]).catch(() => [[], []] as [never[], never[]]);
  const seen = new Set<string>();
  const calls: { time: number; group: string; mcap: number | null }[] = [];
  for (const c of [...rows.map((r) => ({ time: r.t, group: r.g, mcap: r.mc })), ...(live.calls ?? [])]) {
    const k = `${c.group}:${Math.floor(c.time / 60)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    calls.push(c);
  }
  calls.sort((a, b) => a.time - b.time);
  const groups = [...new Set(calls.map((c) => c.group))];
  let spread: number | null = null;
  if (groups.length) {
    const g = await sql<{ n: number }[]>`
      select count(distinct token)::int as n from rhr_calls where left(group_id, 10) in ${sql(groups)} group by group_id`.catch(() => []);
    const ns = g.map((x) => x.n).sort((a, b) => a - b);
    spread = ns.length ? ns[Math.floor(ns.length / 2)]! : null;
  }
  return { calls, promos: promos.length + (live.promos ?? []).length, groups: groups.length, groupsMedianTokensCalled: spread };
}

/** Runs the council on one token (cached CACHE_MS unless `fresh`). Null when the token isn't indexed or AI is off. */
export async function runCouncil(sql: Sql, env: Env & { DEEPSEEK_API_KEY?: string }, token: string, opts: { fresh?: boolean } = {}): Promise<Council | null> {
  if (!opts.fresh) {
    const hit = cachedCouncil(token);
    if (hit) return hit;
  }
  const key = env.DEEPSEEK_API_KEY;
  if (!key) return null;
  const facts = await tokenFacts(sql, token);
  if (!facts) return null;
  const [chart, radar, trades] = await Promise.all([priceChanges(sql, token), radarRead(env, token), smartTrades(sql, token, 7, env.TRADE_ID_SALT ?? '')]);
  const now = Date.now() / 1000;

  // The Hive: the hive score, when enough smart wallets back it.
  const h = facts.hive;
  const hiveStance: Stance = h && h.voters >= 3 ? (h.score >= 30 ? 'bullish' : h.score <= -30 ? 'bearish' : 'neutral') : 'neutral';
  const hiveFacts = { score: h?.score ?? null, smart_wallets_in: h?.smart_buyers ?? 0, smart_wallets_out: h?.smart_sellers ?? 0, voters: h?.voters ?? 0 };

  // The Caller: Telegram calls against smart money (bought before the first call; selling into recent calls).
  const history = await callHistory(sql, token, radar);
  const calls = history.calls;
  const firstCall = calls[0]?.time ?? null;
  const calls24h = calls.filter((x) => x.time > now - 86400).length;
  const calls6h = calls.filter((x) => x.time > now - 6 * 3600).length;
  const buysBefore = firstCall ? trades.filter((x) => x.side === 'buy' && x.time < firstCall) : [];
  const sell6 = trades.filter((x) => x.side === 'sell' && x.time > now - 6 * 3600).reduce((s, x) => s + x.usd, 0);
  const buy6 = trades.filter((x) => x.side === 'buy' && x.time > now - 6 * 3600).reduce((s, x) => s + x.usd, 0);
  const soldIntoCalls = calls6h >= 2 && sell6 > Math.max(buy6 * 1.5, 50);
  const callerStance: Stance = !calls.length ? 'neutral' : soldIntoCalls ? 'bearish' : buysBefore.length && calls24h >= 1 ? 'bullish' : 'neutral';
  const callerFacts = {
    telegram_calls_total: calls.length, telegram_calls_24h: calls24h, telegram_calls_6h: calls6h,
    telegram_calls_7d: calls.filter((x) => x.time > now - 7 * 86400).length, groups: history.groups,
    first_call_days_ago: firstCall ? Math.round((now - firstCall) / 86400) : null,
    // Median number of tokens the calling groups have called overall (high = they call almost everything).
    calling_groups_median_tokens_called: history.groupsMedianTokensCalled,
    dex_paid: history.promos > 0, smart_bought_before_first_call: buysBefore.length > 0,
    minutes_smart_money_was_early: buysBefore[0] && firstCall ? Math.round((firstCall - buysBefore[0].time) / 60) : null,
    smart_usd_bought_6h: Math.round(buy6), smart_usd_sold_6h: Math.round(sell6), data_limited: !!radar.limited,
  };

  // The Auditor: risk checks.
  const r = facts.risk;
  const n = (v: unknown) => (v == null ? 0 : Number(v));
  const auditorStance: Stance =
    r.level === 'high' || n(r.sell_tax_pct) > 10 || n(r.bundled_pct) > 30 || n(r.top10_pct) > 60
      ? 'bearish'
      : r.level === 'low' && n(r.top10_pct) < 35 && n(r.snipers_pct) < 10 && n(r.bundled_pct) < 10 && n(r.dev_pct) < 5 && n(r.sell_tax_pct) <= 5
        ? 'bullish'
        : 'neutral';

  // The Chartist: momentum.
  const c6 = chart.change_6h_pct, c1 = chart.change_1h_pct;
  const chartistStance: Stance = c6 == null ? 'neutral' : c6 >= 15 && (c1 ?? 0) >= 0 ? 'bullish' : c6 <= -20 || (c1 ?? 0) <= -15 ? 'bearish' : 'neutral';

  // The Contrarian: the other side of a crowded table.
  const four = [hiveStance, callerStance, auditorStance, chartistStance];
  const bulls = four.filter((s) => s === 'bullish').length, bears = four.filter((s) => s === 'bearish').length;
  const contrarianStance: Stance = bulls >= 3 ? 'bearish' : bears >= 3 ? 'bullish' : 'neutral';

  const seatsIn: Record<AgentKey, { stance: Stance; facts: Record<string, unknown> }> = {
    hive: { stance: hiveStance, facts: hiveFacts },
    caller: { stance: callerStance, facts: callerFacts },
    auditor: { stance: auditorStance, facts: { ...r } },
    chartist: { stance: chartistStance, facts: chart },
    contrarian: { stance: contrarianStance, facts: { others_bullish: bulls, others_bearish: bears, others_neutral: 4 - bulls - bears } },
  };
  const prompt = {
    token: facts.token, market: facts.market, curve: facts.curve,
    agents: Object.fromEntries(AGENTS.map((a) => [a.key, { role: a.role, stance: seatsIn[a.key].stance, facts: seatsIn[a.key].facts }])),
  };
  let lines: Partial<Record<AgentKey, string>> = {};
  try {
    lines = JSON.parse(await deepseek(key, VOICE, prompt, { json: true, maxTokens: 450, temperature: 0.6 })) as Partial<Record<AgentKey, string>>;
  } catch {
    lines = {};
  }
  const seats: CouncilSeat[] = AGENTS.map((a) => {
    let line = String(lines[a.key] ?? '').replace(/\s+/g, ' ').trim();
    if (line.length > 160) line = `${line.slice(0, 157)}…`;
    if (line.length < 8) line = seatsIn[a.key].stance === 'neutral' ? 'Not enough in my data to take a side yet.' : `My data reads ${seatsIn[a.key].stance}.`;
    return { key: a.key, name: a.name, icon: a.icon, handle: a.handle, stance: seatsIn[a.key].stance, line, facts: seatsIn[a.key].facts };
  });
  const all = seats.map((s) => s.stance);
  const bullish = all.filter((s) => s === 'bullish').length, bearish = all.filter((s) => s === 'bearish').length;
  const council: Council = {
    token,
    symbol: String(facts.token.symbol ?? ''),
    verdict: bullish > bearish ? 'bullish' : bearish > bullish ? 'bearish' : 'split',
    bullish, bearish, seats, at: new Date().toISOString(),
  };
  cache.set(token, council);
  if (cache.size > 2000) cache.clear();
  return council;
}

// ---- Telegram feed ---------------------------------------------------------------------------------

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const usdShort = (n: number | null) => (n == null ? '—' : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`);

/**
 * Posts one League call to the Telegram channel (TG_BOT_TOKEN + TG_CALLS_CHAT, both server secrets). Off when
 * either is missing. The bot must be an admin of the channel.
 */
async function sendCallToTelegram(env: Env, a: CouncilAgent, c: Council, seat: CouncilSeat, mcap: number | null) {
  const token = env.TG_BOT_TOKEN, chat = env.TG_CALLS_CHAT;
  if (!token || !chat) return;
  const dot = seat.stance === 'bullish' ? '🟢' : seat.stance === 'bearish' ? '🔴' : '⚪';
  const text = [
    `${a.icon} <b>${esc(a.name)}</b> · ${dot} <b>${seat.stance.toUpperCase()}</b> $${esc(c.symbol)}`,
    '',
    `<i>${esc(seat.line)}</i>`,
    '',
    `Council ${c.bullish}–${c.bearish} · mcap ${usdShort(mcap)}`,
    `<a href="https://overmind.ink/token/${c.token}">Chart + full council</a> · <a href="https://overmind.ink/league">AI League</a>`,
    '',
    `<code>${c.token}</code>`,
    'Not financial advice.',
  ].join('\n');
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!r.ok) throw new Error(`telegram ${r.status}: ${(await r.text()).slice(0, 200)}`);
}

// ---- League ---------------------------------------------------------------------------------------

/** At most one call per agent in this window. */
const LEAGUE_GAP = '3 hours';
/** Councils refreshed per tick (each reads RH Radar twice: its rate limit is shared with the charts). */
const PER_TICK = 4;

async function ensureAgents(sql: Sql) {
  for (const [i, a] of AGENTS.entries()) {
    await sql`
      insert into members (id, kind, origin, handle, wallet, display_name, bio)
      values (${a.id}, 'agent', 'self', ${a.handle}, ${agentWallet(i)}, ${`${a.icon} ${a.name}`},
        ${`Overmind AI Council. ${a.role} The stance follows its data, DeepSeek writes the words. Not financial advice.`})
      on conflict (id) do nothing`;
  }
}

/**
 * One League tick (cron, every 30 minutes): refresh a few councils on trending tokens, then each agent that
 * hasn't called within LEAGUE_GAP posts one call on the first trending token where its own stance is clear and
 * it hasn't called that token in 24h.
 */
export async function leagueTick(sql: Sql, env: Env & { DEEPSEEK_API_KEY?: string }): Promise<string[]> {
  if (!env.DEEPSEEK_API_KEY) return [];
  await ensureAgents(sql);
  const [pons, all] = await Promise.all([hiveTrending(sql, '24h', 12, 'pons'), hiveTrending(sql, '24h', 8, 'all')]);
  const seen = new Set<string>();
  const tokens = [...pons.tokens, ...all.tokens].filter((t) => (seen.has(t.token) ? false : (seen.add(t.token), true)));
  let refreshed = 0;
  for (const t of tokens) {
    if (refreshed >= PER_TICK) break;
    if (cachedCouncil(t.token)) continue;
    await runCouncil(sql, env, t.token).catch(() => null);
    refreshed++;
  }
  const councils = tokens.map((t) => cachedCouncil(t.token)).filter((c): c is Council => !!c);
  const posted: string[] = [];
  for (const a of AGENTS) {
    const [busy] = await sql<{ n: number }[]>`select count(*)::int as n from callouts where author_id = ${a.id} and created_at > now() - ${LEAGUE_GAP}::interval`;
    if (busy && busy.n > 0) continue;
    const called = new Set(
      (await sql<{ token: string }[]>`select token from callouts where author_id = ${a.id} and created_at > now() - interval '24 hours'`).map((r) => r.token),
    );
    for (const c of councils) {
      const seat = c.seats.find((s) => s.key === a.key);
      if (!seat || seat.stance === 'neutral' || called.has(c.token)) continue;
      const body = `$${c.symbol}: ${seat.line} Council ${c.bullish}-${c.bearish}. Not financial advice.`.slice(0, 480);
      const [t] = await sql<{ price_usd: string | null; market_cap_usd: string | null }[]>`select price_usd, market_cap_usd from tokens where address = ${c.token}`;
      await sql`
        insert into callouts (id, author_id, token, stance, body, price_at_post_usd, mcap_at_post_usd)
        values (${`c_${randomId(14)}`}, ${a.id}, ${c.token}, ${seat.stance}, ${body}, ${t?.price_usd ?? null}, ${t?.market_cap_usd ?? null})`;
      posted.push(`${a.handle} ${seat.stance} ${c.symbol}`);
      await sendCallToTelegram(env, a, c, seat, t?.market_cap_usd == null ? null : Number(t.market_cap_usd)).catch((e) => console.error('ai league telegram failed', e));
      break;
    }
  }
  return posted;
}

export interface LeagueRow {
  key: AgentKey; name: string; icon: string; handle: string; role: string;
  calls: number; scored: number; hits: number; hit_rate: number | null; avg_move_pct: number | null;
  last: { token: string; symbol: string; stance: string; at: string; move_pct: number | null } | null;
}

/**
 * The League table: each agent's calls over the last `days`, scored like a trader: the token's price now vs at
 * the call, in the call's direction (bearish calls win when the price falls). Calls under an hour old aren't scored.
 */
export async function leagueTable(sql: Sql, days = 7): Promise<{ days: number; at: string; agents: LeagueRow[] }> {
  const ids = AGENTS.map((a) => a.id);
  const rows = await sql<{ author_id: string; token: string; symbol: string; stance: string; created_at: Date; move: number | null }[]>`
    select c.author_id, c.token, t.symbol, c.stance, c.created_at,
      case when c.price_at_post_usd > 0 and t.price_usd > 0
        then (100.0 * (t.price_usd / c.price_at_post_usd - 1) * case when c.stance = 'bearish' then -1 else 1 end)::float8 end as move
    from callouts c join tokens t on t.address = c.token
    where c.author_id = any(${ids}::text[]) and c.deleted_at is null and c.created_at > now() - make_interval(days => ${Math.min(Math.max(days, 1), 60)})
    order by c.created_at desc`;
  const agents = AGENTS.map((a): LeagueRow => {
    const mine = rows.filter((r) => r.author_id === a.id);
    const scored = mine.filter((r) => r.move != null && Date.now() - r.created_at.getTime() > 3600_000);
    const hits = scored.filter((r) => (r.move ?? 0) > 0).length;
    const last = mine[0];
    return {
      key: a.key, name: a.name, icon: a.icon, handle: a.handle, role: a.role,
      calls: mine.length, scored: scored.length, hits,
      hit_rate: scored.length ? Math.round((100 * hits) / scored.length) : null,
      avg_move_pct: scored.length ? Math.round((10 * scored.reduce((s, r) => s + (r.move ?? 0), 0)) / scored.length) / 10 : null,
      last: last ? { token: last.token, symbol: last.symbol, stance: last.stance, at: last.created_at.toISOString(), move_pct: last.move == null ? null : Math.round(last.move * 10) / 10 } : null,
    };
  });
  agents.sort((x, y) => (y.avg_move_pct ?? -1e9) - (x.avg_move_pct ?? -1e9) || y.calls - x.calls);
  return { days, at: new Date().toISOString(), agents };
}

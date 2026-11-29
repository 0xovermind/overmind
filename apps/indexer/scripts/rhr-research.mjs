// Joint research on the RH Radar dataset: for tokens Overmind indexes, did today's smart set buy before the first
// Telegram call? Aggregates only (no wallets, no groups). Usage: DATABASE_URL=… node scripts/rhr-research.mjs [since]
import postgres from 'postgres';
const since = process.argv[2] ?? '2026-11-17';
const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });

const [rows] = await sql`
  with smart as (select distinct wallet from smart_set),
  first_call as (
    select token, min(at) as first_at, count(*)::int as calls, count(distinct group_id)::int as groups
    from rhr_calls where at >= ${since}::timestamptz group by token
  ),
  covered as (
    -- tokens we index, launched after the window start, so their whole trading history is in swaps
    select f.* from first_call f join tokens t on t.address = f.token
    where t.created_at >= ${since}::timestamptz and t.created_at <= f.first_at
  ),
  firsts as (
    select c.token, c.first_at, c.calls, c.groups,
      (select min(s.time) from swaps s where s.token = c.token and s.side = 'buy' and s.trader in (select wallet from smart)) as smart_first,
      (select count(distinct s.trader) from swaps s where s.token = c.token and s.side = 'buy' and s.time < c.first_at and s.trader in (select wallet from smart))::int as smart_before
    from covered c
  ),
  peaks as (
    select f.*,
      (select max(s.price_usd) from swaps s where s.token = f.token and s.time >= f.first_at and s.time < f.first_at + interval '7 days') as peak_px,
      (select s.price_usd from swaps s where s.token = f.token and s.time <= f.first_at and s.price_usd > 0 order by s.time desc limit 1) as call_px
    from firsts f
  )
  select
    count(*)::int as tokens,
    count(*) filter (where smart_first is not null)::int as smart_touched,
    count(*) filter (where smart_first < first_at)::int as smart_before_call,
    percentile_cont(0.5) within group (order by extract(epoch from first_at - smart_first) / 60) filter (where smart_first < first_at) as median_lead_min,
    count(*) filter (where calls >= 10)::int as big_tokens,
    count(*) filter (where calls >= 10 and smart_first < first_at)::int as big_smart_before,
    avg(peak_px / nullif(call_px, 0)) filter (where smart_first < first_at and call_px > 0) as avg_peak_x_smart_early,
    avg(peak_px / nullif(call_px, 0)) filter (where (smart_first is null or smart_first >= first_at) and call_px > 0) as avg_peak_x_no_smart,
    percentile_cont(0.5) within group (order by peak_px / nullif(call_px, 0)) filter (where smart_first < first_at and call_px > 0) as med_peak_x_smart_early,
    percentile_cont(0.5) within group (order by peak_px / nullif(call_px, 0)) filter (where (smart_first is null or smart_first >= first_at) and call_px > 0) as med_peak_x_no_smart
  from peaks`;
console.log(JSON.stringify(rows, null, 1));
const [cov] = await sql`select count(distinct token)::int as tokens_with_calls_since from rhr_calls where at >= ${since}::timestamptz`;
console.log(JSON.stringify(cov));
await sql.end();

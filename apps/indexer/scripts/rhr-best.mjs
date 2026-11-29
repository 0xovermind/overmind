// Top "smart money knew first" candidates from the RH Radar dataset (aggregates, no wallets). Usage: node scripts/rhr-best.mjs <since>
import postgres from 'postgres';
const since = process.argv[2] ?? '2026-11-25';
const sql = postgres(process.env.DATABASE_URL, { max: 1, prepare: false, onnotice: () => {} });
const rows = await sql`
  with smart as (select distinct wallet from smart_set),
  fc as (select token, min(at) as first_at, count(*)::int as calls, count(distinct group_id)::int as groups from rhr_calls group by token having min(at) >= ${since}::timestamptz),
  x as (
    select fc.*, t.symbol, t.market_cap_usd::float8 as mcap_now,
      (select min(s.time) from swaps s where s.token = fc.token and s.side='buy' and s.trader in (select wallet from smart)) as smart_first,
      (select s.price_usd::float8 from swaps s where s.token = fc.token and s.time <= fc.first_at and s.price_usd > 0 order by s.time desc limit 1) as call_px,
      (select max(s.price_usd)::float8 from swaps s where s.token = fc.token and s.time >= fc.first_at) as peak_px
    from fc join tokens t on t.address = fc.token where fc.calls >= 8
  )
  select symbol, token, calls, groups, first_at, round(extract(epoch from first_at - smart_first)/60)::int as lead_min, round((peak_px/nullif(call_px,0))::numeric,1)::float8 as peak_x, round(mcap_now)::int as mcap_now
  from x where smart_first < first_at and call_px > 0 order by peak_px/call_px desc limit 12`;
for (const r of rows) console.log(JSON.stringify(r));
await sql.end();

// Loads the RH Radar partner dataset (JSONL) into rhr_calls / rhr_promos / rhr_renotify. Idempotent (upsert on
// event_id). Usage: DATABASE_URL=… node scripts/load-rhr.mjs <dataset dir> <migration.sql>
import fs from 'node:fs';
import readline from 'node:readline';
import postgres from 'postgres';

const [dir, migration] = process.argv.slice(2);
const sql = postgres(process.env.DATABASE_URL, { max: 2, prepare: false, onnotice: () => {} });
const lower = (a) => (typeof a === 'string' ? a.toLowerCase() : null);
const ts = (ms) => (Number.isFinite(ms) && ms > 0 ? new Date(ms) : null);
const num = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

async function* lines(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
  for await (const l of rl) if (l.trim()) yield JSON.parse(l);
}

async function load(file, table, map, cols) {
  let batch = [], n = 0, skipped = 0;
  const flush = async () => {
    if (!batch.length) return;
    await sql`insert into ${sql(table)} ${sql(batch, ...cols)} on conflict (event_id) do update set ${sql(Object.fromEntries(cols.filter((c) => c !== 'event_id').map((c) => [c, sql`excluded.${sql(c)}`])))}`;
    n += batch.length;
    batch = [];
  };
  for await (const r of lines(file)) {
    const row = map(r);
    if (!row) { skipped++; continue; }
    batch.push(row);
    if (batch.length >= 2000) await flush();
  }
  await flush();
  console.log(`${table}: ${n} rows (${skipped} skipped)`);
}

const stmts = fs.readFileSync(migration, 'utf8').split('--> statement-breakpoint').map((s) => s.trim()).filter(Boolean);
for (const s of stmts) await sql.unsafe(s);

await load(`${dir}/telegram_calls.jsonl`, 'rhr_calls', (r) => {
  const token = lower(r.contractAddress), at = ts(r.timestamp);
  if (!token || !at || !r.eventId || !r.groupId) return null;
  const verified = num(r.entryMarketCapUsd) ?? (r.callMcStatus === 'verified' ? num(r.verifiedMcCandidateUsd) : null);
  return {
    event_id: r.eventId, token, group_id: r.groupId, at, symbol: r.symbol ?? null,
    mc_usd: verified ?? num(r.legacyMarketCapUsd), mc_verified: verified != null, mc_status: r.callMcStatus ?? r.mcStatus ?? null,
  };
}, ['event_id', 'token', 'group_id', 'at', 'symbol', 'mc_usd', 'mc_verified', 'mc_status']);

await load(`${dir}/dex_promotions.jsonl`, 'rhr_promos', (r) => {
  const token = lower(r.contractAddress), at = ts(r.eventAt ?? r.detectedAt);
  if (!token || !at || !r.eventId) return null;
  const mc = num(r.triggerMarketCapUsd) ?? num(r.observedMcUsd) ?? num(r.historicalMcUpdates?.[0]?.observedMcUsd);
  return { event_id: r.eventId, token, type: r.type ?? 'unknown', at, mc_usd: mc };
}, ['event_id', 'token', 'type', 'at', 'mc_usd']);

await load(`${dir}/renotify_signals.jsonl`, 'rhr_renotify', (r) => {
  const token = lower(r.contractAddress), at = ts(r.timestamp);
  if (!token || !at || !r.eventId) return null;
  return { event_id: r.eventId, token, at, groups: r.uniqueGroupCount ?? null, calls: r.callCount ?? null, mc_usd: num(r.verifiedCallMarketCapUsd) };
}, ['event_id', 'token', 'at', 'groups', 'calls', 'mc_usd']);

const [c] = await sql`select count(*)::int as calls, count(distinct token)::int as tokens, min(at) as first, max(at) as last from rhr_calls`;
console.log(JSON.stringify(c));
await sql.end();

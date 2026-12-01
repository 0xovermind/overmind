// Warm-up for tokens launched before the index window: find every token with a v4 pool against ETH/WETH/USDG
// or a PONS launch, drop the ones already indexed, keep the ones DexScreener shows with real liquidity or
// volume, then open them one at a time through the indexer (the same on-demand load a page view starts).
//
// Run on the server:  node warm-old-tokens.mjs list   -> /root/warm/candidates.json (no writes to the index)
//                     node warm-old-tokens.mjs warm   -> loads them one by one, log in /root/warm/warm.log
// Env: RPC_URL, PGPASSWORD (read from the usual files by the caller). One token at a time, so the live
// poller keeps its share of the public RPC.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const RPC = process.env.RPC_URL;
const IDX = 'http://127.0.0.1:8788';
const DIR = '/root/warm';
const PM = '0x8366a39cc670b4001a1121b8f6a443a643e40951';
const INIT = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438';
const ETH = '0x0000000000000000000000000000000000000000';
const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73';
const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168';
const PONS = [
  ['0xe33e9e479df8802cb0866d5d05258bec4cf62948', '0xdcacba5e347ae7abd91cb519eb877af8fa7774e347b85dd3ddcd24a2ba8cdf37'],
  ['0x7ed598bcef8bd9edd8c97a195c6d13f40801ec7e', '0x8d4aad4953d0ca700d468f3753aa14432d1b35b43ec6409f051fb6aa43a89607'],
];
const PONS_FIRST = 27_000_000;
const MIN_LIQ_USD = 1_000;
const MIN_VOL_USD = 100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const topic = (a) => `0x${a.slice(2).padStart(64, '0')}`;
const addrOf = (t) => `0x${t.slice(26)}`.toLowerCase();
const hex = (n) => `0x${n.toString(16)}`;
fs.mkdirSync(DIR, { recursive: true });
const log = (s) => { const line = `${new Date().toISOString()} ${s}`; console.log(line); fs.appendFileSync(`${DIR}/warm.log`, line + '\n'); };

async function rpc(method, params) {
  for (let attempt = 0; ; attempt++) {
    await sleep(350); // stay well under the public RPC's rate limit
    const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    if (res.status === 429 || res.status >= 500) { await sleep(Math.min(10_000, 1000 * 2 ** attempt)); continue; }
    const body = await res.json();
    if (body.error) throw new Error(body.error.message);
    return body.result;
  }
}

/** getLogs over [from, to], cut to the RPC's named range cap, halved when a span returns too many logs. */
async function logs(from, to, filter) {
  try {
    return await rpc('eth_getLogs', [{ fromBlock: hex(from), toBlock: hex(to), ...filter }]);
  } catch (err) {
    const msg = String(err.message);
    const cap = /only (\d+) are allowed/.exec(msg);
    if (cap && to - from + 1 > Number(cap[1])) {
      const out = [];
      for (let a = from; a <= to; a += Number(cap[1])) { for (const x of await logs(a, Math.min(to, a + Number(cap[1]) - 1), filter)) out.push(x); }
      return out;
    }
    if (/exceeds limit|too many|response size/i.test(msg) && to > from) {
      const mid = Math.floor((from + to) / 2);
      return [...(await logs(from, mid, filter)), ...(await logs(mid + 1, to, filter))];
    }
    throw err;
  }
}

function indexed() {
  const out = execFileSync('psql', ['-h', '127.0.0.1', '-U', 'om', '-d', 'overmind', '-Atc', 'select address from tokens'], { maxBuffer: 1 << 28 });
  return new Set(out.toString().split('\n').filter(Boolean));
}

async function list() {
  const head = Number(BigInt(await rpc('eth_blockNumber', [])));
  const found = new Set();
  // v4 pools: ETH is always currency0; WETH/USDG can sit on either side.
  for (const q of [ETH, WETH, USDG]) {
    for (const l of await logs(0, head, { address: PM, topics: [INIT, null, topic(q), null] })) found.add(addrOf(l.topics[3]));
    log(`v4 pools with ${q.slice(0, 6)} as currency0: ${found.size} tokens so far`);
    if (q === ETH) continue;
    for (const l of await logs(0, head, { address: PM, topics: [INIT, null, null, topic(q)] })) found.add(addrOf(l.topics[2]));
    log(`v4 pools with ${q.slice(0, 6)} as currency1: ${found.size} tokens so far`);
  }
  for (const [address, t0] of PONS) {
    for (const l of await logs(PONS_FIRST, head, { address, topics: [t0] })) found.add(addrOf(l.topics[1]));
    log(`PONS launches (${address.slice(0, 8)}): ${found.size} tokens so far`);
  }
  for (const q of [ETH, WETH, USDG]) found.delete(q);
  const have = indexed();
  const missing = [...found].filter((a) => !have.has(a));
  log(`found ${found.size}, indexed ${have.size}, missing ${missing.length}`);

  // DexScreener: 30 tokens per call; keep the ones with liquidity or recent volume.
  const keep = [];
  for (let i = 0; i < missing.length; i += 30) {
    const chunk = missing.slice(i, i + 30);
    const res = await fetch(`https://api.dexscreener.com/tokens/v1/robinhood/${chunk.join(',')}`);
    if (res.status === 429) { await sleep(5000); i -= 30; continue; }
    const pairs = res.ok ? await res.json() : [];
    const agg = new Map();
    for (const p of Array.isArray(pairs) ? pairs : []) {
      const a = p.baseToken?.address?.toLowerCase();
      if (!a || !chunk.includes(a)) continue;
      const cur = agg.get(a) ?? { symbol: p.baseToken.symbol, liq: 0, vol: 0 };
      cur.liq = Math.max(cur.liq, p.liquidity?.usd ?? 0);
      cur.vol += p.volume?.h24 ?? 0;
      agg.set(a, cur);
    }
    for (const [a, v] of agg) if (v.liq >= MIN_LIQ_USD || v.vol >= MIN_VOL_USD) keep.push({ address: a, ...v });
    await sleep(250);
  }
  keep.sort((a, b) => b.vol - a.vol || b.liq - a.liq);
  fs.writeFileSync(`${DIR}/candidates.json`, JSON.stringify(keep, null, 1));
  log(`candidates with liquidity >= $${MIN_LIQ_USD} or 24h volume >= $${MIN_VOL_USD}: ${keep.length}`);
}

/** The live poller's lag in blocks, from its last journal line (null if none in the last 3 minutes). */
function pollerLag() {
  try {
    const out = execFileSync('journalctl', ['-u', 'overmind-indexer', '--since', '-3 min', '--no-pager'], { maxBuffer: 1 << 26 }).toString();
    const m = [...out.matchAll(/lag (\d+)\)/g)].at(-1);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

async function warm() {
  const list = JSON.parse(fs.readFileSync(`${DIR}/candidates.json`, 'utf8'));
  const have = indexed();
  let done = 0;
  for (const t of list) {
    if (have.has(t.address)) continue;
    // Live prices first: while the poller is behind (or silent), wait instead of adding RPC load.
    for (let lag = pollerLag(); lag == null || lag > 500; lag = pollerLag()) {
      log(`waiting: poller lag ${lag ?? 'unknown'}`);
      await sleep(60_000);
    }
    const t0 = Date.now();
    let state = 'start';
    // Ask until the token has a page (200) or the load gives up; one token at a time.
    while (Date.now() - t0 < 180_000) {
      const res = await fetch(`${IDX}/tokens/${t.address}`).catch(() => null);
      if (res?.status === 200) { state = 'ok'; break; }
      if (res?.status === 404) { state = 'not_found'; break; }
      state = res ? `${res.status}` : 'down';
      await sleep(5000);
    }
    done++;
    log(`${done}/${list.length} ${t.symbol} ${t.address} ${state} in ${Math.round((Date.now() - t0) / 1000)}s`);
    await sleep(3000);
  }
  log('warm done');
}

const cmd = process.argv[2];
if (cmd === 'list') await list();
else if (cmd === 'warm') await warm();
else console.log('usage: node warm-old-tokens.mjs list|warm');

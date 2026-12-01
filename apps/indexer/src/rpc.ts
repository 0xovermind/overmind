import { decodeFunctionResult, encodeFunctionData, parseAbi, toFunctionSelector, type Address, type Hex } from 'viem';
import { ABIS, NATIVE_ETH, QUOTES, UNISWAP, type RawLog } from '@overmind/core';

interface RpcResponse<T> {
  id: number;
  result?: T;
  error?: { code: number; message: string };
}

export interface TokenMetadata {
  token: Address;
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: bigint;
  /** Block totalSupply was read at; null = unknown (call failed, or read at 'latest'). */
  supplyBlock: bigint | null;
}

const PUBLIC_LOGS_RPC = 'https://rpc.mainnet.chain.robinhood.com';
/** Calls per JSON-RPC batch request (the public RPC rate-limits per call). */
const BATCH_MAX = 10;
/** Token-origin lookups: per-call timeout, and how long a token whose lookup failed is left alone. */
const ORIGIN_TIMEOUT_MS = 4_000;
const ORIGIN_RETRY_MS = 30 * 60_000;
const ORIGIN_MISSES = new Map<string, number>();
/** Block timestamps for logs from a node that doesn't include them (see withTimestamps). */
const BLOCK_TIMES = new Map<bigint, number>();
/** Up to this many distinct blocks are read exactly; more are interpolated between the two ends. */
const EXACT_BLOCK_TIMES = 40;

/**
 * Shared pacing for every call this process makes to a plain (non-Alchemy) RPC. The public Robinhood
 * Chain RPC answers 429 to bursts (about 5 calls a second gets through), and a flood of metadata and
 * backfill calls starved the live poller for hours on 18 Nov. Each call (a batch counts per call) waits
 * for a slot; the chain-following calls (logs, block number, block times) go ahead of everything else.
 */
// Each caller reserves its own slot and sleeps in its own request context (Workers can't wake one
// request from another request's timer). Chain-following calls have their own lane and push the
// background lane back; a background caller facing a backlog over BACKLOG_MS fails fast (its queue retries).
const RPC_CALL_GAP_MS = 75;
/**
 * Background work (history backfill, metadata, hydration) is spaced wider than the live poller: a
 * backfill's eth_getLogs over 25k-block ranges is heavy for the public RPC, and when it ran in the
 * priority lane it slowed the live poller to 40-60s steps.
 */
const BACKGROUND_GAP_MS = 500; // 2026-12-01: 150 left the live poller only 429s while it caught up
/** The history backfill gets its own, slowest lane behind everything else (logos and metadata first). */
const BULK_GAP_MS = 1_000;
const BACKLOG_MS = 90_000;
let priorityNext = 0;
let backgroundNext = 0;
let bulkNext = 0;

export type RpcLane = 'live' | 'background' | 'bulk';

async function paced(body: unknown, lane: RpcLane = 'background'): Promise<void> {
  const chainFollower = lane === 'live';
  const calls = Array.isArray(body) ? (body as { method?: string }[]) : [body as { method?: string }];
  const n = Math.max(1, calls.length);
  const now = Date.now();
  let at: number;
  if (lane === 'live') {
    at = Math.max(priorityNext, now);
    priorityNext = at + n * RPC_CALL_GAP_MS;
    backgroundNext = Math.max(backgroundNext, priorityNext);
    bulkNext = Math.max(bulkNext, priorityNext);
  } else if (lane === 'bulk') {
    // Never more than a short wait: the backfill retries on its own, and a long sleep here would hold
    // its Durable Object request open.
    at = Math.max(bulkNext, backgroundNext, now);
    if (at - now > BACKLOG_MS) throw new Error('RPC busy: bulk backlog');
    bulkNext = at + n * BULK_GAP_MS;
  } else {
    at = Math.max(backgroundNext, now);
    if (at - now > BACKLOG_MS) throw new Error('RPC busy: background backlog');
    backgroundNext = at + n * BACKGROUND_GAP_MS;
  }
  if (at - now > 10_000) console.warn(`rpc pacing${chainFollower ? " [poller]" : ""}: waiting ${at - now}ms (${calls.length} calls, ${calls[0]?.method}) ${(new Error().stack ?? '').split('\n').slice(3, 7).map((s) => s.trim().replace(/^at (async )?/, '').replace(/\(file:.*src\//, '(')).join(' < ')}`);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
/** The public RPC sometimes sends blockTimestamp "0x0": treat that as missing too. */
const hasTime = (l: RawLog) => !!l.blockTimestamp && BigInt(l.blockTimestamp) !== 0n;

export class Rpc {
  private id = 0;
  private lane: RpcLane;
  /** true / 'live': the live poller's own calls, ahead of everything. 'bulk': the history backfill, behind everything. */
  constructor(private url: string, lane: boolean | RpcLane = false) {
    this.lane = lane === true ? 'live' : lane === false ? 'background' : lane;
  }

  async call<T>(method: string, params: unknown[], timeoutMs = 30_000, retries = 8): Promise<T> {
    const res = await this.post({ jsonrpc: '2.0', id: ++this.id, method, params }, timeoutMs, retries);
    const body = (await res.json()) as RpcResponse<T>;
    if (body.error) throw new Error(`${method}: ${body.error.message}`);
    return body.result as T;
  }

  async batch<T>(calls: { method: string; params: unknown[] }[]): Promise<(T | null)[]> {
    if (calls.length === 0) return [];
    // The public RPC rate-limits per call, so a big batch trips it at once: send at most 10 per request.
    if (calls.length > BATCH_MAX) {
      const out: (T | null)[] = [];
      for (let i = 0; i < calls.length; i += BATCH_MAX) out.push(...(await this.batch<T>(calls.slice(i, i + BATCH_MAX))));
      return out;
    }
    const start = this.id;
    const res = await this.post(calls.map((c, i) => ({ jsonrpc: '2.0', id: start + i + 1, ...c })));
    this.id += calls.length;
    const body = (await res.json()) as RpcResponse<T>[];
    const byId = new Map(body.map((r) => [r.id, r]));
    return calls.map((_, i) => byId.get(start + i + 1)?.result ?? null);
  }

  async blockNumber(): Promise<bigint> {
    return BigInt(await this.call<Hex>('eth_blockNumber', []));
  }

  /** One OR-filtered getLogs over [from, to]. */
  async logs(from: bigint, to: bigint, topics: Hex[]): Promise<RawLog[]> {
    const logs = await this.call<RawLog[]>('eth_getLogs', [
      { fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, topics: [topics] },
    ]);
    return this.withTimestamps(logs);
  }

  /**
   * Alchemy puts `blockTimestamp` on every log; a plain node (the public RPC) doesn't. Fill it in so
   * trades never land at time 0: exact block times for a few blocks, and for many blocks the two ends
   * of the range read exactly with the rest interpolated (seconds off at most). Cached per block.
   */
  async withTimestamps(logs: RawLog[]): Promise<RawLog[]> {
    const missing = [...new Set(logs.filter((l) => !hasTime(l)).map((l) => BigInt(l.blockNumber)))].sort((a, b) => (a < b ? -1 : 1));
    if (!missing.length) return logs;
    const need = missing.filter((b) => !BLOCK_TIMES.has(b));
    const exact = need.length <= EXACT_BLOCK_TIMES ? need : [need[0]!, need[need.length - 1]!];
    if (exact.length) {
      const res = await this.batch<{ timestamp: Hex } | null>(exact.map((b) => ({ method: 'eth_getBlockByNumber', params: [`0x${b.toString(16)}`, false] })));
      exact.forEach((b, i) => { const r = res[i]; if (r?.timestamp) BLOCK_TIMES.set(b, Number(BigInt(r.timestamp))); });
    }
    const lo = need[0], hi = need[need.length - 1];
    const tLo = lo !== undefined ? BLOCK_TIMES.get(lo) : undefined, tHi = hi !== undefined ? BLOCK_TIMES.get(hi) : undefined;
    for (const b of need) {
      if (BLOCK_TIMES.has(b) || lo === undefined || hi === undefined || tLo === undefined || tHi === undefined) continue;
      BLOCK_TIMES.set(b, Math.round(tLo + ((tHi - tLo) * Number(b - lo)) / Math.max(1, Number(hi - lo))));
    }
    if (BLOCK_TIMES.size > 20_000) BLOCK_TIMES.clear();
    for (const l of logs) {
      if (hasTime(l)) continue;
      const t = BLOCK_TIMES.get(BigInt(l.blockNumber));
      if (t !== undefined) (l as { blockTimestamp?: Hex }).blockTimestamp = `0x${t.toString(16)}` as Hex;
    }
    return logs;
  }

  /**
   * name/symbol/decimals/totalSupply for many tokens in one batch. Missing values come back empty.
   * Read at one explicit block, returned as `supplyBlock`: mints and burns after it change the supply
   * (see tokens.supply_block). Costs one eth_blockNumber per call.
   */
  async tokenMetadata(tokens: Address[]): Promise<TokenMetadata[]> {
    if (!tokens.length) return [];
    const head = await this.blockNumber();
    const pinned = await this.metadataAt(tokens, `0x${head.toString(16)}`, head);
    // A node a block behind the one that answered eth_blockNumber has no state at `head` (or no contract
    // yet): read those at 'latest' instead, with the supply block unknown (never adjusted, re-read later).
    const missed = tokens.filter((_, i) => pinned[i]!.supplyBlock == null);
    if (!missed.length) return pinned;
    const latest = new Map((await this.metadataAt(missed, 'latest', null)).map((m) => [m.token, m]));
    return pinned.map((m) => (m.supplyBlock == null ? latest.get(m.token) ?? m : m));
  }

  private async metadataAt(tokens: Address[], tag: string, block: bigint | null): Promise<TokenMetadata[]> {
    const fns = ['name', 'symbol', 'decimals', 'totalSupply'] as const;
    const calls = tokens.flatMap((t) =>
      fns.map((fn) => ({
        method: 'eth_call',
        params: [{ to: t, data: encodeFunctionData({ abi: ABIS.erc20, functionName: fn }) }, tag],
      })),
    );
    const results: (Hex | null)[] = [];
    for (let i = 0; i < calls.length; i += 100) results.push(...(await this.batch<Hex>(calls.slice(i, i + 100))));
    return tokens.map((token, ti) => {
      const get = <F extends (typeof fns)[number]>(fn: F, fi: number) => {
        const raw = results[ti * 4 + fi];
        if (!raw || raw === '0x') return null;
        try {
          return decodeFunctionResult({ abi: ABIS.erc20, functionName: fn as 'name', data: raw }) as unknown;
        } catch {
          return null;
        }
      };
      const supply = get('totalSupply', 3) as bigint | null;
      return {
        token,
        name: (get('name', 0) as string | null) ?? '',
        symbol: (get('symbol', 1) as string | null) ?? '',
        decimals: Number(get('decimals', 2) ?? 18),
        totalSupply: supply ?? 0n,
        supplyBlock: supply == null ? null : block,
      };
    });
  }

  /** totalSupply() for many tokens at the current head, with that block (null: the call failed). */
  async totalSupplies(tokens: Address[]): Promise<{ token: Address; totalSupply: bigint | null; supplyBlock: bigint }[]> {
    if (!tokens.length) return [];
    const head = await this.blockNumber();
    const tag = `0x${head.toString(16)}`;
    const data = encodeFunctionData({ abi: ABIS.erc20, functionName: 'totalSupply' });
    const out: { token: Address; totalSupply: bigint | null; supplyBlock: bigint }[] = [];
    for (let i = 0; i < tokens.length; i += 100) {
      const chunk = tokens.slice(i, i + 100);
      const res = await this.batch<Hex>(chunk.map((t) => ({ method: 'eth_call', params: [{ to: t, data }, tag] })));
      chunk.forEach((token, k) => {
        const raw = res[k];
        out.push({ token, totalSupply: raw && raw !== '0x' && raw.length <= 66 ? BigInt(raw) : null, supplyBlock: head });
      });
    }
    return out;
  }

  /** Who launched it: the smart-account sender for ERC-4337 txs, else tx.from. */
  async launchers(txs: Hex[]): Promise<Map<Hex, Address>> {
    const out = new Map<Hex, Address>();
    const receipts = await this.batch<{ from: Address; logs: RawLog[] }>(
      txs.map((h) => ({ method: 'eth_getTransactionReceipt', params: [h] })),
    );
    const USER_OP = '0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f';
    receipts.forEach((r, i) => {
      if (!r) return;
      const op = r.logs.find((l) => l.topics[0] === USER_OP);
      const sender = op ? (`0x${op.topics[2]!.slice(26)}` as Address) : r.from;
      out.set(txs[i]!, sender.toLowerCase() as Address);
    });
    return out;
  }

  /** v4 PoolKeys for pool ids, via the PositionManager (null when it never saw the pool). */
  async poolKeys(ids: string[]) {
    const abi = parseAbi([
      'function poolKeys(bytes25 poolId) view returns (address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)',
    ]);
    const raw = await this.batch<Hex>(
      ids.map((id) => ({
        method: 'eth_call',
        params: [
          { to: UNISWAP.v4.positionManager, data: encodeFunctionData({ abi, functionName: 'poolKeys', args: [id.slice(0, 52) as Hex] }) },
          'latest',
        ],
      })),
    );
    return ids.map((id, i) => {
      const r = raw[i];
      if (!r || r === '0x') return { id, key: null };
      const [currency0, currency1, fee, tickSpacing, hooks] = decodeFunctionResult({ abi, functionName: 'poolKeys', data: r });
      if (currency0 === NATIVE_ETH && currency1 === NATIVE_ETH) return { id, key: null };
      return {
        id,
        key: { currency0: currency0.toLowerCase() as Address, currency1: currency1.toLowerCase() as Address, hooks: hooks.toLowerCase() as Address, fee, tickSpacing },
      };
    });
  }

  /**
   * token0/token1/factory of addresses that emitted v3/v2 Swap events (any fork). Null when the
   * contract doesn't answer token0()/token1() (not a standard pair).
   */
  async pairKeys(addrs: string[]) {
    const SEL = { token0: '0x0dfe1681', token1: '0xd21220a7', factory: '0xc45a0155', fee: '0xddca3f43', tickSpacing: '0xd0c93a7c' } as const;
    const N = Object.keys(SEL).length;
    const calls = addrs.flatMap((a) => Object.values(SEL).map((data) => ({ method: 'eth_call', params: [{ to: a, data }, 'latest'] })));
    const res: (Hex | null)[] = [];
    for (let i = 0; i < calls.length; i += 100) res.push(...(await this.batch<Hex>(calls.slice(i, i + 100))));
    const addr = (r: Hex | null | undefined) => (r && r.length >= 66 ? (`0x${r.slice(26, 66)}`.toLowerCase() as Address) : null);
    // uint24 fee / int24 tickSpacing (v2 pairs have neither).
    const int = (r: Hex | null | undefined, signed: boolean) => {
      if (!r || r.length < 66) return null;
      const v = BigInt(`0x${r.slice(-6)}`);
      return Number(signed && v >= 0x800000n ? v - 0x1000000n : v);
    };
    return addrs.map((id, i) => {
      const [t0, t1, f] = [addr(res[i * N]), addr(res[i * N + 1]), addr(res[i * N + 2])];
      const key = t0 && t1 && t0 !== t1 ? { currency0: t0, currency1: t1, factory: f, fee: int(res[i * N + 3], false), tickSpacing: int(res[i * N + 4], true) } : null;
      return { id, key };
    });
  }

  /** ERC-20 balances of many (token, holder) pairs in one batch; null where the call failed. */
  async balances(pairs: { token: string; holder: string }[]): Promise<(bigint | null)[]> {
    const calls = pairs.map((p) => ({
      method: 'eth_call',
      params: [{ to: p.token, data: `0x70a08231${p.holder.slice(2).toLowerCase().padStart(64, '0')}` }, 'latest'],
    }));
    const out: (bigint | null)[] = [];
    for (let i = 0; i < calls.length; i += 100) {
      for (const r of await this.batch<Hex>(calls.slice(i, i + 100))) out.push(r && r.length >= 66 ? BigInt(r.slice(0, 66)) : null);
    }
    return out;
  }

  /** v4 pool keys from their Initialize events (works for hook pools PositionManager never saw). */
  async v4Initialized(ids: string[]): Promise<Map<string, { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }>> {
    const out = new Map<string, { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }>();
    const INIT = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438' as Hex;
    // Logs always come from the public RPC (see target()), which caps the block range per call: scanning the
    // chain for Initialize events cost dozens of slow calls per pool and stalled indexing. Unknown hook pools are skipped.
    if (ids.length) return out;
    const head = await this.blockNumber();
    for (let i = 0; i < ids.length; i += 100) {
      // Few logs per call, so the whole chain fits one request (Alchemy: any range up to 10K logs).
      // A plain node caps the block range per call: scanning from genesis there means thousands of calls
      // and a stalled indexer, so only recent pools (~5h) are found and older unknown ones are skipped.
      const from = /alchemy\.com/.test(this.url) ? 0n : head > 200_000n ? head - 200_000n : 0n;
      const logs = await this.filteredLogs(from, head, { address: UNISWAP.v4.poolManager, topics: [INIT, ids.slice(i, i + 100) as Hex[]] });
      for (const l of logs) {
        const w = (k: number) => l.data.slice(2 + k * 64, 2 + (k + 1) * 64);
        const ts = BigInt(`0x${w(1)}`);
        out.set(l.topics[1]!.toLowerCase(), {
          currency0: `0x${l.topics[2]!.slice(26)}`.toLowerCase() as Address,
          currency1: `0x${l.topics[3]!.slice(26)}`.toLowerCase() as Address,
          fee: Number(BigInt(`0x${w(0)}`)),
          tickSpacing: Number(ts >= 1n << 255n ? ts - (1n << 256n) : ts),
          hooks: `0x${w(2).slice(24)}`.toLowerCase() as Address,
        });
      }
    }
    return out;
  }

  /** A token's creation: its first Transfer (mint) tx, block and time, plus who sent that tx and to what contract. */
  get isAlchemy(): boolean {
    return /alchemy\.com/.test(this.url);
  }

  async tokenOrigin(token: Address) {
    if (!this.isAlchemy) return null;
    // Slow lookups (they can take 20s+ on this chain) would stall the poller: give up after a few seconds
    // and don't ask about that token again for a while. Unknown origin = the token is skipped.
    const miss = ORIGIN_MISSES.get(token);
    if (miss && miss > Date.now()) return null;
    // Alchemy-only method: on a plain node (the public RPC) the origin is unknown and the token is skipped.
    const res = await this.call<{ transfers: { hash: Hex; blockNum: Hex; metadata?: { blockTimestamp?: string } }[] }>(
      'alchemy_getAssetTransfers',
      [{ contractAddresses: [token], category: ['erc20'], order: 'asc', maxCount: '0x1', fromBlock: '0x0', withMetadata: true }],
      ORIGIN_TIMEOUT_MS,
      0,
    ).catch(() => {
      // Any failure (unsupported, throttled, slow): unknown origin, try this token again later. Never fail the range.
      if (ORIGIN_MISSES.size > 20_000) ORIGIN_MISSES.clear();
      ORIGIN_MISSES.set(token, Date.now() + ORIGIN_RETRY_MS);
      return { transfers: [] as { hash: Hex; blockNum: Hex; metadata?: { blockTimestamp?: string } }[] };
    });
    const t = res.transfers[0];
    if (!t) return null;
    const tx = await this.call<{ from: Address; to: Address | null }>('eth_getTransactionByHash', [t.hash]);
    return {
      tx: t.hash,
      block: BigInt(t.blockNum),
      time: t.metadata?.blockTimestamp ? Math.floor(Date.parse(t.metadata.blockTimestamp) / 1000) : 0,
      to: (tx.to ?? NATIVE_ETH).toLowerCase() as Address,
    };
  }

  /** OR-filtered getLogs over [from, to], halving the range whenever the provider says the response is too big. */
  async logsSplit(from: bigint, to: bigint, topics: Hex[]): Promise<RawLog[]> {
    try {
      return await this.logs(from, to, topics);
    } catch (err) {
      if (to - from < 2n || !/response size|exceed|too many|limit/i.test(String(err))) throw err;
      const mid = (from + to) / 2n;
      return [...(await this.logsSplit(from, mid, topics)), ...(await this.logsSplit(mid + 1n, to, topics))];
    }
  }

  /**
   * USD price of tokens from their own Uniswap v4 pools: quotes selling one token into USDG and into
   * ETH across the common fee tiers (no hooks) and keeps the best answer. Null when no pool exists.
   * Used for quote tokens other than ETH/USDG (Robinhood stock tokens, other coins used as quotes).
   */
  async usdPrices(tokens: { address: Address; decimals: number }[], ethUsd: number | null): Promise<Map<Address, number | null>> {
    const abi = parseAbi([
      'function quoteExactInputSingle(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 exactAmount, bytes hookData) params) returns (uint256 amountOut, uint256 gasEstimate)',
    ]);
    const TIERS: [number, number][] = [[100, 1], [500, 10], [3000, 60], [10000, 200], [0x800000, 60]];
    const COUNTER: { address: Address; decimals: number; usd: () => number | null }[] = [
      { address: QUOTES.USDG as Address, decimals: 6, usd: () => 1 },
      { address: NATIVE_ETH as Address, decimals: 18, usd: () => ethUsd },
    ];
    const calls: { token: Address; counter: (typeof COUNTER)[number]; decimals: number }[] = [];
    const reqs = tokens.flatMap((t) =>
      COUNTER.flatMap((c) =>
        TIERS.map(([fee, tickSpacing]) => {
          const tokenIs0 = t.address.toLowerCase() < c.address.toLowerCase();
          calls.push({ token: t.address, counter: c, decimals: t.decimals });
          const data = encodeFunctionData({
            abi,
            functionName: 'quoteExactInputSingle',
            args: [
              {
                poolKey: {
                  currency0: tokenIs0 ? t.address : c.address,
                  currency1: tokenIs0 ? c.address : t.address,
                  fee,
                  tickSpacing,
                  hooks: NATIVE_ETH as Address,
                },
                zeroForOne: tokenIs0,
                exactAmount: 10n ** BigInt(t.decimals),
                hookData: '0x',
              },
            ],
          });
          return { method: 'eth_call', params: [{ to: UNISWAP.v4.quoter, data }, 'latest'] };
        }),
      ),
    );
    const out = new Map<Address, number | null>(tokens.map((t) => [t.address, null]));
    for (let i = 0; i < reqs.length; i += 100) {
      const res = await this.batch<Hex>(reqs.slice(i, i + 100));
      res.forEach((r, j) => {
        if (!r || r === '0x') return;
        const c = calls[i + j]!;
        const perUnit = c.counter.usd();
        if (perUnit == null) return;
        try {
          const [amountOut] = decodeFunctionResult({ abi, functionName: 'quoteExactInputSingle', data: r });
          const usd = (Number(amountOut) / 10 ** c.counter.decimals) * perUnit;
          if (usd > 0 && usd > (out.get(c.token) ?? 0)) out.set(c.token, usd);
        } catch {
          // no pool at this tier
        }
      });
    }
    return out;
  }

  /** PONS curves' quote tokens via `pairToken()` (0x0 = native ETH; USDG for dollar curves). */
  async curveQuotes(curves: string[]): Promise<Map<string, Address>> {
    const SELECTOR = toFunctionSelector('pairToken()');
    const res = await this.batch<Hex>(curves.map((c) => ({ method: 'eth_call', params: [{ to: c, data: SELECTOR }, 'latest'] })));
    const out = new Map<string, Address>();
    curves.forEach((c, i) => {
      const r = res[i];
      out.set(c, (r && r.length >= 66 ? `0x${r.slice(26, 66)}` : NATIVE_ETH).toLowerCase() as Address);
    });
    return out;
  }

  /** All Transfer logs of one token in [from, to]. Tries the whole range, halving whenever the response is too big. */
  /**
   * A token's Transfer history. With a budget, gives up (HistoryTooLarge) past `maxLogs` logs or
   * `maxMs`, so a token with an enormous history can't stall the live indexer.
   */
  async transferLogs(token: Address, from: bigint, to: bigint, budget?: { maxLogs: number; maxMs: number }): Promise<RawLog[]> {
    const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
    const b = budget ? { left: budget.maxLogs, deadline: Date.now() + budget.maxMs } : undefined;
    return this.filteredLogs(from, to, { address: token, topics: [TRANSFER] }, b);
  }

  /**
   * getLogs with an address and/or per-position topic filter (e.g. Swap events for a list of pool
   * ids), halving the block range whenever the provider says the response is too big.
   */
  async filteredLogs(
    from: bigint,
    to: bigint,
    filter: { address?: string | string[]; topics: (Hex | Hex[] | null)[] },
    budget?: { left: number; deadline: number },
  ): Promise<RawLog[]> {
    if (budget && (budget.left < 0 || Date.now() > budget.deadline)) throw new HistoryTooLarge();
    try {
      // With a budget, a single call may not outlive it (a hung call would hold one of the 6 connections).
      const timeout = budget ? Math.max(1_000, Math.min(30_000, budget.deadline - Date.now())) : 30_000;
      const logs = await this.call<RawLog[]>('eth_getLogs', [
        { fromBlock: `0x${from.toString(16)}`, toBlock: `0x${to.toString(16)}`, ...filter },
      ], timeout).catch((err) => {
        if (budget && err instanceof Error && err.name === 'TimeoutError') throw new HistoryTooLarge();
        throw err;
      });
      if (budget && (budget.left -= logs.length) < 0) throw new HistoryTooLarge();
      return this.withTimestamps(logs);
    } catch (err) {
      if (err instanceof HistoryTooLarge) throw err;
      if (to - from < 2n || !/response size|exceed|too many|limit|range/i.test(String(err))) throw err;
      // The public RPC names its block-range cap ("only 10000000 are allowed"): cut the range into spans of
      // that size and fetch a few at a time, instead of halving down one call after another.
      const cap = /only (d+) are allowed/i.exec(String(err));
      if (cap && to - from + 1n > BigInt(cap[1]!)) {
        const span = BigInt(cap[1]!);
        const spans: [bigint, bigint][] = [];
        for (let a = from; a <= to; a += span) spans.push([a, a + span - 1n < to ? a + span - 1n : to]);
        const out: RawLog[][] = [];
        for (let i = 0; i < spans.length; i += 4) {
          out.push(...(await Promise.all(spans.slice(i, i + 4).map(([a, b]) => this.filteredLogs(a, b, filter, budget)))));
        }
        return out.flat();
      }
      const mid = (from + to) / 2n;
      return [...(await this.filteredLogs(from, mid, filter, budget)), ...(await this.filteredLogs(mid + 1n, to, filter, budget))];
    }
  }

  /**
   * First incoming ETH transfer per wallet (≈ who created/funded it, and when), via Alchemy's
   * transfers API. Wallets with no incoming ETH (e.g. contracts) come back with nulls.
   */
  async firstFunders(wallets: Address[]): Promise<Map<Address, { funder: Address | null; at: number | null }>> {
    const out = new Map<Address, { funder: Address | null; at: number | null }>();
    for (let i = 0; i < wallets.length; i += 25) {
      const chunk = wallets.slice(i, i + 25);
      const results = await this.batch<{ transfers: { from: string; metadata?: { blockTimestamp?: string } }[] }>(
        chunk.map((w) => ({
          method: 'alchemy_getAssetTransfers',
          params: [
            {
              toAddress: w,
              category: ['external', 'internal'],
              order: 'asc',
              maxCount: '0x1',
              excludeZeroValue: true,
              withMetadata: true,
              fromBlock: '0x0',
            },
          ],
        })),
      );
      chunk.forEach((w, j) => {
        const t = results[j]?.transfers?.[0];
        out.set(w, {
          funder: t ? (t.from.toLowerCase() as Address) : null,
          at: t?.metadata?.blockTimestamp ? Math.floor(Date.parse(t.metadata.blockTimestamp) / 1000) : null,
        });
      });
    }
    return out;
  }

  /**
   * Alchemy's free tier caps eth_getLogs at a 10-block range, so log queries go to the public
   * Robinhood Chain RPC (30k-block range); everything else, and the live WebSocket, stays on RPC_URL.
   */
  private target(body: unknown): string {
    const isLogs = !Array.isArray(body) && (body as { method?: string })?.method === 'eth_getLogs';
    return isLogs && /alchemy.com/.test(this.url) ? PUBLIC_LOGS_RPC : this.url;
  }

  private async post(body: unknown, timeoutMs = 30_000, retries = 8): Promise<Response> {
    const url = this.target(body);
    const pace = !/alchemy.com/.test(url);
    for (let attempt = 0; ; attempt++) {
      if (pace) await paced(body, this.lane);
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) return res;
      // Read the body either way: an unread one keeps its connection open (Workers allow 6).
      const text = await res.text();
      if (attempt >= retries || (res.status !== 429 && res.status < 500)) {
        throw new Error(`RPC HTTP ${res.status}: ${text.slice(0, 200)}`);
      }
      await new Promise((r) => setTimeout(r, Math.min(8_000, 400 * 2 ** attempt) + Math.random() * 400));
    }
  }
}

export class HistoryTooLarge extends Error {
  override name = 'HistoryTooLarge';
}

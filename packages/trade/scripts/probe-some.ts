/** The buy→sell safety probe on given token addresses (public RPC, nothing signed). Usage: tsx scripts/probe-some.ts <addr...> */
import { createPublicClient, http, type Address, type PublicClient } from 'viem';
import { robinhoodChain } from '../src/chain';
import { quickBuy } from '../src/quick';
import { probeTokenSafety } from '../src/simulate';
import { fetchApiPools } from '../src/api-pools';
import { resolveConfig } from '../src/config';
const client = createPublicClient({ chain: robinhoodChain, transport: http(), batch: { multicall: true } }) as PublicClient;
const GUEST: Address = '0x00000000000000000000000000000000b0b0b0b0';
for (const a of process.argv.slice(2) as Address[]) {
  for (const eth of [10n ** 15n, 3n * 10n ** 16n]) {
    try {
      const buy = await quickBuy(client, { token: a, ethWei: eth, trader: GUEST }, { discover: { apiPools: await fetchApiPools(a) }, assume: { ethWei: 10n ** 18n }, acknowledgedHighRisk: true, simulate: false });
      if (!buy.quote) { console.log(a.slice(0, 10), eth, 'skip', buy.blockers.map((b) => b.code).join(',')); continue; }
      const p = await probeTokenSafety(client, buy.quote, resolveConfig());
      console.log(a.slice(0, 10), eth, `buyOk=${p.buyOk} sellOk=${p.sellOk} honeypot=${p.honeypot} tax=${p.buyTaxBps}/${p.sellTaxBps} venue=${buy.quote.pool.venue} hook=${p.sellBlockedByHook}`);
    } catch (e) { console.log(a.slice(0, 10), 'THROW', (e as Error).message.slice(0, 100)); }
  }
}

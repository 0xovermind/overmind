import type { Metadata } from 'next';
import Link from 'next/link';
import { appShare } from '@/lib/share';

export const metadata: Metadata = appShare(
  'Overmind for developers',
  '/developers',
  'Smart money data for bots and AI agents on Robinhood Chain: a REST API and an MCP server. Hold $OVHIVE for a key.',
);
// Per request so the CSP nonce (middleware.ts) reaches Next's inline scripts.
export const dynamic = 'force-dynamic';

const BASE = 'https://overmind.ink/idx';

function Code({ children }: { children: string }) {
  return <pre className="mt-2 overflow-x-auto rounded-xl border border-ink/[0.07] bg-bg p-3 font-mono text-xs leading-relaxed text-ink/85">{children}</pre>;
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-4 rounded-2xl border border-ink/[0.07] bg-surface p-6">
      <h2 className="text-lg font-bold tracking-tight">{title}</h2>
      <div className="mt-2 text-sm text-muted">{children}</div>
    </section>
  );
}

const TIERS: [string, string, string][] = [
  ['Public', 'no key', 'Trending, hive scores, AI Council, Hive Daily, top traders. Cached, fair use.'],
  ['Hive Pro', '1M $OVHIVE', 'A Data API key: full smart trade history + trending, 30 requests a minute.'],
  ['Queen', '10M $OVHIVE', 'The same key at 120 requests a minute.'],
];

export default function DevelopersPage() {
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-[900px] px-3 pb-16 pt-6 sm:px-6">
        <p className="font-mono text-xs uppercase tracking-[0.12em] text-muted">Overmind · for developers</p>
        <section className="mt-3 rounded-2xl border border-ink/[0.07] bg-surface p-6">
          <h1 className="text-3xl font-extrabold tracking-tight sm:text-4xl">
            Smart money data, <span className="ovhive-grad">for your bot or agent.</span>
          </h1>
          <p className="mt-2 max-w-2xl text-sm text-muted">
            What the ~300 most profitable wallets on Robinhood Chain are buying, every smart trade with the market cap at the time, hive scores and the
            five-agent AI Council. Over a REST API, or as tools for any MCP client (Claude, Cursor, ElizaOS…). Wallets stay anonymous: stable ids, never addresses.
          </p>
          <div className="mt-4 flex flex-wrap gap-2">
            <Link href="/pro" className="pro-buy rounded-md px-4 py-2 text-sm font-semibold">Get an API key</Link>
            <a href="https://github.com/0xovermind/overmind" target="_blank" rel="noopener noreferrer" className="rounded-md border border-ink/[0.12] px-4 py-2 text-sm font-semibold hover:bg-ink/[0.05]">Source on GitHub ↗</a>
          </div>
        </section>

        <section className="mt-4 overflow-hidden rounded-2xl border border-ink/[0.07] bg-surface">
          {TIERS.map(([name, need, what]) => (
            <div key={name} className="grid grid-cols-[110px_120px_1fr] gap-3 border-b border-ink/[0.05] px-5 py-3 text-sm last:border-0">
              <span className="font-semibold">{name}</span>
              <span className="font-mono text-xs text-muted">{need}</span>
              <span className="text-ink/85">{what}</span>
            </div>
          ))}
        </section>

        <Section title="MCP server">
          <p>Give any MCP client Overmind&apos;s tools: smart_money_trending, hive_score, ai_council, hive_daily, top_traders, token safety, and more. Add to your client&apos;s config:</p>
          <Code>{`{
  "mcpServers": {
    "overmind": { "command": "npx", "args": ["-y", "@0xovermind/mcp"] }
  }
}`}</Code>
          <p className="mt-2">Then ask: &quot;what is smart money buying on Robinhood Chain right now?&quot; Read tools need no key and no wallet.</p>
        </Section>

        <Section title="Public endpoints (no key)">
          <Code>{`GET ${BASE}/hive/trending?window=1h|6h|24h&scope=all|pons
GET ${BASE}/hive/<token>              hive score, smart wallets in vs out (24h)
GET ${BASE}/hive/<token>/trades       smart money's trades on a token (7 days)
GET ${BASE}/v1/ai/council/<token>     the AI Council's five reads and the vote
GET ${BASE}/hive/daily?scope=pons     biggest smart net buys and sells (24h)
GET ${BASE}/traders?limit=50          top wallets by realized profit`}</Code>
        </Section>

        <Section title="Data API (key)">
          <p>Send your key as <code className="font-mono text-ink/85">Authorization: Bearer om_…</code>.</p>
          <Code>{`GET ${BASE}/partner/smart-trades?token=<address>&since=<unix>&limit=1000
  id, time, token, symbol, side, usd, price_usd (fixed), mcap_usd,
  wallet (stable anonymous id), tier (10 / 50 / 300)
  Omit token for every token. Page with since = next_since; dedupe on id.

GET ${BASE}/partner/trending?window=1h|6h|24h&scope=all|pons`}</Code>
          <Code>{`curl -H "Authorization: Bearer $OVERMIND_KEY" \\
  "${BASE}/partner/smart-trades?since=1795800000&limit=1000"`}</Code>
          <p className="mt-2">Attribution where the data appears: &quot;Smart money data: Overmind&quot; with a link to overmind.ink. Don&apos;t resell the raw data.</p>
        </Section>

        <p className="mt-4 text-center text-[11px] text-muted">Public on-chain data, read by Overmind. Not financial advice.</p>
      </div>
    </div>
  );
}

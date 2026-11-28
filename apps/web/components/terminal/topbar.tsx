'use client';

import Image from 'next/image';
import Link from 'next/link';
import { ThemeToggle } from './theme-toggle';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { MagnifyingGlass } from '@phosphor-icons/react';
import { useTokenSearch } from '@/lib/search';
import { usd } from '@/lib/format';
import { TokenAvatar, RiskDot } from './bits';
import { AccountMenu } from './auth/account-menu';
import { FeedbackButton } from './feedback';
import { OVHIVE_CA, OVHIVE_TRADE_URL } from '@/lib/ovhive';
import { AlertsBell } from './watch';

const NAV: { href: string; label: string; match?: string[] }[] = [
  { href: '/trenches', label: 'Markets' },
  { href: '/hive', label: 'Hive', match: ['/swipe'] },
  { href: '/trending', label: 'Trending' },
  { href: '/signals', label: 'Signals', match: ['/daily'] },
  { href: '/radar', label: 'Launches' },
  { href: '/arena', label: 'Arena', match: ['/portfolio', '/season', '/league'] },
  { href: '/feed', label: 'Calls', match: ['/agents', '/leaderboard'] },
  { href: '/traders', label: 'Traders', match: ['/dna'] },
];

export function TopBar({ theme = 'dark' }: { theme?: 'dark' | 'light' }) {
  const path = usePathname();
  return (
    <header className="sticky top-0 z-40 flex h-14 items-center gap-6 border-b border-ink/[0.06] bg-bg/90 px-4 backdrop-blur-md">
      <Link href="/" className="brand-link flex items-center gap-2">
        <Image src="/logo-mark.png" alt="" width={22} height={22} priority />
        <span className="text-lg font-semibold tracking-[-0.04em]">overmind</span>
        {/* Same dashed chip as the landing's, in the dark theme. */}
        <span className="rounded-full border border-dashed border-ink/20 px-1.5 py-px font-mono text-[9px] uppercase tracking-wider text-muted">Beta</span>
      </Link>
      <nav className="hidden items-center gap-0.5 text-sm md:flex">
        {NAV.map((n) => (
          <Link
            key={n.label}
            href={n.href}
            className={`nav-pill relative rounded-lg px-2.5 py-1.5 transition ${[n.href, ...(n.match ?? [])].some((h) => path.startsWith(h)) ? 'is-active bg-ink/[0.07] text-ink' : 'text-muted hover:text-ink'}`}
          >
            {n.label}
          </Link>
        ))}
      </nav>
      <Search />
      <div className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
        <OvhiveChip />
        <AlertsBell />
        <ThemeToggle initial={theme} />
        <FeedbackButton />
        <AccountMenu />
      </div>
    </header>
  );
}

/** $OVHIVE in the header: its page here (chart, hive score), and a copy of the CA on the copy icon. */
function OvhiveChip() {
  const [copied, setCopied] = useState(false);
  return (
    <div className="hidden items-center overflow-hidden rounded-lg border border-ink/[0.08] text-sm lg:flex">
      <Link href={`/token/${OVHIVE_CA}`} className="flex items-center gap-1.5 px-2.5 py-1.5 transition hover:bg-ink/[0.05]" title="$OVHIVE on Overmind">
        <span className="size-1.5 rounded-full bg-[#3ddc97]" />
        <span className="ovhive-grad font-semibold">$OVHIVE</span>
      </Link>
      <button
        type="button"
        onClick={() => {
          void navigator.clipboard?.writeText(OVHIVE_CA).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          });
        }}
        className="border-l border-ink/[0.08] px-2 py-1.5 font-mono text-xs text-muted transition hover:bg-ink/[0.05] hover:text-ink"
        title={`Copy CA ${OVHIVE_CA}`}
      >
        {copied ? 'Copied' : 'CA'}
      </button>
      <Link href="/burns" className="border-l border-ink/[0.08] px-2 py-1.5 text-xs transition hover:bg-ink/[0.05]" title="$OVHIVE burns">
        🔥
      </Link>
      <Link href="/pro" className="border-l border-ink/[0.08] px-2 py-1.5 text-xs transition hover:bg-ink/[0.05]" title="Hive Pro: what holding $OVHIVE unlocks">
        🧠
      </Link>
      <a
        href={OVHIVE_TRADE_URL}
        target="_blank"
        rel="noreferrer"
        className="border-l border-ink/[0.08] px-2.5 py-1.5 text-xs font-semibold text-ink transition hover:bg-ink/[0.05]"
      >
        Trade ↗
      </a>
    </div>
  );
}

function Search() {
  const router = useRouter();
  const [q, setQ] = useState('');
  const results = useTokenSearch(q);
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);

  // "/" focuses search, like most terminals.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && document.activeElement?.tagName !== 'INPUT') {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const go = (address: string) => {
    setOpen(false);
    setQ('');
    router.push(`/token/${address}`);
  };

  return (
    <div className="relative hidden w-full max-w-md lg:block">
      <MagnifyingGlass size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
      <input
        ref={input}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            const v = q.trim();
            if (/^0x[0-9a-fA-F]{40}$/.test(v)) go(v.toLowerCase());
            else if (results[0]) go(results[0].address);
          }
        }}
        placeholder="Search token, contract or ticker"
        className="w-full rounded-xl border border-ink/[0.06] bg-surface py-2 pl-9 pr-10 text-sm outline-none placeholder:text-muted focus:border-ink/15"
      />
      <kbd className="absolute right-2.5 top-1/2 -translate-y-1/2 rounded border border-ink/10 px-1.5 font-mono text-[10px] text-muted">/</kbd>
      {open && q.trim().length >= 2 && results.length > 0 && (
        <ul className="absolute inset-x-0 top-full mt-2 max-h-96 overflow-auto rounded-xl border border-ink/10 bg-surface-2 p-1 shadow-2xl">
          {results.map((t) => (
            <li key={t.address}>
              <button
                type="button"
                onMouseDown={() => go(t.address)}
                className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left hover:bg-ink/[0.05]"
              >
                <TokenAvatar t={t} size={28} />
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 text-sm font-semibold">
                    {t.symbol} <RiskDot risk={t.risk} />
                  </span>
                  <span className="block truncate text-xs text-muted">{t.name}</span>
                </span>
                <span className="font-mono text-xs">{usd(t.market_cap_usd)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

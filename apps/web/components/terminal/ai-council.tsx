'use client';

// The AI Council under the hive card: five agents read the token from their own data (indexer council.ts)
// and vote. Each stance comes from the data; DeepSeek writes the lines. Cached 30 minutes per token for
// everyone; Hive Pro can call the council again right now.
import { useState } from 'react';
import Link from 'next/link';
import { auth } from '@/lib/auth';
import { V1 } from '@/lib/members';
import { usePro } from '@/lib/pro';

type Stance = 'bullish' | 'bearish' | 'neutral';
interface Seat { key: string; name: string; icon: string; handle: string; stance: Stance; line: string }
interface Council { symbol: string; verdict: 'bullish' | 'bearish' | 'split'; bullish: number; bearish: number; seats: Seat[]; at: string }

const TONE: Record<Stance, string> = {
  bullish: 'bg-[#3ddc97]/15 text-[#3ddc97]',
  bearish: 'bg-[#ff5d6c]/15 text-[#ff5d6c]',
  neutral: 'bg-ink/[0.08] text-muted',
};

/** Agent icons: Twemoji SVGs in /public/agents (CC-BY 4.0), so the newer emoji render on every system. */
export const AgentIcon = ({ k, size = 18 }: { k: string; size?: number }) => <img src={`/agents/${k}.svg`} alt="" width={size} height={size} style={{ width: size, height: size }} />;
const KEYS = ['hive', 'caller', 'auditor', 'chartist', 'contrarian'];

function ago(iso: string) {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000));
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.round(m / 60)}h ago`;
}

export function AiCouncil({ token }: { token: string }) {
  const pro = usePro();
  const [c, setC] = useState<Council | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = async (fresh: boolean) => {
    setBusy(true);
    setErr(null);
    try {
      const headers: Record<string, string> = {};
      if (fresh) {
        const t = await auth.getAccessToken();
        if (t) headers.authorization = `Bearer ${t}`;
      }
      const r = await fetch(`${V1}/ai/council/${token}${fresh ? '?fresh=1' : ''}`, { headers });
      const j = (await r.json().catch(() => null)) as (Council & { error?: { message?: string } }) | null;
      if (!r.ok || !j?.seats) throw new Error(j?.error?.message ?? 'The council is unavailable right now.');
      setC(j);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  const verdict = c ? (c.verdict === 'split' ? `Split ${c.bullish}–${c.bearish}` : `${c.verdict === 'bullish' ? c.bullish : c.bearish}–${c.verdict === 'bullish' ? c.bearish : c.bullish} ${c.verdict}`) : null;
  return (
    <div className="mt-4 border-t border-ink/[0.06] pt-3">
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-muted">
          <span className="flex gap-0.5" aria-hidden>{KEYS.map((k) => <AgentIcon key={k} k={k} size={13} />)}</span> AI Council
        </span>
        {!c && (
          <button type="button" onClick={() => void load(false)} disabled={busy} className="pro-buy rounded-md px-2.5 py-1 text-[11px] font-semibold disabled:opacity-60">
            {busy ? 'The council meets…' : 'Call the council'}
          </button>
        )}
        {c && (
          <span className={`rounded-md px-2 py-0.5 text-[11px] font-semibold capitalize ${c.verdict === 'split' ? TONE.neutral : TONE[c.verdict]}`}>{verdict}</span>
        )}
      </div>
      {err && <p className="mt-2 text-xs text-[#ff5d6c]">{err}</p>}
      {c && (
        <div className="mt-2 space-y-2">
          {c.seats.map((s) => (
            <div key={s.key} className="flex gap-2.5 rounded-lg bg-ink/[0.03] px-2.5 py-2">
              <span className="grid size-7 shrink-0 place-items-center rounded-full bg-ink/[0.06]" aria-hidden><AgentIcon k={s.key} size={16} /></span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <Link href={`/u/${s.handle}`} className="text-xs font-semibold hover:underline">{s.name}</Link>
                  <span className={`rounded px-1.5 py-px font-mono text-[10px] font-semibold uppercase ${TONE[s.stance]}`}>{s.stance}</span>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-ink/85">{s.line}</p>
              </div>
            </div>
          ))}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10px] text-muted">
            <span>
              Stances from Overmind data, words by AI · {ago(c.at)} · not financial advice · <Link href="/league" className="underline decoration-ink/30 hover:text-ink">AI League</Link>
            </span>
            {pro?.pro ? (
              <button type="button" onClick={() => void load(true)} disabled={busy} className="rounded-md bg-ink/[0.08] px-2 py-1 text-[11px] text-ink hover:bg-ink/[0.14] disabled:opacity-60">
                {busy ? 'Meeting…' : 'Meet again'}
              </button>
            ) : (
              <Link href="/pro" className="ovhive-grad font-semibold">Hive Pro: call it on demand</Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

'use client';

// The holder's Overmind Data API key on /pro (indexer agents/pro.ts /v1/me/data-key): issue, copy once, revoke.
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { auth, useAuth } from '@/lib/auth';
import { V1 } from '@/lib/members';

interface Status { tier: string | null; balance: number; perMinute: number; key: { prefix: string; createdAt: string; lastUsedAt: string | null } | null }

async function call(method: 'GET' | 'POST' | 'DELETE') {
  const t = await auth.getAccessToken();
  if (!t) throw new Error('Sign in first.');
  const r = await fetch(`${V1}/me/data-key`, { method, headers: { authorization: `Bearer ${t}` } });
  const j = (await r.json().catch(() => null)) as Record<string, unknown> | null;
  if (!r.ok) throw new Error(((j?.error as { message?: string } | undefined)?.message) ?? 'Something went wrong.');
  return j;
}

export function DataKey() {
  const { ready, authenticated } = useAuth();
  const [s, setS] = useState<Status | null>(null);
  const [fresh, setFresh] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const load = useCallback(async () => {
    try { setS((await call('GET')) as unknown as Status); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { if (ready && authenticated) void load(); }, [ready, authenticated, load]);

  const issue = async () => {
    setBusy(true); setErr(null);
    try { const j = await call('POST'); setFresh(String(j?.key ?? '')); await load(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };
  const revoke = async () => {
    setBusy(true); setErr(null);
    try { await call('DELETE'); setFresh(null); await load(); } catch (e) { setErr(e instanceof Error ? e.message : String(e)); } finally { setBusy(false); }
  };

  return (
    <section className="mt-4 rounded-2xl border border-ink/[0.07] bg-surface p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <p className="text-sm text-muted">Data API</p>
          <p className="mt-1 text-xl font-bold tracking-tight">Smart money data <span className="ovhive-grad">for your bot or agent.</span></p>
        </div>
        <Link href="/developers" className="text-xs font-semibold text-ink/80 hover:text-ink">Docs →</Link>
      </div>
      <p className="mt-2 max-w-2xl text-sm text-muted">
        Full smart trade history (market cap at each trade, anonymous wallet ids and tiers) and what smart money is buying right now, over a REST API.
        Hive Pro: 30 requests a minute. Queen (10M $OVHIVE): 120. The key works while you hold.
      </p>
      {!authenticated ? (
        <button type="button" onClick={() => auth.login()} className="pro-buy mt-4 rounded-md px-4 py-2 text-sm font-semibold">Sign in to get a key</button>
      ) : (
        <div className="mt-4 space-y-3">
          {fresh && (
            <div className="rounded-xl border border-[#3ddc97]/40 bg-[#3ddc97]/[0.06] p-3">
              <p className="text-xs font-semibold text-[#3ddc97]">Your new key. Copy it now: it won’t be shown again.</p>
              <div className="mt-2 flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate rounded-md bg-bg px-2 py-1.5 font-mono text-xs">{fresh}</code>
                <button type="button" onClick={() => { void navigator.clipboard?.writeText(fresh).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }} className="rounded-md bg-ink/[0.1] px-3 py-1.5 text-xs font-semibold hover:bg-ink/[0.16]">
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </div>
          )}
          {s?.key && !fresh && (
            <p className="font-mono text-xs text-muted">
              Live key {s.key.prefix} · created {new Date(s.key.createdAt).toLocaleDateString('en-US')} · {s.key.lastUsedAt ? `last used ${new Date(s.key.lastUsedAt).toLocaleDateString('en-US')}` : 'not used yet'}
            </p>
          )}
          {s && (
            <div className="flex flex-wrap items-center gap-2">
              {s.perMinute > 0 ? (
                <button type="button" onClick={() => void issue()} disabled={busy} className="pro-buy rounded-md px-4 py-2 text-sm font-semibold disabled:opacity-60">
                  {busy ? 'Working…' : s.key ? 'Issue a new key' : 'Create my API key'}
                </button>
              ) : (
                <span className="text-sm text-muted">Hold 1,000,000 $OVHIVE (Hive Pro) to get a key.</span>
              )}
              {s.key && (
                <button type="button" onClick={() => void revoke()} disabled={busy} className="rounded-md border border-ink/[0.12] px-3 py-2 text-xs hover:bg-ink/[0.05] disabled:opacity-60">Revoke</button>
              )}
              {s.perMinute > 0 && <span className="font-mono text-xs text-muted">{s.perMinute} requests / minute</span>}
            </div>
          )}
          {err && <p className="text-xs text-[#ff5d6c]">{err}</p>}
        </div>
      )}
    </section>
  );
}

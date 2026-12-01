// Overmind on X and Telegram Web: next to every Robinhood Chain token contract in a post or a message, a small badge
// with the hive score (what the chain's most profitable wallets are doing with it) and the risk level. Point at it
// for the full read and the AI Council's vote. Only contract addresses already on the page are read; nothing about
// you is sent or stored. Addresses Overmind doesn't index (wallets, other chains) get no badge.
(() => {
  const ADDR = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;
  const SKIP = 'input, textarea, [contenteditable="true"], script, style, overmind-social, .om-badge';
  const seen = new WeakSet();
  const pending = new Map(); // address -> [anchor nodes waiting for a badge]
  const known = new Map(); // address -> peek result (or null)
  let flushTimer = null;

  const ask = (msg) => new Promise((resolve) => {
    try { chrome.runtime.sendMessage(msg, (r) => resolve(chrome.runtime.lastError || !r ? { ok: false } : r)); } catch { resolve({ ok: false }); }
  });
  const esc = (t) => String(t ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);
  const money = (n) => (n == null ? '–' : n >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `$${(n / 1e3).toFixed(1)}K` : `$${Math.round(n)}`);
  const col = (s) => (s == null ? '#9a9aa6' : s >= 20 ? '#3ddc97' : s > -20 ? '#c9c9d2' : '#ff5d6c');
  const RISK = { low: ['Low risk', '#3ddc97'], medium: ['Medium risk', '#ffb547'], high: ['High risk', '#ff5d6c'] };
  const verdict = (s) => (s == null ? 'Not enough smart money yet' : s >= 60 ? 'Smart money is buying' : s >= 20 ? 'Leaning in' : s > -20 ? 'Split' : s > -60 ? 'Leaning out' : 'Smart money is selling');
  const icon = (k) => chrome.runtime.getURL(`agents/${k}.svg`);

  // ---------- finding addresses ----------
  function scan(root) {
    if (!root || root.nodeType !== 1 || root.closest?.(SKIP)) return;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.nodeValue && n.nodeValue.includes('0x') && !seen.has(n) && !n.parentElement?.closest(SKIP) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT),
    });
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      seen.add(n);
      const found = [...new Set((n.nodeValue.match(ADDR) ?? []).map((a) => a.toLowerCase()))];
      for (const a of found) queue(a, n);
    }
    // links whose text is shortened but whose href holds the contract (pons, dexscreener, explorers)
    for (const l of root.querySelectorAll?.('a[href*="0x"]') ?? []) {
      if (seen.has(l) || l.closest(SKIP)) continue;
      seen.add(l);
      const m = (l.getAttribute('href') ?? '').match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/);
      if (m) queue(m[0].toLowerCase(), l);
    }
  }
  function queue(a, node) {
    if (known.has(a)) { if (known.get(a)) place(node, known.get(a)); return; }
    if (!pending.has(a)) pending.set(a, []);
    pending.get(a).push(node);
    clearTimeout(flushTimer);
    flushTimer = setTimeout(flush, 400);
  }
  async function flush() {
    const batch = [...pending.keys()].slice(0, 12);
    if (!batch.length) return;
    const r = await ask({ type: 'peek', addresses: batch });
    for (const a of batch) {
      const nodes = pending.get(a) ?? [];
      pending.delete(a);
      const v = r.ok ? r.tokens?.[a] ?? null : undefined;
      if (v === undefined) continue; // not reachable: try again on the next scan
      known.set(a, v);
      if (v) for (const n of nodes) place(n, v);
    }
    if (pending.size) flushTimer = setTimeout(flush, 400);
  }

  // ---------- the badge ----------
  function place(node, t) {
    if (!node.isConnected) return;
    const after = node.nodeType === 3 ? node : node;
    const next = after.nextSibling;
    if (next?.classList?.contains('om-badge') && next.dataset.token === t.token) return;
    const b = document.createElement('span');
    b.className = 'om-badge';
    b.dataset.token = t.token;
    const c = col(t.score), [, rc] = RISK[t.risk] ?? ['', '#9a9aa6'];
    b.textContent = `🧠 ${t.score == null ? '—' : `${t.score > 0 ? '+' : ''}${t.score}`}`;
    b.style.cssText = `display:inline-flex;align-items:center;gap:4px;margin:0 3px;padding:0 6px;height:18px;border-radius:9px;vertical-align:1px;cursor:pointer;
      font:700 11px/18px ui-monospace,Menlo,monospace;white-space:nowrap;color:${c};background:${c}1f;border:1px solid ${c}55;text-decoration:none`;
    const dot = document.createElement('i');
    dot.style.cssText = `display:inline-block;width:6px;height:6px;border-radius:50%;background:${rc}`;
    b.appendChild(dot);
    b.title = '';
    b.addEventListener('mouseenter', () => show(b, t));
    b.addEventListener('mouseleave', () => hideSoon());
    b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); window.open(`https://overmind.ink/token/${t.token}?ref=extension-social`, '_blank', 'noopener'); });
    after.parentNode?.insertBefore(b, next);
  }

  // ---------- the hover card ----------
  let host, root, hideTimer = null, showing = null, council = new Map();
  const CSS = `
    :host { all: initial; }
    .c { position: fixed; z-index: 2147483000; width: 286px; box-sizing: border-box; font: 13px/1.4 Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #ececf1; background: rgba(12,12,16,.97); border: 1px solid rgba(255,255,255,.12); border-radius: 14px; box-shadow: 0 18px 50px rgba(0,0,0,.55); padding: 11px 12px; }
    .top { display: flex; align-items: center; gap: 8px; } .logo { width: 20px; height: 20px; border-radius: 50%; background: #e6e5e0; display: grid; place-items: center; flex: none; }
    .sym { font-weight: 800; font-size: 15px; } .m { margin-left: auto; font: 600 11px ui-monospace, Menlo, monospace; color: rgba(236,236,241,.6); }
    .score { margin-top: 8px; display: flex; align-items: baseline; gap: 8px; } .score b { font: 800 24px/1 ui-monospace, Menlo, monospace; } .score span { font-weight: 600; }
    .sub { margin-top: 4px; font-size: 12px; color: rgba(236,236,241,.65); }
    .risk { margin-top: 8px; display: flex; align-items: center; gap: 6px; font-size: 12px; } .risk i { width: 7px; height: 7px; border-radius: 50%; flex: none; } .risk b { white-space: nowrap; }
    .rv { margin-top: 3px; font-size: 11.5px; color: rgba(236,236,241,.6); }
    .seats { margin-top: 8px; display: grid; gap: 5px; } .seat { display: flex; gap: 7px; align-items: flex-start; font-size: 11.5px; line-height: 1.35; color: rgba(236,236,241,.85); }
    .seat img { width: 15px; height: 15px; flex: none; margin-top: 1px; } .st { font: 700 9.5px ui-monospace, Menlo, monospace; padding: 1px 5px; border-radius: 4px; margin-left: 2px; }
    .row { display: flex; gap: 6px; margin-top: 10px; } .btn { flex: 1; border: 0; border-radius: 8px; padding: 7px 0; font: 600 11.5px Inter, system-ui, sans-serif; cursor: pointer; text-align: center; text-decoration: none; }
    .b1 { background: #ececf1; color: #0b0b0f; } .b2 { background: rgba(255,255,255,.08); color: #ececf1; }
    .foot { margin-top: 8px; font-size: 10px; color: rgba(236,236,241,.45); }
  `;
  const LOGO = `<svg width="14" height="14" viewBox="0 0 100 100"><circle cx="50" cy="50" r="40" fill="none" stroke="#1c1c1e" stroke-width="10"/><circle cx="50" cy="50" r="20" fill="none" stroke="#1c1c1e" stroke-width="10"/><circle cx="50" cy="50" r="7" fill="#1c1c1e"/></svg>`;
  const TONE = { bullish: ['#3ddc97', 'BULL'], bearish: ['#ff5d6c', 'BEAR'], neutral: ['#9a9aa6', '—'] };
  function mount() {
    if (host?.isConnected) return;
    host = document.createElement('overmind-social');
    root = host.attachShadow({ mode: 'closed' });
    document.documentElement.appendChild(host);
  }
  function hideSoon() { clearTimeout(hideTimer); hideTimer = setTimeout(() => { if (root) root.innerHTML = ''; showing = null; }, 250); }
  function show(badge, t) {
    clearTimeout(hideTimer);
    mount();
    showing = t.token;
    const r = badge.getBoundingClientRect();
    const k = council.get(t.token);
    const [rl, rc] = RISK[t.risk] ?? ['Not checked', '#9a9aa6'];
    const seats = k?.seats?.length
      ? `<div class="seats">${k.seats.map((s) => { const [c, w] = TONE[s.stance] ?? TONE.neutral; return `<div class="seat"><img src="${icon(s.key)}" alt=""><span><b>${esc(s.name.replace('The ', ''))}</b><span class="st" style="color:${c};background:${c}22">${w}</span> ${esc(s.line)}</span></div>`; }).join('')}</div>
         <div class="sub">AI Council: <b style="color:${k.verdict === 'bullish' ? '#3ddc97' : k.verdict === 'bearish' ? '#ff5d6c' : '#c9c9d2'}">${k.verdict === 'split' ? `split ${k.bullish}–${k.bearish}` : `${Math.max(k.bullish, k.bearish)}–${Math.min(k.bullish, k.bearish)} ${k.verdict}`}</b></div>`
      : '';
    root.innerHTML = `<style>${CSS}</style><div class="c">
      <div class="top"><span class="logo">${LOGO}</span><span class="sym">$${esc(t.symbol)}</span><span class="m">${money(t.mcap)} mcap</span></div>
      <div class="score"><b style="color:${col(t.score)}">${t.score == null ? '—' : `${t.score > 0 ? '+' : ''}${t.score}`}</b><span style="color:${col(t.score)}">${verdict(t.score)}</span></div>
      <div class="sub">${t.buyers} smart wallet${t.buyers === 1 ? '' : 's'} buying · ${t.sellers} selling (24h)</div>
      <div class="risk"><i style="background:${rc}"></i><b>${rl}</b></div>${t.verdict ? `<div class="rv">${esc(String(t.verdict).replace(/^(Low|Medium|High) risk:?\s*/i, '').slice(0, 90))}</div>` : ''}
      ${seats}
      <div class="row">${k?.seats?.length ? '' : `<button class="btn b2" data-council>${k?.loading ? 'The council meets…' : 'AI Council'}</button>`}<a class="btn b1" href="https://overmind.ink/token/${t.token}?ref=extension-social" target="_blank" rel="noopener">Open on Overmind</a></div>
      <div class="foot">Overmind reads public on-chain data. Not financial advice.</div></div>`;
    const card = root.querySelector('.c');
    const h = card.offsetHeight || 220;
    card.style.left = Math.min(innerWidth - 296, Math.max(8, r.left)) + 'px';
    card.style.top = (r.bottom + h + 12 > innerHeight ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
    card.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    card.addEventListener('mouseleave', hideSoon);
    const btn = root.querySelector('[data-council]');
    if (btn) btn.onclick = async () => {
      council.set(t.token, { loading: true }); show(badge, t);
      const res = await ask({ type: 'council', token: t.token });
      council.set(t.token, res.ok ? res : null);
      if (showing === t.token) show(badge, t);
    };
  }

  // ---------- watching the page ----------
  scan(document.body);
  new MutationObserver((muts) => {
    for (const m of muts) for (const n of m.addedNodes) { if (n.nodeType === 1) scan(n); else if (n.nodeType === 3 && n.parentElement) scan(n.parentElement); }
  }).observe(document.body, { childList: true, subtree: true, characterData: false });
  setInterval(() => scan(document.body), 4000);
})();

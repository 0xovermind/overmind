# Overmind browser extension

Shows what the ~300 most profitable wallets on Robinhood Chain are doing with a token, live: on its Pons and DexScreener page, and next to its contract address on X and in Telegram Web. [Chrome Web Store](https://chromewebstore.google.com/detail/overmind-smart-money-on-e/jdijcdjkehekjgpbhpdmlhilbiglffhk).

What's new in 0.7:
- **X and Telegram Web:** a badge next to every Robinhood Chain token contract in posts and messages (hive score and risk). Point at it for the full read and the AI Council's vote.
- **AI Council:** five agents read the token and vote, in the card (Council tab) and the toolbar window.
- **Smart money buying now:** 1h / 6h / 24h trending on the toolbar window's Home.
- **Alerts:** watch a token (★ in the card or the Token screen) and get a browser notification when smart money flips on it. With a Data API key from overmind.ink/pro: AI Council changes (Hive Pro) and tokens smart money just found (Queen).

- **Pons:** `ponsfamily.com/launchpad/<token>`
- **DexScreener:** `dexscreener.com/robinhood/<pair>` (the pair is resolved to its token through DexScreener's public API)
- **X and Telegram Web:** `x.com`, `twitter.com`, `web.telegram.org` (contract addresses in posts and messages)

The card refreshes every 30 seconds. Drag it by its header to move it; the position is remembered. Use `–` to shrink it to a small Overmind button.

## Install (developer mode)

1. Open `chrome://extensions` in Chrome, Edge or Brave.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick this folder.

## Privacy

The extension reads token and wallet addresses already on the page (and, on X and Telegram Web, only 0x… contract addresses in posts and messages). It calls two hosts: `api.overmind.ink` and `api.dexscreener.com` (pair to token). It sends nothing about you and has no analytics. It stores, on your device only: the card's position, the tokens you watch, whether alerts are on, their last reading, and your Data API key if you paste one (sent only to api.overmind.ink to check which alerts it unlocks). Full policy: https://overmind.ink/extension/privacy

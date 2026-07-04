# 🎯 Memecoin Sniper Bot

A fully-functional Solana memecoin sniper for **pump.fun** launches — real-time
detection, hard rug filters, momentum scoring, tiered profit-taking, and a
paper-trading mode that simulates fills against **live** market data.

> **Read [STRATEGY.md](./STRATEGY.md)** for the full trading logic and the
> reasoning behind every parameter.

## What it does

1. **Listens** to every new pump.fun token launch, every trade on watched tokens,
   and every bonding-curve graduation (migration) in real time via the free
   PumpPortal websocket.
2. **Filters** ruthlessly: mint/freeze authority, creator history & skin-in-game,
   holder concentration, socials/metadata, RugCheck report, dev-dump detection.
   Hard fails are never traded.
3. **Scores** survivors 0–100 by blending safety quality with live momentum
   (buys/min, unique buyers, buy/sell flow, curve progress).
4. **Enters** via three modes — momentum (default), migration (default),
   launch-snipe (opt-in) — sized at 1–2% of bankroll, max 3 concurrent.
5. **Exits** with a ladder: 50% off at +100%, 25% more at +200%, trailing stop on
   the runner, −35% hard stop, 15-min time stop, and instant emergency dumps on
   dev sells / whale dumps / liquidity drains.
6. **Protects** the bankroll: daily −6% circuit breaker halts trading for 12h;
   rugging creators are blacklisted forever.
7. **Journals** every trade to `data/journal.json`; `npm run report` prints win
   rate, PnL by mode and exit reason, and the last trades.

## Quick start (paper mode — safe, no wallet needed)

```bash
npm install
cp .env.example .env      # defaults are already paper-mode
npm start
```

You'll see live launches stream in, filters firing, and simulated positions
opening/closing against real market prices. Let it run, then:

> **Note:** PumpPortal's free tier covers the launch + migration streams. The
> per-token *trade* stream that powers MOMENTUM mode needs a free API key from
> [pumpportal.fun](https://pumpportal.fun) linked to a wallet holding ≥0.02 SOL
> (`PUMPPORTAL_API_KEY` in `.env`). Without one the bot still runs — momentum
> entries switch off and migration entries use recency-only gating.

```bash
npm run report
```

## Going live (only after paper mode convinces you)

1. Create a **dedicated hot wallet** and fund it with only what you can lose:
   ```bash
   npm run wallet        # generates wallet.json (gitignored)
   ```
2. Edit `.env`:
   ```env
   PAPER=false
   WALLET_KEYPAIR_PATH=./wallet.json
   RPC_URL=<your Helius/QuickNode endpoint>   # public RPC is too slow for live
   ```
3. Start small. Seriously.
   ```bash
   npm start
   ```

Live trades are built by PumpPortal's local-transaction API (`trade-local`),
**signed locally with your key** (the key never leaves your machine), and sent
through your own RPC with priority fees.

## Configuration

Everything is tunable via `.env` — see [.env.example](./.env.example) for the
full annotated list: risk per mode, entry thresholds, TP/SL ladder, safety
gates, circuit breaker.

## Architecture

```
src/
├── index.ts              CLI (start | report | wallet)
├── bot.ts                orchestrator: detection → safety → strategy → execution
├── config.ts             all knobs, env-driven, validated at boot
├── types.ts              shared contracts
├── detection/
│   ├── pumpportal.ts     websocket client (launches, trades, migrations), auto-reconnect
│   └── pricefeed.ts      per-token market state, velocity metrics, curve math
├── safety/
│   ├── index.ts          SafetyChecker — runs all checks, caches reports
│   ├── mintChecks.ts     mint/freeze authority via RPC
│   ├── holders.ts        top-holder concentration, whale detection
│   ├── creator.ts        skin-in-game, wallet balance, rug history registry
│   ├── metadata.ts       socials/image/name-blacklist
│   └── rugcheck.ts       rugcheck.xyz external report
├── strategy/
│   ├── scorer.ts         0–100 opportunity score
│   └── engine.ts         entry decisions + position sizing
├── positions/manager.ts  exit ladder, emergency exits, PnL legs
├── trading/
│   ├── executor.ts       live: PumpPortal trade-local → sign → send → confirm
│   └── paper.ts          honest fill simulation (curve impact, fees, adverse slippage)
├── stats.ts              trade journal + session stats + circuit breaker
└── wallet.ts             keypair load/generate
```

## ⚠️ Risk disclaimer

Memecoin trading is extremely high risk. Most tokens go to zero; bots do not
guarantee profit; live execution faces MEV and latency competition that paper
mode only approximates. This software is provided as-is for educational use —
trade only with money you can afford to lose completely, and never share or
commit your private key.

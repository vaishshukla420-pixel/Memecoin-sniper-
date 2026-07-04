# The Strategy — how this bot tries to make money

This document explains every trading decision the bot makes and *why*. The edge in
memecoin sniping is not finding winners — it's **not dying on the losers** and
**extracting the winners properly**. Roughly 95%+ of pump.fun launches go to zero;
the game is filtering hard, sizing small, and letting asymmetric exits do the work.

## 1. The funnel

```
every new pump.fun launch (thousands/day)
        │  watchlist + live trade stream
        ▼
HARD SAFETY GATES  ──✗──▶ dropped forever
        │ pass
        ▼
QUALITY SCORE 0–100 (safety × momentum blend)  ──< 65 ──▶ keep watching
        │ ≥ 65
        ▼
ENTRY MODE TRIGGERS (launch / momentum / migration)
        │
        ▼
POSITION (1–2% of bankroll)
        │
        ▼
EXIT LADDER (this is where the money is made)
```

## 2. Hard gates — never traded, no exceptions

| Gate | Why |
|---|---|
| Mint authority must be revoked | Dev can print infinite supply → instant rug |
| Freeze authority must be revoked | Dev can freeze your tokens → honeypot, you can never sell |
| Creator not a known rugger | Serial ruggers relaunch within hours; we blacklist on first observed rug |
| Creator hasn't sold | Dev dumping while you're evaluating = exit scam in progress |
| Name/symbol blacklist | "test", "presale", "airdrop" tokens are noise or bait |
| Socials present (configurable) | Zero-effort launches have near-zero survival rate |
| RugCheck "danger" risks | Free external scanner; catches honeypots + authority tricks |

## 3. Quality score (0–100)

Soft signals, weighted:

- **Holder distribution** — top-10 holders (excluding bonding curve) < 30% of supply.
  Concentrated supply = coordinated dump waiting to happen.
- **Creator skin-in-the-game** — dev initial buy between ~1% and 8% of supply.
  0% = no commitment; >8% = a single sell nukes the curve.
- **Creator wallet balance** — dust wallets (< 0.3 SOL) are disposable rug wallets.
- **Bundle detection** — many wallets buying in the creation block = sniper cartel
  that will dump on you in minutes.
- **RugCheck score** — external risk report, normalized.
- **Momentum** — buys/min, unique buyers, buy/sell volume ratio, net SOL flow,
  bonding-curve progress.

## 4. Entry modes

### MOMENTUM (default ON — the bread and butter)
Buy a token that is *already proving demand*, not a lottery ticket:
- bonding-curve progress between **10% and 60%** (early enough for upside,
  late enough that organic demand is proven; >60% risks buying the pre-migration top)
- ≥ **15 unique buyers**, ≥ **8 buys/minute**, buy/sell volume ratio ≥ **1.6**
- token at least 60s old (first-minute pumps are usually bundled bots)
- creator hasn't sold anything

### MIGRATION (default ON)
Tokens graduating off the bonding curve (≈$69k mcap) have survived the deadliest
phase, get a Raydium/PumpSwap pool, DEX-paid visibility, and a wave of
"graduation sniper" demand. Buy the fresh migration if flow is still net-positive.

### LAUNCH_SNIPE (default OFF — enable deliberately)
Buy within ~4s of creation, before momentum data exists. Highest variance mode:
filters are creator-quality only (skin-in-game %, wallet balance, socials,
history). Sized at half of momentum risk. Turn on only after paper stats
convince you.

## 5. Sizing & survival

- **1%** of bankroll per launch snipe, **2%** per momentum entry, **1.5%** per migration
- max **3 concurrent positions**
- **daily loss circuit breaker at −6%** of bankroll → bot halts for 12h.
  Tilt is for humans; the bot doesn't get to have it either.
- fee reserve is never touched

With 2% sizing you can take **50 consecutive full stop-losses** before losing a
third of the bankroll — and the exit ladder means winners pay for many losers.

## 6. The exit ladder (where doubling actually happens)

| Trigger | Action | Rationale |
|---|---|---|
| **+100%** (TP1) | sell 50% | Principal is off the table — everything after is house money |
| **+200%** (TP2) | sell 50% of remainder | Lock the double |
| Trailing stop −30% from peak (armed after TP1) | sell all | Let 10x runners run; give back at most 30% of the peak |
| **−35%** hard stop | sell all | The thesis is wrong; the next trade is cheaper than hope |
| 15 min with < +20% | sell all | Dead launches don't revive; capital has opportunity cost |
| **Dev sells** ≥50% of stack | sell all instantly | The insider left; you're the exit liquidity |
| Single sell ≥12% of curve SOL | sell all instantly | Whale dump front-run |
| Curve SOL −40% from its peak | sell all instantly | Liquidity drain = rug in progress |

Worked example on a 2% position that runs: 50% sold at 2x returns your full
principal; 25% more at 3x is +75% pure profit; the last 25% trailing from a 6x
peak exits ≈4.2x for another +105%. One such runner pays for ~5 stopped-out
losers. The math only works if the stop-loss discipline is *never* overridden.

## 7. Rug reaction pipeline

When a position exits via DEV_SELL or LIQUIDITY_DRAIN, the creator wallet goes on
a permanent blacklist (persisted to disk). Serial ruggers relaunch constantly —
each rug they pull makes the bot safer.

## 8. Paper first. Always.

`PAPER=true` (default) runs the full pipeline against **live** pump.fun data with
honest fill simulation (bonding-curve price impact, 1% pump.fun fee, priority fee,
random adverse slippage to simulate competing snipers). Run it for a few days,
read `npm run report`, and only flip live if the numbers convince you.

## Honest expectations

No bot guarantees profit. This strategy's edge decays as market regimes shift
(bull-market memecoin frenzies vs. dead weeks), and live execution adds latency
and MEV competition that paper mode only approximates. Trade only money you can
afford to lose completely.

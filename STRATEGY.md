# Strategy — BTC Ledger Keeper

Score is final BTC × (1 − worst drawdown), so this bot treats drawdown as a second
fee on every gain: it stays in BTC by default and only risks capital on a clear,
already-established uptrend of one altcoin against BTC.

## Entry

- Warm up for 16 candles (4 hours).
- For each asset (ETH, SOL, RAY, quoted in BTC) compute 16-candle momentum and
  EMA(8) vs EMA(24) of closes.
- Enter only when all hold: momentum above +0.3% over 4 hours, EMA(8) above EMA(24),
  and this asset's momentum is the strongest of the three.
- Size: 80% of total holdings, one position at a time. The remaining 20% in BTC
  dampens both drawdown and the score's drawdown multiplier.

## Exit

- Sell 100% when the close gives back 3% from the peak close since entry, or when
  16-candle momentum falls below −1.5%.
- After an exit, cool down 16 steps (4 hours) before any new entry.
- At most four entries in the window; no new entries after step 260 of 288, so a
  late entry cannot be forced into the closing sale before its trend can pay the
  0.3% fee twice.

## Qualifying trade

The competition requires at least one filled trade. If no buy has actually filled
by step 240 — including when trend orders were issued but rejected for a missing
fill candle (rejected orders return their entry slot and never count as trades) —
the bot buys 20% on the next line and sells it on the following line, the smallest
exposure that satisfies the bar. A pending order whose fill step passes with no
line from its asset expires as rejected, so a vanished asset cannot block the
fallback either.

## Mechanics

- Orders fill at the next candle's open; fills are inferred from timestamps (a next
  line exactly 15 minutes later means filled, a gap means rejected).
- While an order is pending, no other trade starts, so the bot's view of its
  position matches the ledger.
- Fully deterministic and causal: only candles already received are used, no
  randomness, clock, network, or files. Parameters are round, principled values
  (4-hour momentum, 3% trailing give-back), not fitted to the practice window.

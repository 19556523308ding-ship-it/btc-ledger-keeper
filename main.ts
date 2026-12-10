// BTC Ledger Keeper — a causal, drawdown-aware trend bot for make.fun's btc-ledger/v1.
//
// Protocol: one JSON candle line in on stdin (ETH, SOL, RAY quoted in BTC, 15-minute
// steps), exactly one JSON decision line out per candle, nothing else on either stream.
//   in : {"asset":"ETH","t":<close ms>,"open":"…","high":"…","low":"…","close":"…","volume":"0"}
//   out: {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}
//
// Strategy (see STRATEGY.md): stay in BTC until one asset shows a clear 4-hour uptrend
// against BTC (16-candle momentum above +0.3%, fast EMA above slow EMA, and the strongest
// momentum of the three). Then hold that single asset at 80% of holdings and ride it,
// exiting on a 3% give-back from the peak close or when 4-hour momentum falls below
// -1.5%. At most four entries, a 16-step cooldown after each exit, no new entries late
// in the window. If no trend ever qualifies, one small 20% round trip late in the window
// satisfies the competition's at-least-one-trade bar at minimal risk.
//
// Orders fill at the next candle's open. The bot infers fills from candle timestamps:
// an order decided at t filled when that asset's next line closes at t + 15 minutes;
// a later line means the asset had no candle at the next step and the order was
// rejected. While an order is pending the bot starts no other trade, so its picture of
// the position can never diverge from the ledger by more than that one order.
//
// Deterministic: no randomness, no clock, no network, no files. Prices are pBTC integer
// strings; ratios use float64, which is exact enough for momentum and EMA comparisons
// (values are ~1e10, far below 2^53).

const STEP_MS = 15 * 60_000;
const MOM_N = 16; // 4 hours of 15-minute candles
const MOM_MIN = 0.003; // +0.3% over 4h to enter
const EXIT_MOM = -0.015; // -1.5% over 4h to exit
const TRAIL = 0.03; // 3% give-back from peak close to exit
const SIZE_PCT = 80;
const MAX_ENTRIES = 4;
const COOLDOWN_STEPS = 16;
const LAST_ENTRY_STEP = 260;
const FALLBACK_STEP = 240;
const FALLBACK_PCT = 20;

interface AssetState {
  closes: number[];
  emaFast: number;
  emaSlow: number;
  lastT: number;
}

interface Pending {
  asset: string;
  side: 'buy' | 'sell';
  t: number;
  fallback: boolean;
}

const assets = new Map<string, AssetState>();
let firstT: number | null = null;
let heldAsset: string | null = null;
let peakClose = 0;
let pending: Pending | null = null;
let entries = 0;
let filledBuys = 0; // completed trades; the qualifying-trade fallback keys off this, not orders issued
let cooldownUntilStep = -1;
let fallbackDone = false;

function emaStep(prev: number, value: number, period: number): number {
  const k = 2 / (period + 1);
  return prev === 0 ? value : value * k + prev * (1 - k);
}

function momentum(st: AssetState): number | null {
  const n = st.closes.length;
  if (n <= MOM_N) return null;
  return st.closes[n - 1] / st.closes[n - 1 - MOM_N] - 1;
}

const HOLD = { action: 'hold' } as const;

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(close)) {
    return HOLD;
  }
  const tNum = t as number;
  const price = Number(BigInt(close)) / 1e12;
  if (!(price > 0)) return HOLD;
  if (firstT === null) firstT = tNum;
  const step = Math.round((tNum - firstT) / STEP_MS);

  let st = assets.get(asset);
  if (st === undefined) {
    st = { closes: [], emaFast: 0, emaSlow: 0, lastT: 0 };
    assets.set(asset, st);
  }
  st.closes.push(price);
  if (st.closes.length > 64) st.closes.shift();
  st.emaFast = emaStep(st.emaFast, price, 8);
  st.emaSlow = emaStep(st.emaSlow, price, 24);
  st.lastT = tNum;

  // Expire a pending order whose fill step has passed with no line from its asset:
  // other assets advancing beyond t + STEP proves the fill candle never existed.
  if (pending !== null && pending.asset !== asset && tNum > pending.t + STEP_MS) {
    if (pending.side === 'buy') {
      heldAsset = null;
      entries = Math.max(0, entries - 1); // rejected orders do not consume the entry budget
      if (pending.fallback) fallbackDone = false;
      cooldownUntilStep = Math.max(cooldownUntilStep, step + 4);
    }
    // A rejected sell leaves heldAsset untouched; the exit logic retries it.
    pending = null;
  }

  // Resolve a pending order on this asset: filled iff this is the very next step.
  if (pending !== null && pending.asset === asset) {
    const filled = tNum === pending.t + STEP_MS;
    if (filled && pending.side === 'buy') {
      filledBuys += 1;
      heldAsset = asset;
      peakClose = price;
      if (pending.fallback) {
        // Close the qualifying round trip immediately.
        pending = { asset, side: 'sell', t: tNum, fallback: true };
        heldAsset = null;
        fallbackDone = true;
        return { action: 'sell', pct: 100 };
      }
    } else if (filled && pending.side === 'sell') {
      heldAsset = null;
      peakClose = 0;
    } else if (!filled && pending.side === 'buy') {
      // Rejected (no candle at the fill step): we are flat; allow a retry after cooldown.
      // Any rejected buy (trend or fallback) returns its entry slot, and filledBuys
      // stays 0, so the qualifying-trade fallback can still fire later.
      heldAsset = null;
      cooldownUntilStep = step + 4;
      entries = Math.max(0, entries - 1);
      if (pending.fallback) fallbackDone = false;
    }
    pending = null;
  }

  // Holding: only the held asset's line can exit.
  if (heldAsset !== null) {
    if (asset !== heldAsset || pending !== null) return HOLD;
    peakClose = Math.max(peakClose, price);
    const mom = momentum(st);
    if (price < peakClose * (1 - TRAIL) || (mom !== null && mom < EXIT_MOM)) {
      pending = { asset, side: 'sell', t: tNum, fallback: false };
      cooldownUntilStep = step + COOLDOWN_STEPS;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Flat, but an order is still in flight: start nothing else.
  if (pending !== null) return HOLD;

  // Qualifying-trade fallback: no buy has actually filled yet (issued-but-rejected
  // trend orders must not suppress this).
  if (filledBuys === 0 && !fallbackDone && step >= FALLBACK_STEP) {
    entries += 1;
    pending = { asset, side: 'buy', t: tNum, fallback: true };
    return { action: 'buy', pct: FALLBACK_PCT };
  }

  if (step < MOM_N || step > LAST_ENTRY_STEP || step < cooldownUntilStep || entries >= MAX_ENTRIES) {
    return HOLD;
  }
  const mom = momentum(st);
  if (mom === null || mom <= MOM_MIN) return HOLD;
  if (st.emaFast <= st.emaSlow) return HOLD;
  // Enter only the strongest asset of the three (latest close each).
  for (const [name, other] of assets) {
    if (name === asset) continue;
    const otherMom = momentum(other);
    if (otherMom !== null && otherMom > mom) return HOLD;
  }
  entries += 1;
  pending = { asset, side: 'buy', t: tNum, fallback: false };
  return { action: 'buy', pct: SIZE_PCT };
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}

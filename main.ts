// BTC trend bot for make.fun btc-race-24h-20261201-1800.
//
// Strategy (written from scratch for this competition):
//   Slow trend-following on 1-minute cbBTC closes. Two exponential moving
//   averages — fast (60 bars) and slow (240 bars) — decide the regime.
//   The bot is long only when the fast average sits clearly above the slow
//   one, and flat otherwise. "Clearly" means a 20 bps band on both sides,
//   so the bot does not churn on every small crossing: it enters only when
//   fast > slow * 1.0020 and exits only when fast < slow * 0.9980. In the
//   dev window that band cuts the trade count to a single round trip while
//   keeping the position through the sustained rise, and in a falling
//   market the same rule gets the bot flat early instead of riding the
//   decline down (verified on the dev window mirrored).
//
//   Why slow? A full-size round trip pays roughly 30-40 bps in fee (4 bps
//   each way), modelled slippage (2 bps each way) and pool impact against
//   ~$1M of depth. A fast signal that trades dozens of times pays that
//   cost dozens of times and loses even in a rising market. This bot pays
//   it at most a few times per day.
//
//   Position: the whole cash on entry, the whole position on exit. No
//   leverage, no shorts (the replay is long-only anyway). Every order
//   carries max_slippage_bps 100, far above the ~15 bps a full-size fill
//   normally moves, so a fill is rejected only on a genuine gap.
//
//   Determinism: the bot is a pure function of the closes it has been
//   sent. No clock, no environment, no randomness. The EMAs are seeded
//   with the first close seen. Whether the bot holds is read from the
//   account the harness sends each batch, never assumed from its own
//   earlier orders, so a rejected order simply retries on the next bar.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const FAST_PERIOD = 60;
const SLOW_PERIOD = 240;
// Entry/exit band in basis points: fast must clear slow by this much.
const BAND_BPS = 20;
// Slippage cap per order, in basis points.
const MAX_SLIPPAGE_BPS = 100;

/** An exponential moving average over closes, seeded with the first value. */
class Ema {
  readonly alpha: number;
  value: number | null = null;

  constructor(period: number) {
    this.alpha = 2 / (period + 1);
  }

  update(close: number): number {
    if (this.value === null) {
      this.value = close;
    } else {
      this.value = this.alpha * close + (1 - this.alpha) * this.value;
    }
    return this.value;
  }
}

/** The trend signal from the two averages: 'long' to be in, 'flat' to be out, 'hold' to stay as-is inside the band. */
function signal(fast: number, slow: number): 'long' | 'flat' | 'hold' {
  const band = BAND_BPS / 10_000;
  if (fast > slow * (1 + band)) return 'long';
  if (fast < slow * (1 - band)) return 'flat';
  return 'hold';
}

const fastEma = new Ema(FAST_PERIOD);
const slowEma = new Ema(SLOW_PERIOD);

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Find this batch's bar for our symbol. A batch with no bar for it
    // (a gap minute) carries no new information: hold still, order nothing.
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    // During a warm-up the bars are real history but orders are rejected,
    // so feed the averages and stay out.
    const close = Number(bar.c);
    const fast = fastEma.update(close);
    const slow = slowEma.update(close);
    if (state.warmingUp) return [];

    const held = state.positions.get(SYMBOL);
    const holding = held !== undefined && held.qty > 0n;
    const want = signal(fast, slow);

    if (!holding && want === 'long') {
      // Buy with all the cash. The harness caps the position at 100% of
      // equity and the shim refuses an over-cash order, so this is safe.
      const cash = state.cash;
      if (cash <= 0n) return [];
      return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: cash, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    if (holding && want === 'flat') {
      // Sell the whole position. Emptying the position is exempt from the
      // minimum-notional rule, so any size sells.
      return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  },
});

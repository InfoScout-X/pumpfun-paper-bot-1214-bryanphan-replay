// Quiet-launch paper scalper for the pump.fun replay (agent-fun/replay/v2).
// Paper SOL only: this code never touches a wallet, a chain, or a network.
//
// Reasoning, from replaying the dev window before writing this:
//
// - Fees set the bar. The bonding-curve fee is roughly 1.25% per side, the
//   house caps a reply's buys at 1% of a coin's real SOL reserve, and each
//   order pays a fixed transaction fee. On a fresh coin the cap forces a
//   tiny first buy, so friction is several percent of stake. Any entry
//   style that pays that friction often, or after the price has moved,
//   starts underwater.
// - Chasing strength lost: coins bought after many buyers arrived and the
//   price had run up gave the move back. Buying dips after a dump also
//   lost: the dump usually continued. The entries that lost least were
//   quiet launches - price still near the launch price, a few independent
//   buyers already in, creator's own buy modest and still held, little
//   sell volume. This bot only buys that shape, in three quality tiers.
// - Exits respect the payoff shape: most trades lose a little, a few win
//   a lot. So the stop-loss sits beyond the fee noise, the take-profit is
//   wide, and a trailing stop protects a trade that has already run.
// - The guardrail (a 0.01 SOL round trip on 20+ coins in the 6-hour final
//   window, net PnL above holding cash) needs more coins than the strict
//   tier alone finds. Entry tiers therefore unlock by pacing: strict
//   while on pace for 26 coins in the window, relaxed only when behind.
//   Stake size and exits never relax, so guardrail coins stay cheap.
// - Rejected buys are free, so a buy refused by the slippage guard is
//   retried while the coin still qualifies (three attempts at most).
//   Adds top a position up toward its target as other buyers grow the
//   reserve and with it the 1% cap, while price stays near launch.
//
// Deterministic by construction: no clock, no randomness, no I/O. Block
// time is read from the events, so both grading runs agree byte for byte.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------- tiers

interface EntryTier {
  /** Oldest coin age, in slots since creation, this tier may buy. */
  maxAgeSlots: number;
  /** Real SOL reserve window: deep enough to exit, not already large. */
  minRealLamports: bigint;
  maxRealLamports: bigint;
  /** Creator's cumulative buys may not exceed this. */
  maxCreatorBuyLamports: bigint;
  /** Distinct non-creator buyers required at entry. */
  minBuyers: number;
  maxBuyers: number;
  /** Price may be at most this far above the launch price. */
  maxRunup: number;
  /** Sell volume may be at most this share of all volume so far. */
  maxSellShare: number;
}

const ENTRY_TIERS: EntryTier[] = [
  {
    // Strict tier: the quiet-launch shape that replayed best.
    maxAgeSlots: 20,
    minRealLamports: 600_000_000n, // 0.65 SOL
    maxRealLamports: 25_000_000_000n, // 25 SOL
    maxCreatorBuyLamports: 500_000_000n, // 0.45 SOL
    minBuyers: 2,
    maxBuyers: 5,
    maxRunup: 0.10,
    maxSellShare: 0.25,
  },
  {
    // First relaxation, unlocked when pacing slips: one buyer suffices.
    maxAgeSlots: 20,
    minRealLamports: 600_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 500_000_000n,
    minBuyers: 1,
    maxBuyers: 5,
    maxRunup: 0.11,
    maxSellShare: 0.32,
  },
  {
    // Guardrail filler: still no creator sale, still near launch price.
    maxAgeSlots: 28,
    minRealLamports: 450_000_000n,
    maxRealLamports: 25_000_000_000n,
    maxCreatorBuyLamports: 900_000_000n,
    minBuyers: 0,
    maxBuyers: 6,
    maxRunup: 0.14,
    maxSellShare: 0.45,
  },
];

// ------------------------------------------------------------- stake / adds

/** Total lamports aimed at per coin, first buy plus adds. */
const TARGET_STAKE = 20_000_000n; // 0.02 SOL
/** First buys below this are skipped; the round trip must clear 0.01 SOL. */
const MIN_FIRST_BUY = 8_000_000n; // 0.008 SOL
/** Adds below this do not earn back their transaction fee. */
const MIN_ADD = 5_000_000n; // 0.005 SOL
const ADD_MAX_AGE_SLOTS = 24;
const ADD_MAX_RUNUP = 0.11;
const ADD_COOLDOWN_SLOTS = 3;
const MAX_FIRST_ATTEMPTS = 3;
const BUY_SLIPPAGE_BPS = 300;
const SELL_SLIPPAGE_BPS = 1_000;

// -------------------------------------------------------------------- exits
// Measured on estimated sell proceeds versus cost, fees included in cost.

const TAKE_PROFIT_RATIO = 0.4;
const STOP_LOSS_RATIO = 0.1;
const TRAIL_ARM_RATIO = 0.2;
const TRAIL_GIVEBACK_RATIO = 0.1;
const MAX_HOLD_SLOTS = 120;
const STALE_SLOTS = 110;

// ------------------------------------------------------------------- pacing

const PACE_TARGET_COINS = 26;
const PACE_WINDOW_SECONDS = 21_600; // the 6-hour final window
const PACE_RELAX_BEHIND = 2;
const PACE_RELAX_FULL_BEHIND = 5;

// -------------------------------------------------------------------- state

interface CoinWatch {
  mint: Pubkey;
  creator: Pubkey;
  createSlot: number;
  launchQuote: bigint;
  launchToken: bigint;
  creatorBuyLamports: bigint;
  creatorSold: boolean;
  buyers: Set<Pubkey>;
  buyVolume: bigint;
  sellVolume: bigint;
  lastTradeSlot: number;
  complete: boolean;
  firstAttempts: number;
}

interface OpenTrade {
  mint: Pubkey;
  firstDecidedSlot: number;
  lastBuySlot: number;
  spentSent: bigint;
  pendingBuys: number;
  pendingBuyStakes: Map<string, bigint>;
  peakRatio: number;
  sellSent: boolean;
}

// ------------------------------------------------------------------ helpers

function spot(virtualQuote: bigint, virtualToken: bigint): number {
  return virtualToken === 0n ? 0 : Number(virtualQuote) / Number(virtualToken);
}

/**
 * SOL a sale of `tokens` would return before the curve fee, from the
 * constant-product reserves. Impact-adjusted, so exit thresholds stay
 * honest on thin curves where our own sale moves the price.
 */
function saleProceeds(virtualQuote: bigint, virtualToken: bigint, tokens: bigint): number {
  const vq = Number(virtualQuote) / Number(LAMPORTS_PER_SOL);
  const vt = Number(virtualToken);
  const tk = Number(tokens);
  if (vt <= 0 || tk <= 0) return 0;
  return (vq * tk) / (vt + tk);
}

function runup(watch: CoinWatch, virtualQuote: bigint, virtualToken: bigint): number {
  const launch = spot(watch.launchQuote, watch.launchToken);
  if (launch <= 0) return Number.POSITIVE_INFINITY;
  return spot(virtualQuote, virtualToken) / launch - 1;
}

function sellShare(watch: CoinWatch): number {
  const total = watch.buyVolume + watch.sellVolume;
  return total === 0n ? 0 : Number(watch.sellVolume) / Number(total);
}

function smaller(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

// ----------------------------------------------------------------- strategy

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(): Strategy {
  const watches = new Map<Pubkey, CoinWatch>();
  const trades = new Map<Pubkey, OpenTrade>();
  let firstBlockTime: number | null = null;
  let nowBlockTime = 0;
  let coinsBought = 0;
  let orderSeq = 0;

  function paceDue(): number {
    if (firstBlockTime === null) return 0;
    const elapsed = Math.max(0, Math.min(PACE_WINDOW_SECONDS, nowBlockTime - firstBlockTime));
    return (PACE_TARGET_COINS * elapsed) / PACE_WINDOW_SECONDS;
  }

  function allowedTier(): number {
    const behind = paceDue() - coinsBought;
    if (behind >= PACE_RELAX_FULL_BEHIND) return ENTRY_TIERS.length - 1;
    if (behind >= PACE_RELAX_BEHIND) return 1;
    return 0;
  }

  /** Rejected/failed buys free the coin for a retry; filled sells close it. */
  function observeFills(batch: Batch): void {
    for (const fill of batch.fills) {
      const trade = trades.get(fill.mint);
      if (trade === undefined) continue;
      const sent = trade.pendingBuyStakes.get(fill.client_id);
      if (fill.side === 'buy' && sent !== undefined) {
        trade.pendingBuyStakes.delete(fill.client_id);
        trade.pendingBuys -= 1;
        if (fill.status !== 'filled') {
          trade.spentSent -= sent;
          if (trade.spentSent <= 0n) {
            coinsBought = Math.max(0, coinsBought - 1);
            trades.delete(fill.mint);
          }
        }
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        trades.delete(fill.mint);
        watches.delete(fill.mint);
      }
    }
  }

  function observeEvents(batch: Batch): void {
    for (const event of batch.events) {
      if (event.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = event.block_time;
        if (event.block_time > nowBlockTime) nowBlockTime = event.block_time;
      }
      if (event.event === 'CreateEvent') {
        watches.set(event.mint, {
          mint: event.mint,
          creator: event.creator,
          createSlot: event.slot,
          launchQuote: BigInt(event.virtual_quote_reserves),
          launchToken: BigInt(event.virtual_token_reserves),
          creatorBuyLamports: 0n,
          creatorSold: false,
          buyers: new Set<Pubkey>(),
          buyVolume: 0n,
          sellVolume: 0n,
          lastTradeSlot: event.slot,
          complete: false,
          firstAttempts: 0,
        });
      } else if (event.event === 'TradeEvent') {
        const watch = watches.get(event.mint);
        if (watch === undefined) continue;
        const amount = BigInt(event.quote_amount);
        watch.lastTradeSlot = event.slot;
        if (event.is_buy) {
          watch.buyVolume += amount;
          if (event.user === watch.creator) watch.creatorBuyLamports += amount;
          else watch.buyers.add(event.user);
        } else {
          watch.sellVolume += amount;
          if (event.user === watch.creator) watch.creatorSold = true;
        }
      } else {
        const watch = watches.get(event.mint);
        if (watch !== undefined) watch.complete = true;
      }
    }
  }

  function prune(slot: number): void {
    const oldest = ENTRY_TIERS[ENTRY_TIERS.length - 1].maxAgeSlots;
    for (const [mint, watch] of watches) {
      if ((slot - watch.createSlot > oldest || watch.complete) && !trades.has(mint)) {
        watches.delete(mint);
      }
    }
  }

  function passesTier(state: BotState, watch: CoinWatch, tier: EntryTier): boolean {
    if (watch.complete || watch.creatorSold) return false;
    if (watch.firstAttempts >= MAX_FIRST_ATTEMPTS) return false;
    if (trades.has(watch.mint)) return false;
    const curve = state.curves.get(watch.mint);
    if (curve === undefined || curve.complete) return false;
    const age = state.slot - watch.createSlot;
    if (age < 0 || age > tier.maxAgeSlots) return false;
    if (curve.real_quote_reserves < tier.minRealLamports) return false;
    if (curve.real_quote_reserves > tier.maxRealLamports) return false;
    if (watch.creatorBuyLamports > tier.maxCreatorBuyLamports) return false;
    if (watch.buyers.size < tier.minBuyers || watch.buyers.size > tier.maxBuyers) return false;
    if (sellShare(watch) > tier.maxSellShare) return false;
    return runup(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) <= tier.maxRunup;
  }

  /** Lamports to add to an open trade now, or 0n for no add. */
  function addAmount(state: BotState, trade: OpenTrade): bigint {
    if (trade.sellSent || trade.spentSent >= TARGET_STAKE) return 0n;
    if (state.slot - trade.lastBuySlot < ADD_COOLDOWN_SLOTS) return 0n;
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    if (watch === undefined || curve === undefined || curve.complete) return 0n;
    if (watch.creatorSold) return 0n;
    if (state.slot - watch.createSlot > ADD_MAX_AGE_SLOTS) return 0n;
    if (runup(watch, curve.virtual_quote_reserves, curve.virtual_token_reserves) > ADD_MAX_RUNUP) {
      return 0n;
    }
    const add = smaller(state.maxBuyLamports(trade.mint), TARGET_STAKE - trade.spentSent);
    return add >= MIN_ADD ? add : 0n;
  }

  function shouldExit(state: BotState, trade: OpenTrade): boolean {
    const watch = watches.get(trade.mint);
    const curve = state.curves.get(trade.mint);
    const holding = state.positions.get(trade.mint);
    if (curve === undefined || holding === undefined) return false;
    if (curve.complete) return false; // harness closes completed curves
    if (trade.pendingBuys > 0) return false; // let in-flight adds land
    if (watch !== undefined && watch.creatorSold) return true;
    if (state.slot - trade.firstDecidedSlot >= MAX_HOLD_SLOTS) return true;
    if (watch !== undefined && state.slot - watch.lastTradeSlot >= STALE_SLOTS) return true;
    const costSol = Number(holding.cost_lamports) / Number(LAMPORTS_PER_SOL);
    if (costSol <= 0) return false;
    const proceeds = saleProceeds(
      curve.virtual_quote_reserves,
      curve.virtual_token_reserves,
      holding.token_amount,
    );
    const ratio = proceeds / costSol - 1;
    if (ratio > trade.peakRatio) trade.peakRatio = ratio;
    if (ratio <= -STOP_LOSS_RATIO) return true;
    if (trade.peakRatio >= TRAIL_ARM_RATIO && ratio <= trade.peakRatio - TRAIL_GIVEBACK_RATIO) {
      return true;
    }
    return ratio >= TAKE_PROFIT_RATIO;
  }

  function sendBuy(orders: OrderInput[], trade: OpenTrade, stake: bigint, slot: number): void {
    orderSeq += 1;
    const clientId = `b${orderSeq}`;
    orders.push({
      side: 'buy',
      mint: trade.mint,
      quote_lamports: stake,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
      client_id: clientId,
    });
    trade.pendingBuyStakes.set(clientId, stake);
    trade.pendingBuys += 1;
    trade.spentSent += stake;
    trade.lastBuySlot = slot;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    observeFills(batch);
    observeEvents(batch);
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    let freeCash = state.freeCashLamports();
    const txFee = state.txFeeLamports();

    // Exits before entries: a slot freed now can be reused this batch,
    // and a late exit on a dumping coin is the expensive error.
    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      if (trade.sellSent) continue;
      const holding = state.positions.get(trade.mint);
      if (holding === undefined) continue;
      if (shouldExit(state, trade)) {
        orderSeq += 1;
        orders.push({
          side: 'sell',
          mint: trade.mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
          client_id: `s${orderSeq}`,
        });
        trade.sellSent = true;
      }
    }

    // Adds toward target stake on young, still-quiet positions.
    for (const trade of trades.values()) {
      if (orders.length >= maxOrders) break;
      const add = addAmount(state, trade);
      if (add === 0n || freeCash < add + txFee) continue;
      sendBuy(orders, trade, add, state.slot);
      freeCash -= add + txFee;
    }

    // New entries, strictest unlocked tier first, first-seen order.
    const tierLimit = allowedTier();
    let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
    for (let tierIndex = 0; tierIndex <= tierLimit; tierIndex += 1) {
      const tier = ENTRY_TIERS[tierIndex];
      for (const watch of watches.values()) {
        if (orders.length >= maxOrders || openSlots <= 0) break;
        if (!passesTier(state, watch, tier)) continue;
        const stake = smaller(state.maxBuyLamports(watch.mint), TARGET_STAKE);
        if (stake < MIN_FIRST_BUY) continue;
        if (freeCash < stake + txFee) continue;
        const trade: OpenTrade = {
          mint: watch.mint,
          firstDecidedSlot: state.slot,
          lastBuySlot: state.slot,
          spentSent: 0n,
          pendingBuys: 0,
          pendingBuyStakes: new Map<string, bigint>(),
          peakRatio: Number.NEGATIVE_INFINITY,
          sellSent: false,
        };
        trades.set(watch.mint, trade);
        watch.firstAttempts += 1;
        sendBuy(orders, trade, stake, state.slot);
        coinsBought += 1;
        freeCash -= stake + txFee;
        openSlots -= 1;
      }
    }

    prune(state.slot);
    return orders;
  }

  return { onBatch };
}

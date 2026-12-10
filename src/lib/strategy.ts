import { atr, ema, rsi, type Candle } from "./indicators";

export const SYMBOLS = ["BTC-USD", "ETH-USD"] as const;
export const STARTING_CASH = 10_000;
export const FEE_RATE = 0.001; // 0.1% per order
export const RISK_PER_TRADE = 0.01; // 1% of equity lost if stop-loss hits
export const MAX_POSITION_SHARE = 0.25; // notional cap per position
export const SL_ATR = 2; // initial stop distance
export const TRAIL_ATR = 3; // stop follows the best price at this distance, no fixed take-profit
export const MIN_GAP_ATR = 0.5; // |EMA20 - EMA50| must exceed this many ATR (filters ranges)
export const TREND_EMA = 200; // long only above it, short only below
export const CANDLE_MS = 4 * 3_600_000; // strategy timeframe: 4h candles

export type Side = "long" | "short";

export type Analysis = {
  ema20: number;
  ema50: number;
  rsi: number;
  atr: number;
  signal: Side | null; // EMA trend confirmed by RSI, EMA gap and EMA200 filters
};

// Analyse closed candles only (the in-progress candle would repaint the signal).
export function analyse(closed: Candle[]): Analysis | null {
  const closes = closed.map((c) => c.close);
  const last = closed.length - 1;
  const a = {
    ema20: ema(closes, 20)[last],
    ema50: ema(closes, 50)[last],
    rsi: rsi(closes, 14)[last],
    atr: atr(closed, 14)[last],
  };
  const trendEma = ema(closes, TREND_EMA)[last];
  if (!Number.isFinite(trendEma) || Object.values(a).some((v) => !Number.isFinite(v))) return null;

  const trend: Side = a.ema20 > a.ema50 ? "long" : "short";
  const price = closes[last];
  const strong = Math.abs(a.ema20 - a.ema50) >= MIN_GAP_ATR * a.atr;
  let signal: Side | null = null;
  if (strong && trend === "long" && a.rsi < 70 && price > trendEma) signal = "long";
  if (strong && trend === "short" && a.rsi > 30 && price < trendEma) signal = "short";
  return { ...a, signal };
}

export function stops(side: Side, entry: number, atrValue: number) {
  return { stopLoss: entry - (side === "long" ? 1 : -1) * SL_ATR * atrValue };
}

// Quantity risking RISK_PER_TRADE of equity at the stop, capped by notional share and cash.
export function positionSize(equity: number, cash: number, price: number, atrValue: number) {
  const byRisk = (equity * RISK_PER_TRADE) / (SL_ATR * atrValue);
  const byCap = (equity * MAX_POSITION_SHARE) / price;
  const byCash = cash / (price * (1 + FEE_RATE));
  return Math.max(0, Math.min(byRisk, byCap, byCash));
}

// Replays candles after entry. Stop-loss is checked first (conservative), then the optional
// take-profit; otherwise the stop ratchets toward price by `trail` (null = fixed stop).
export function findExit(
  side: Side,
  stopLoss: number,
  takeProfit: number | null,
  candles: Candle[],
  trail: number | null,
): { stopLoss: number; exit: { price: number; reason: "stop-loss" | "take-profit"; date: Date } | null } {
  let stop = stopLoss;
  for (const c of candles) {
    const slHit = side === "long" ? c.low <= stop : c.high >= stop;
    if (slHit) return { stopLoss: stop, exit: { price: stop, reason: "stop-loss", date: c.date } };
    const tpHit = takeProfit != null && (side === "long" ? c.high >= takeProfit : c.low <= takeProfit);
    if (tpHit) return { stopLoss: stop, exit: { price: takeProfit, reason: "take-profit", date: c.date } };
    if (trail != null) stop = side === "long" ? Math.max(stop, c.high - trail) : Math.min(stop, c.low + trail);
  }
  return { stopLoss: stop, exit: null };
}

// Gross P&L of a position at `price`, before fees.
export function grossPnl(side: Side, qty: number, entry: number, price: number) {
  return (side === "long" ? 1 : -1) * (price - entry) * qty;
}

// Backtest: compares strategy variants on Yahoo candles. Run: bun scripts/backtest.ts
import YahooFinance from "yahoo-finance2";
import { atr, ema, rsi, type Candle } from "../src/lib/indicators";
import { FEE_RATE, MAX_POSITION_SHARE, RISK_PER_TRADE, SYMBOLS } from "../src/lib/strategy";

const SLIPPAGE = 0.0005; // per side, paper trading ignores it but real markets do
const START = 5_000; // equity per symbol

type Params = {
  name: string;
  slAtr: number;
  tpAtr: number | null; // null = no take-profit
  trailAtr: number | null; // ratcheting stop distance, null = fixed stop
  trendExit: boolean;
  minGapAtr: number; // |EMA20-EMA50| must exceed this many ATR
  crossOnly: number; // 0 = any trend state, N = EMA cross must be within last N candles
  longFilterEma: number; // 0 = off; else long only above EMA(n), short only below
  cooldown: number; // candles to wait after a stop-loss
};

const BASE: Params = {
  name: "baseline",
  slAtr: 2, tpAtr: 3, trailAtr: null, trendExit: true,
  minGapAtr: 0, crossOnly: 0, longFilterEma: 0, cooldown: 0,
};

const VARIANTS: Params[] = [
  BASE,
  { ...BASE, name: "sans sortie tendance", trendExit: false },
  { ...BASE, name: "+ filtre écart 0.5 ATR", trendExit: false, minGapAtr: 0.5 },
  { ...BASE, name: "+ filtre EMA200", trendExit: false, minGapAtr: 0.5, longFilterEma: 200 },
  { ...BASE, name: "croisement récent (6)", trendExit: false, crossOnly: 6 },
  { ...BASE, name: "croisement + écart + EMA200", trendExit: false, crossOnly: 6, minGapAtr: 0.3, longFilterEma: 200 },
  { ...BASE, name: "trailing 3 ATR, sans TP", tpAtr: null, trailAtr: 3, trendExit: false, minGapAtr: 0.5, longFilterEma: 200 },
  { ...BASE, name: "trailing 3 + croisement + EMA200", tpAtr: null, trailAtr: 3, trendExit: false, crossOnly: 6, minGapAtr: 0.3, longFilterEma: 200, cooldown: 4 },
  { ...BASE, name: "SL 1.5 / TP 4.5 + filtres", slAtr: 1.5, tpAtr: 4.5, trendExit: false, crossOnly: 6, minGapAtr: 0.3, longFilterEma: 200, cooldown: 4 },
];

const yf = new YahooFinance({ suppressNotices: ["yahooSurvey"] });

async function load(symbol: string, interval: "15m" | "1h", days: number): Promise<Candle[]> {
  const res = await yf.chart(symbol, { period1: new Date(Date.now() - days * 86_400_000), interval });
  return res.quotes.flatMap((q) =>
    q.open != null && q.high != null && q.low != null && q.close != null
      ? [{ date: q.date, open: q.open, high: q.high, low: q.low, close: q.close }]
      : [],
  );
}

function aggregate(c: Candle[], n: number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i + n <= c.length; i += n) {
    const g = c.slice(i, i + n);
    out.push({
      date: g[0].date, open: g[0].open, close: g[n - 1].close,
      high: Math.max(...g.map((x) => x.high)), low: Math.min(...g.map((x) => x.low)),
    });
  }
  return out;
}

type Result = { trades: number; wins: number; pnl: number; fees: number; maxDD: number; endEquity: number };

function simulate(c: Candle[], p: Params): Result {
  const closes = c.map((x) => x.close);
  const e20 = ema(closes, 20), e50 = ema(closes, 50), r = rsi(closes, 14), a = atr(c, 14);
  const eF = p.longFilterEma ? ema(closes, p.longFilterEma) : null;
  const warm = Math.max(60, p.longFilterEma + 5);

  let equity = START, peak = START, maxDD = 0, fees = 0, trades = 0, wins = 0, pnlSum = 0, cool = 0;
  let pos: null | { side: 1 | -1; qty: number; entry: number; sl: number; tp: number | null; atr: number } = null;

  const close = (price: number) => {
    const px = price * (1 - pos!.side * SLIPPAGE);
    const exitFee = pos!.qty * px * FEE_RATE;
    const entryFee = pos!.qty * pos!.entry * FEE_RATE;
    const pnl = pos!.side * (px - pos!.entry) * pos!.qty - entryFee - exitFee;
    equity += pnl; fees += entryFee + exitFee; pnlSum += pnl; trades++; if (pnl > 0) wins++;
    peak = Math.max(peak, equity); maxDD = Math.max(maxDD, (peak - equity) / peak);
    pos = null;
    return pnl;
  };

  for (let i = warm; i < c.length - 1; i++) {
    const k = c[i];
    if (cool > 0) cool--;
    // 1. exits on the current candle (SL first, conservative)
    if (pos) {
      const slHit = pos.side === 1 ? k.low <= pos.sl : k.high >= pos.sl;
      const tpHit = pos.tp != null && (pos.side === 1 ? k.high >= pos.tp : k.low <= pos.tp);
      if (slHit) { const pnl = close(pos.sl); if (pnl < 0) cool = p.cooldown; }
      else if (tpHit) close(pos.tp!);
      else {
        if (p.trailAtr != null) {
          const t = pos.side === 1 ? k.high - p.trailAtr * pos.atr : k.low + p.trailAtr * pos.atr;
          pos.sl = pos.side === 1 ? Math.max(pos.sl, t) : Math.min(pos.sl, t);
        }
        const trend = e20[i] > e50[i] ? 1 : -1;
        if (p.trendExit && trend !== pos.side) close(k.close);
      }
    }
    // 2. entry at next open, signal from closed candle i
    if (!pos && cool === 0) {
      const trend = e20[i] > e50[i] ? 1 : -1;
      let ok = trend === 1 ? r[i] < 70 : r[i] > 30;
      if (ok && Math.abs(e20[i] - e50[i]) < p.minGapAtr * a[i]) ok = false;
      if (ok && eF && (trend === 1 ? k.close < eF[i] : k.close > eF[i])) ok = false;
      if (ok && p.crossOnly > 0) {
        let fresh = false;
        for (let j = Math.max(1, i - p.crossOnly + 1); j <= i; j++) {
          const prev = e20[j - 1] > e50[j - 1] ? 1 : -1, cur = e20[j] > e50[j] ? 1 : -1;
          if (prev !== cur && cur === trend) fresh = true;
        }
        ok = fresh;
      }
      if (ok) {
        const side = trend as 1 | -1;
        const entry = c[i + 1].open * (1 + side * SLIPPAGE);
        const av = a[i];
        const qty = Math.max(0, Math.min((equity * RISK_PER_TRADE) / (p.slAtr * av), (equity * MAX_POSITION_SHARE) / entry));
        if (qty * entry >= 10) {
          pos = {
            side, qty, entry, atr: av,
            sl: entry - side * p.slAtr * av,
            tp: p.tpAtr != null ? entry + side * p.tpAtr * av : null,
          };
        }
      }
    }
  }
  if (pos) close(c[c.length - 1].close);
  return { trades, wins, pnl: pnlSum, fees, maxDD, endEquity: equity };
}

async function robustness() {
  const data = await Promise.all(SYMBOLS.map(async (sym) => aggregate(await load(sym, "1h", 700), 4)));
  console.log("\n=== robustesse 4h : moitié 1 / moitié 2 / par symbole ===");
  const rows = [VARIANTS[0], VARIANTS[3], VARIANTS[6], VARIANTS[7]].map((v) => {
    const half = (h: 0 | 1) =>
      Math.round(data.reduce((t, d) => t + simulate(h ? d.slice(d.length >> 1) : d.slice(0, d.length >> 1), v).pnl, 0));
    return {
      variante: v.name,
      "1re moitié $": half(0),
      "2e moitié $": half(1),
      "BTC $": Math.round(simulate(data[0], v).pnl),
      "ETH $": Math.round(simulate(data[1], v).pnl),
    };
  });
  console.table(rows);
}

async function main() {
  if (process.argv[2] === "robust") return robustness();
  const setups: { label: string; interval: "15m" | "1h"; days: number; agg: number }[] = [
    { label: "15m / 55 jours", interval: "15m", days: 55, agg: 1 },
    { label: "1h / 700 jours", interval: "1h", days: 700, agg: 1 },
    { label: "4h / 700 jours", interval: "1h", days: 700, agg: 4 },
  ];
  for (const s of setups) {
    const data = await Promise.all(SYMBOLS.map(async (sym) => aggregate(await load(sym, s.interval, s.days), s.agg)));
    console.log(`\n=== ${s.label} (${data.map((d) => d.length).join("+")} bougies, ${SYMBOLS.join("/")}) ===`);
    const rows = VARIANTS.map((v) => {
      const rs = data.map((d) => simulate(d, v));
      const sum = (f: (x: Result) => number) => rs.reduce((t, x) => t + f(x), 0);
      const trades = sum((x) => x.trades);
      return {
        variante: v.name,
        trades,
        "win %": trades ? Math.round((100 * sum((x) => x.wins)) / trades) : 0,
        "PnL $": Math.round(sum((x) => x.pnl)),
        "PnL %": +((100 * sum((x) => x.pnl)) / (START * SYMBOLS.length)).toFixed(1),
        "frais $": Math.round(sum((x) => x.fees)),
        "maxDD %": Math.round(100 * Math.max(...rs.map((x) => x.maxDD))),
      };
    });
    console.table(rows);
  }
}
main();

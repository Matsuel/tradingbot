import { describe, expect, test } from "bun:test";
import { aggregate, ema, rsi } from "./indicators";
import { analyse, findExit, grossPnl, positionSize, stops } from "./strategy";

const candle = (close: number, i: number, spread = 1) => ({
  date: new Date(i * 900_000),
  open: close,
  high: close + spread,
  low: close - spread,
  close,
});

describe("indicators", () => {
  test("ema of a constant series is the constant", () => {
    expect(ema([5, 5, 5, 5, 5], 3).slice(2)).toEqual([5, 5, 5]);
  });

  test("rsi is 100 on a strictly rising series", () => {
    const r = rsi(Array.from({ length: 30 }, (_, i) => i), 14);
    expect(r[29]).toBe(100);
  });
});

describe("strategy", () => {
  // 260 candles: the EMA200 filter needs history.
  const uptrend = (n: number) => Array.from({ length: n }, (_, i) => candle(100 + i, i));

  test("overbought RSI blocks a long entry in a strong uptrend", () => {
    const a = analyse(uptrend(260))!;
    expect(a.signal).toBeNull(); // RSI 100 > 70
  });

  test("choppy uptrend above EMA200 gives a long entry", () => {
    const closes = Array.from({ length: 260 }, (_, i) => 100 + i * 0.5 + (i % 2 ? -2 : 2));
    expect(analyse(closes.map((c, i) => candle(c, i)))!.signal).toBe("long");
  });

  test("choppy downtrend below EMA200 gives a short entry", () => {
    const closes = Array.from({ length: 260 }, (_, i) => 400 - i * 0.5 + (i % 2 ? -2 : 2));
    expect(analyse(closes.map((c, i) => candle(c, i)))!.signal).toBe("short");
  });

  test("flat market (EMAs too close) gives no entry", () => {
    const closes = Array.from({ length: 260 }, (_, i) => 100 + (i % 2 ? -3 : 3));
    expect(analyse(closes.map((c, i) => candle(c, i, 3)))!.signal).toBeNull();
  });

  test("not enough candles for EMA200 gives null", () => {
    expect(analyse(uptrend(80))).toBeNull();
  });

  test("stops are mirrored for shorts", () => {
    expect(stops("long", 100, 5)).toEqual({ stopLoss: 90 });
    expect(stops("short", 100, 5)).toEqual({ stopLoss: 110 });
  });

  test("size risks 1% of equity, capped at 25% notional", () => {
    // risk: 100 / (2*10) = 5 units; cap: 2500 / 1000 = 2.5 units
    expect(positionSize(10_000, 10_000, 1000, 10)).toBe(2.5);
    // risk: 100 / (2*100) = 0.5 units (500 notional, under cap)
    expect(positionSize(10_000, 10_000, 1000, 100)).toBe(0.5);
  });

  test("findExit prefers stop-loss when both are hit in one candle", () => {
    const wide = { date: new Date(0), open: 100, high: 120, low: 80, close: 100 };
    expect(findExit("long", 90, 115, [wide], null).exit?.reason).toBe("stop-loss");
    expect(findExit("short", 110, 85, [candle(84, 0, 0)], null).exit?.reason).toBe("take-profit");
    expect(findExit("long", 90, 115, [candle(100, 0)], null).exit).toBeNull();
  });

  test("trailing stop ratchets up with price and then stops out", () => {
    const up = [candle(110, 0), candle(120, 1)]; // highs 111, 121; trail 10
    expect(findExit("long", 90, null, up, 10)).toEqual({ stopLoss: 111, exit: null });
    const pullback = [...up, { ...candle(112, 2), low: 110 }]; // low 110 <= 111
    const res = findExit("long", 90, null, pullback, 10);
    expect(res.exit).toMatchObject({ price: 111, reason: "stop-loss" });
  });

  test("short trailing stop only moves down", () => {
    const down = [candle(90, 0), candle(95, 1)]; // lows 89 then 94: stop = min(110, 99, 104)
    expect(findExit("short", 110, null, down, 10).stopLoss).toBe(99);
  });

  test("short profits when price falls", () => {
    expect(grossPnl("short", 2, 100, 90)).toBe(20);
    expect(grossPnl("long", 2, 100, 90)).toBe(-20);
  });
});

describe("aggregate", () => {
  test("merges candles into UTC buckets", () => {
    const h = 3_600_000;
    const c = Array.from({ length: 8 }, (_, i) => ({ ...candle(100 + i, 0), date: new Date(i * h) }));
    const out = aggregate(c, 4 * h);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ open: 100, close: 103, low: 99, high: 104 });
  });
});

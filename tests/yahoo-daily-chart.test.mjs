import { describe, expect, test } from "bun:test";
import { fetchDailyChart } from "../scripts/lib/yahoo-daily-chart.mjs";

// 时间戳：2026-11-27 / 2026-11-30 UTC 08:00（日线 K 线的时间戳）
const NOV27 = Date.UTC(2026, 10, 27, 8) / 1000;
const NOV30 = Date.UTC(2026, 10, 30, 8) / 1000;

const fakeFetch = (body) => async () => ({ ok: true, status: 200, json: async () => body });

function chartBody({ closes, adjCloses = closes, regularMarketPrice, regularMarketTime, timestamps = [NOV27, NOV30] }) {
  return {
    chart: {
      result: [
        {
          meta: { currency: "USD", exchangeTimezoneName: "UTC", regularMarketPrice, regularMarketTime },
          timestamp: timestamps,
          indicators: { quote: [{ close: closes }], adjclose: [{ adjclose: adjCloses }] },
        },
      ],
    },
  };
}

describe("fetchDailyChart", () => {
  test("当天日线收盘价为空时，用同一天的 regularMarketPrice 补上（Yahoo 部分非美国交易所当日 K 线常见）", async () => {
    const chart = await fetchDailyChart("FAKEXX", {
      fetchImpl: fakeFetch(
        chartBody({ closes: [18.064, null], regularMarketPrice: 18.178, regularMarketTime: Date.UTC(2026, 10, 30, 17, 46) / 1000 }),
      ),
    });
    expect(chart.bars).toEqual([
      { date: "2026-11-27", close: 18.064, adjClose: 18.064 },
      { date: "2026-11-30", close: 18.178, adjClose: 18.178 },
    ]);
  });

  test("regularMarketPrice 不是同一天的就不补，丢掉空 K 线", async () => {
    const chart = await fetchDailyChart("FAKEXX", {
      fetchImpl: fakeFetch(
        chartBody({ closes: [18.064, null], regularMarketPrice: 18.064, regularMarketTime: Date.UTC(2026, 10, 27, 17, 0) / 1000 }),
      ),
    });
    expect(chart.bars).toEqual([{ date: "2026-11-27", close: 18.064, adjClose: 18.064 }]);
  });

  test("中间的空 K 线直接丢掉，不用最新价去补", async () => {
    const NOV26 = Date.UTC(2026, 10, 26, 8) / 1000;
    const chart = await fetchDailyChart("FAKEXX", {
      fetchImpl: fakeFetch(
        chartBody({
          timestamps: [NOV26, NOV27, NOV30],
          closes: [17.9, null, 18.2],
          regularMarketPrice: 18.2,
          regularMarketTime: Date.UTC(2026, 10, 30, 17, 0) / 1000,
        }),
      ),
    });
    expect(chart.bars.map((bar) => bar.date)).toEqual(["2026-11-26", "2026-11-30"]);
  });
});

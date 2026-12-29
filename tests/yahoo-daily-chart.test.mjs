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
  test("保留交易所标识，并按交易所本地日期匹配日历", async () => {
    const body = chartBody({ closes: [100], timestamps: [Date.UTC(2026, 10, 30, 1) / 1000] });
    const meta = body.chart.result[0].meta;
    meta.exchangeName = "ALPHA";
    meta.exchangeTimezoneName = "Etc/GMT+5";
    const chart = await fetchDailyChart("FAKEXX", { fetchImpl: fakeFetch(body) });
    expect(chart.exchangeName).toBe("ALPHA");
    expect(chart.bars[0].date).toBe("2026-11-29");
  });
  test("当天日线收盘价为空时，用同一天的 regularMarketPrice 补上（Yahoo 部分交易所当日 K 线常见）", async () => {
    const chart = await fetchDailyChart("FAKEXX", {
      now: new Date("2026-12-01T01:00:00Z"),
      fetchImpl: fakeFetch(
        chartBody({ closes: [18.064, null], regularMarketPrice: 18.178, regularMarketTime: Date.UTC(2026, 10, 30, 17, 46) / 1000 }),
      ),
    });
    expect(chart.bars).toEqual([
      { date: "2026-11-27", close: 18.064, adjClose: 18.064 },
      { date: "2026-11-30", close: 18.178, adjClose: 18.178 },
    ]);
  });

  test("收盘满 20 分钟才补同一交易日的报价，盘中成交时间不作收盘价", async () => {
    const end = Date.UTC(2026, 10, 30, 17) / 1000;
    const body = chartBody({ closes: [100, null], regularMarketPrice: 102, regularMarketTime: end });
    body.chart.result[0].meta.currentTradingPeriod = { regular: { end } };
    const fetchAt = (seconds) => fetchDailyChart("FAKEXX", {
      now: new Date((end + seconds) * 1000), fetchImpl: fakeFetch(body),
    });
    expect((await fetchAt(1199)).missingDates).toEqual(["2026-11-30"]);
    expect((await fetchAt(1200)).bars.at(-1)).toEqual({ date: "2026-11-30", close: 102, adjClose: 102 });
    body.chart.result[0].meta.regularMarketTime = end - 1;
    expect((await fetchAt(1201)).missingDates).toEqual(["2026-11-30"]);
  });

  test("regularMarketPrice 不是同一天的就不补，丢掉空 K 线", async () => {
    const chart = await fetchDailyChart("FAKEXX", {
      fetchImpl: fakeFetch(
        chartBody({ closes: [18.064, null], regularMarketPrice: 18.064, regularMarketTime: Date.UTC(2026, 10, 27, 17, 0) / 1000 }),
      ),
    });
    expect(chart.bars).toEqual([{ date: "2026-11-27", close: 18.064, adjClose: 18.064 }]);
  });

  test("中间的空 K 线保留缺口，不用最新价去补", async () => {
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
    expect(chart.missingDates).toEqual(["2026-11-27"]);
  });

  test("按交易所日期记录分红、拆股及缺失的复权价", async () => {
    const body = chartBody({ closes: [98, 100], adjCloses: [null, 100] });
    body.chart.result[0].events = { dividends: { cash: { date: NOV27 } }, splits: { shares: { date: NOV30 } } };
    let events;
    const chart = await fetchDailyChart("FAKEXX", {
      fetchImpl: async (url) => {
        events = new URL(url).searchParams.get("events");
        return fakeFetch(body)();
      },
    });
    expect(events).toBe("div,splits");
    expect(chart.dividendDates).toEqual(["2026-11-27"]);
    expect(chart.splitDates).toEqual(["2026-11-30"]);
    expect(chart.missingDates).toEqual(["2026-11-27"]);
  });
});

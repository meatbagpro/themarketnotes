import { describe, expect, test } from "bun:test";
import {
  lastCompletedSessionDate,
  parseHoldingsSecret,
  updatePublicData,
} from "../scripts/lib/portfolio-performance.mjs";

// 测试数据全部是虚构代码和股数，公开仓库里不能出现真实持仓
const BUCKETS = [
  { id: "equity", label: "股票", targetPercent: 60, bandPercent: 5 },
  { id: "bonds", label: "债券", targetPercent: 40, bandPercent: 5 },
];

const bars = (rows) => rows.map(([date, close, adjClose = close]) => ({ date, close, adjClose }));

function marketData({ equityBars, bondBars, eurBars, benchmarkBars }) {
  return {
    holdingCharts: [
      { currency: "USD", bars: bars(equityBars) },
      { currency: "EUR", bars: bars(bondBars) },
    ],
    usdRateCharts: { EUR: { currency: "USD", bars: bars(eurBars) } },
    benchmarkChart: { currency: "USD", bars: bars(benchmarkBars) },
  };
}

const HOLDINGS = [
  { symbol: "FAKEEQ", bucket: "equity", shares: 10 },
  { symbol: "FAKEBD", bucket: "bonds", shares: 100 },
];

describe("parseHoldingsSecret", () => {
  test("接受合法持仓", () => {
    const parsed = parseHoldingsSecret(JSON.stringify(HOLDINGS), ["equity", "bonds"]);
    expect(parsed).toEqual(HOLDINGS);
  });

  test("错误信息只用序号，不回显代码、分组或股数", () => {
    const raw = JSON.stringify([{ symbol: "SECRETSYM", bucket: "unknown_bucket", shares: 777 }]);
    let message = "";
    try {
      parseHoldingsSecret(raw, ["equity"]);
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain("#1");
    expect(message).not.toContain("SECRETSYM");
    expect(message).not.toContain("777");
    expect(message).not.toContain("unknown_bucket");
  });

  test("非 JSON 时报错且不回显原文", () => {
    let message = "";
    try {
      parseHoldingsSecret("SECRETSYM=12", ["equity"]);
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain("不是合法 JSON");
    expect(message).not.toContain("SECRETSYM");
  });

  test("股数不能为负", () => {
    const raw = JSON.stringify([{ symbol: "FAKEEQ", bucket: "equity", shares: -1 }]);
    expect(() => parseHoldingsSecret(raw, ["equity"])).toThrow("#1");
  });

  test("清仓后股数填 0 的临时持仓被忽略", () => {
    const raw = JSON.stringify([
      { symbol: "FAKEEQ", bucket: "equity", shares: 10 },
      { symbol: "FAKETEMP", bucket: "equity", shares: 0 },
    ]);
    expect(parseHoldingsSecret(raw, ["equity"])).toEqual([{ symbol: "FAKEEQ", bucket: "equity", shares: 10 }]);
  });

  test("全部股数为 0 时报错", () => {
    const raw = JSON.stringify([{ symbol: "FAKEEQ", bucket: "equity", shares: 0 }]);
    expect(() => parseHoldingsSecret(raw, ["equity"])).toThrow("没有任何股数大于 0");
  });
});

describe("lastCompletedSessionDate", () => {
  // 虚构交易所：时区 UTC，当日 21:00 收盘
  const benchmarkChart = {
    timeZone: "UTC",
    sessionEnd: Date.UTC(2026, 10, 27, 21) / 1000,
    bars: bars([["2026-11-25", 1], ["2026-11-26", 1], ["2026-11-27", 1]]),
  };

  test("盘中当天的 K 线还没收盘，不能算进去", () => {
    expect(lastCompletedSessionDate(benchmarkChart, new Date("2026-11-27T15:00:00Z"))).toBe("2026-11-26");
  });

  test("收盘后 20 分钟内也不算，留出数据延迟", () => {
    expect(lastCompletedSessionDate(benchmarkChart, new Date("2026-11-27T21:10:00Z"))).toBe("2026-11-26");
  });

  test("收盘 20 分钟后当天算作已完成", () => {
    expect(lastCompletedSessionDate(benchmarkChart, new Date("2026-11-27T21:30:00Z"))).toBe("2026-11-27");
  });

  test("拿不到收盘时间时，当天按未完成处理", () => {
    expect(lastCompletedSessionDate({ ...benchmarkChart, sessionEnd: null }, new Date("2026-11-27T23:00:00Z"))).toBe("2026-11-26");
  });

  test("按交易所时区判断哪天是「今天」", () => {
    // UTC 11-28 03:00 在 UTC-5 时区仍是 11-27 晚上
    const minusFive = { ...benchmarkChart, timeZone: "Etc/GMT+5", sessionEnd: Date.UTC(2026, 10, 27, 21) / 1000 };
    expect(lastCompletedSessionDate(minusFive, new Date("2026-11-28T03:00:00Z"))).toBe("2026-11-27");
  });
});

describe("updatePublicData", () => {
  const data = marketData({
    // 11-25 市值：10×100 + 100×0.5 EUR×1.25 = 1000 + 62.5 = 1062.5
    equityBars: [["2026-11-25", 100], ["2026-11-26", 110], ["2026-11-27", 99]],
    bondBars: [["2026-11-25", 0.5], ["2026-11-26", 0.5]], // 11-27 该市场没有 K 线，沿用前一收盘
    eurBars: [["2026-11-25", 1.25], ["2026-11-26", 1.25], ["2026-11-27", 1.25]],
    benchmarkBars: [["2026-11-25", 500, 400], ["2026-11-26", 510, 404], ["2026-11-27", 505, 402]],
  });

  test("首次运行以最近收盘日为起点，指数 = 100", () => {
    const result = updatePublicData({
      performance: [],
      weights: [],
      rebalances: [],
      buckets: BUCKETS,
      holdings: HOLDINGS,
      market: data,
      completedThrough: "2026-11-25",
      today: "2026-11-25",
    });
    expect(result.performance).toEqual([{ date: "2026-11-25", index: 100, benchmarkIndex: 100 }]);
    expect(result.weights).toEqual([{ date: "2026-11-25", weights: { equity: 94.1, bonds: 5.9 } }]);
    expect(result.addedDates).toEqual(["2026-11-25"]);
  });

  test("按持仓市值链式累计收益，基准用复权价，漏掉的交易日一次补齐", () => {
    const result = updatePublicData({
      performance: [{ date: "2026-11-25", index: 100, benchmarkIndex: 100 }],
      weights: [{ date: "2026-11-25", weights: { equity: 94.1, bonds: 5.9 } }],
      rebalances: [],
      buckets: BUCKETS,
      holdings: HOLDINGS,
      market: data,
      completedThrough: "2026-11-27",
      today: "2026-11-27",
    });
    // 11-26：1162.5 / 1062.5；11-27：从已存的 109.4118 继续乘 1052.5 / 1162.5 = 99.0589
    // （按公开数据里存的四位小数链式计算）；基准 404/400、402/404
    expect(result.addedDates).toEqual(["2026-11-26", "2026-11-27"]);
    expect(result.performance[1]).toEqual({ date: "2026-11-26", index: 109.4118, benchmarkIndex: 101 });
    expect(result.performance[2]).toEqual({ date: "2026-11-27", index: 99.0589, benchmarkIndex: 100.5 });
    expect(result.weights[2]).toEqual({ date: "2026-11-27", weights: { equity: 94.1, bonds: 5.9 } });
  });

  test("收益指数按含分红的复权价计算，权重仍按实际收盘价", () => {
    // 债券 ETF 除息：收盘价 100 → 99.7（派 0.3），复权价把前一天调成 99.4012，总回报 = 0
    const dividendHoldings = [{ symbol: "FAKEBILL", bucket: "bonds", shares: 10 }];
    const dividendMarket = {
      holdingCharts: [
        { currency: "USD", bars: bars([["2026-11-27", 100, 99.4012], ["2026-11-30", 99.7, 99.4012]]) },
      ],
      usdRateCharts: {},
      benchmarkChart: { currency: "USD", bars: bars([["2026-11-27", 500], ["2026-11-30", 500]]) },
    };
    const result = updatePublicData({
      performance: [{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }],
      weights: [{ date: "2026-11-27", weights: { equity: 0, bonds: 100 } }],
      rebalances: [],
      buckets: BUCKETS,
      holdings: dividendHoldings,
      market: dividendMarket,
      completedThrough: "2026-11-30",
      today: "2026-11-30",
    });
    expect(result.performance[1]).toEqual({ date: "2026-11-30", index: 100, benchmarkIndex: 100 });
  });

  test("多只持仓时按前一日市值加权各自的复权收益", () => {
    // 前一日市值：股票 10×100=1000，债券 10×100=1000；股票复权 +10%，债券除息后复权收益 0
    const twoHoldings = [
      { symbol: "FAKEEQ", bucket: "equity", shares: 10 },
      { symbol: "FAKEBILL", bucket: "bonds", shares: 10 },
    ];
    const twoMarket = {
      holdingCharts: [
        { currency: "USD", bars: bars([["2026-11-27", 100], ["2026-11-30", 110]]) },
        { currency: "USD", bars: bars([["2026-11-27", 100, 99.4012], ["2026-11-30", 99.7, 99.4012]]) },
      ],
      usdRateCharts: {},
      benchmarkChart: { currency: "USD", bars: bars([["2026-11-27", 500], ["2026-11-30", 500]]) },
    };
    const result = updatePublicData({
      performance: [{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }],
      weights: [{ date: "2026-11-27", weights: { equity: 50, bonds: 50 } }],
      rebalances: [],
      buckets: BUCKETS,
      holdings: twoHoldings,
      market: twoMarket,
      completedThrough: "2026-11-30",
      today: "2026-11-30",
    });
    expect(result.performance[1].index).toBe(105);
    // 权重按实际收盘：1100 / (1100 + 997)
    expect(result.weights[1].weights).toEqual({ equity: 52.5, bonds: 47.5 });
  });

  describe("最近 25 个交易日的指数每次重算（Yahoo 登记分红可能晚一周以上）", () => {
    const billHoldings = [{ symbol: "FAKEBILL", bucket: "bonds", shares: 10 }];
    // 除息日 12-01：收盘 100 → 99.7；Yahoo 补登分红后，之前的复权价被调低
    const postedMarket = {
      holdingCharts: [
        {
          currency: "USD",
          bars: bars([
            ["2026-11-27", 100, 99.7],
            ["2026-11-30", 100, 99.7],
            ["2026-12-01", 99.7, 99.7],
            ["2026-12-02", 99.71, 99.71],
          ]),
        },
      ],
      usdRateCharts: {},
      benchmarkChart: {
        currency: "USD",
        bars: bars([["2026-11-27", 500], ["2026-11-30", 500], ["2026-12-01", 500], ["2026-12-02", 500]]),
      },
    };
    // 上次运行时分红还没登记，12-01 被记成了 -0.3%
    const storedPerformance = [
      { date: "2026-11-27", index: 100, benchmarkIndex: 100 },
      { date: "2026-11-30", index: 100, benchmarkIndex: 100 },
      { date: "2026-12-01", index: 99.7, benchmarkIndex: 100 },
    ];
    const storedWeights = storedPerformance.map((p) => ({ date: p.date, weights: { equity: 0, bonds: 100 } }));

    test("分红补登后，已写入的点被修正，并继续追加新交易日", () => {
      const result = updatePublicData({
        performance: storedPerformance,
        weights: storedWeights,
        rebalances: [],
        buckets: BUCKETS,
        holdings: billHoldings,
        market: postedMarket,
        completedThrough: "2026-12-02",
        today: "2026-12-02",
      });
      expect(result.performance).toEqual([
        { date: "2026-11-27", index: 100, benchmarkIndex: 100 },
        { date: "2026-11-30", index: 100, benchmarkIndex: 100 },
        { date: "2026-12-01", index: 100, benchmarkIndex: 100 },
        { date: "2026-12-02", index: 100.01, benchmarkIndex: 100 },
      ]);
      // 过去的权重反映当时的持仓，不重算
      expect(result.weights.slice(0, 3)).toEqual(storedWeights);
      expect(result.addedDates).toEqual(["2026-12-02"]);
    });

    test("记录调仓的那次运行不重算历史（此时拿到的已经是新持仓）", () => {
      const result = updatePublicData({
        performance: storedPerformance,
        weights: storedWeights,
        rebalances: [],
        buckets: BUCKETS,
        holdings: billHoldings,
        market: postedMarket,
        completedThrough: "2026-12-01",
        today: "2026-12-02",
        rebalance: { reason: "manual", note: "" },
      });
      expect(result.performance).toEqual(storedPerformance);
      expect(result.rebalances).toHaveLength(1);
    });

    test("不跨过最近一次调仓重算（旧股数没有保存）", () => {
      const result = updatePublicData({
        performance: storedPerformance,
        weights: storedWeights,
        rebalances: [{ date: "2026-12-01", reason: "manual", note: "", changes: [] }],
        buckets: BUCKETS,
        holdings: billHoldings,
        market: postedMarket,
        completedThrough: "2026-12-02",
        today: "2026-12-02",
      });
      expect(result.performance.slice(0, 3)).toEqual(storedPerformance);
      expect(result.performance[3]).toEqual({ date: "2026-12-02", index: 99.71, benchmarkIndex: 100 });
    });

    test("只重算最近 25 个交易日，更早的点保持不变，起始日永远是 100", () => {
      // 30 个连续交易日（只取工作日）
      const dates = [];
      for (let day = new Date("2026-10-01T00:00:00Z"); dates.length < 30; day.setUTCDate(day.getUTCDate() + 1)) {
        if (day.getUTCDay() !== 0 && day.getUTCDay() !== 6) dates.push(day.toISOString().slice(0, 10));
      }
      const flatMarket = {
        holdingCharts: [{ currency: "USD", bars: bars(dates.map((d) => [d, 100])) }],
        usdRateCharts: {},
        benchmarkChart: { currency: "USD", bars: bars(dates.map((d) => [d, 500])) },
      };
      // 存量数据故意和行情不一致：最后 25 个点从窗口前一点（102）按持平行情重算，窗口外的点保持原值
      const stored = dates.map((date, i) => ({ date, index: 100 + i * 0.5, benchmarkIndex: 100 }));
      const result = updatePublicData({
        performance: stored,
        weights: stored.map((p) => ({ date: p.date, weights: { equity: 0, bonds: 100 } })),
        rebalances: [],
        buckets: BUCKETS,
        holdings: billHoldings,
        market: flatMarket,
        completedThrough: dates.at(-1),
        today: dates.at(-1),
      });
      expect(result.performance.map((p) => p.index)).toEqual([100, 100.5, 101, 101.5, 102, ...Array(25).fill(102)]);
      expect(result.addedDates).toEqual([]);
    });
  });

  test("已记录到最新收盘日时不重复追加", () => {
    const existing = {
      performance: [{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }],
      weights: [{ date: "2026-11-27", weights: { equity: 94.1, bonds: 5.9 } }],
    };
    const result = updatePublicData({
      ...existing,
      rebalances: [],
      buckets: BUCKETS,
      holdings: HOLDINGS,
      market: data,
      completedThrough: "2026-11-27",
      today: "2026-11-27",
    });
    expect(result.addedDates).toEqual([]);
    expect(result.performance).toEqual(existing.performance);
    expect(result.weights).toEqual(existing.weights);
  });

  test("手动标记调仓时记录调仓前后的类别权重，不含金额和股数", () => {
    const newHoldings = [
      { symbol: "FAKEEQ", bucket: "equity", shares: 6 },
      { symbol: "FAKEBD", bucket: "bonds", shares: 700 },
    ];
    const result = updatePublicData({
      performance: [{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }],
      weights: [{ date: "2026-11-27", weights: { equity: 94.1, bonds: 5.9 } }],
      rebalances: [],
      buckets: BUCKETS,
      holdings: newHoldings,
      market: data,
      completedThrough: "2026-11-27",
      today: "2026-11-28",
      rebalance: { reason: "band_breach", note: "股票超出区间" },
    });
    // 新持仓：6×99 = 594；700×0.5 EUR×1.25 = 437.5；合计 1031.5
    expect(result.rebalances).toEqual([
      {
        date: "2026-11-28",
        reason: "band_breach",
        note: "股票超出区间",
        changes: [
          { bucket: "equity", beforePercent: 94.1, afterPercent: 57.6 },
          { bucket: "bonds", beforePercent: 5.9, afterPercent: 42.4 },
        ],
      },
    ]);
    expect(JSON.stringify(result.rebalances)).not.toMatch(/shares|FAKE|594|437/);
  });

  test("调仓原因不在允许列表里时拒绝", () => {
    expect(() =>
      updatePublicData({
        performance: [{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }],
        weights: [{ date: "2026-11-27", weights: { equity: 94.1, bonds: 5.9 } }],
        rebalances: [],
        buckets: BUCKETS,
        holdings: HOLDINGS,
        market: data,
        completedThrough: "2026-11-27",
        today: "2026-11-28",
        rebalance: { reason: "sold_everything", note: "" },
      }),
    ).toThrow("调仓原因");
  });

  test("某只持仓取不到价格时，报错只给序号不给代码", () => {
    const broken = { ...data, holdingCharts: [data.holdingCharts[0], { currency: "EUR", bars: [] }] };
    let message = "";
    try {
      updatePublicData({
        performance: [{ date: "2026-11-25", index: 100, benchmarkIndex: 100 }],
        weights: [],
        rebalances: [],
        buckets: BUCKETS,
        holdings: HOLDINGS,
        market: broken,
        completedThrough: "2026-11-26",
        today: "2026-11-26",
      });
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain("持仓 #2");
    expect(message).not.toContain("FAKEBD");
  });
});

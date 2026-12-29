import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdate } from "../scripts/update-public-data.mjs";

// 公开仓库的 Actions 日志所有人可见：整次运行的输出里不能出现代码、股数或金额
const HOLDINGS = [
  { symbol: "FAKEEQ", bucket: "equity", shares: 4321 },
  { symbol: "FAKEBD", bucket: "bonds", shares: 8765 },
];

const PORTFOLIO = {
  inceptionDate: null,
  benchmark: { id: "equity_index", label: "股票指数" },
  buckets: [
    { id: "equity", label: "股票", targetPercent: 60, bandPercent: 5 },
    { id: "bonds", label: "债券", targetPercent: 40, bandPercent: 5 },
  ],
};

const CHARTS = {
  FAKEEQ: { currency: "USD", bars: [{ date: "2026-11-27", close: 100, adjClose: 100 }] },
  "FAKEBD": { currency: "EUR", bars: [{ date: "2026-11-27", close: 50, adjClose: 50 }] },
  "EURUSD=X": { currency: "USD", bars: [{ date: "2026-11-27", close: 1.25, adjClose: 1.25 }] },
  FAKEINDEX: { currency: "USD", timeZone: "UTC", sessionEnd: Date.UTC(2026, 10, 27, 21) / 1000, bars: [{ date: "2026-11-27", close: 500, adjClose: 500 }] },
};

let dataDir;
let output;
const log = (...args) => output.push(args.join(" "));

beforeEach(async () => {
  output = [];
  dataDir = await mkdtemp(join(tmpdir(), "public-data-"));
  await writeFile(join(dataDir, "portfolio.json"), JSON.stringify(PORTFOLIO));
  for (const name of ["performance", "weights", "rebalances"]) {
    await writeFile(join(dataDir, `${name}.json`), "[]");
  }
});

afterEach(async () => {
  await rm(dataDir, { recursive: true, force: true });
});

const assertLogsArePrivate = () => {
  const text = output.join("\n");
  expect(text).not.toMatch(/FAKE|4321|8765|EURUSD/);
};

describe("runUpdate", () => {
  const calendarEnv = {
    PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS.map(h => ({ ...h, shares: 1 }))),
    BENCHMARK_SYMBOL: "FAKEINDEX",
    MARKET_CLOSURES: JSON.stringify({ ALPHA: ["2026-11-30"], BETA: [] }),
  };
  const marketCharts = {
    FAKEEQ: { currency: "USD", exchangeName: "ALPHA", bars: [
      { date: "2026-11-27", close: 100, adjClose: 100 },
      { date: "2026-11-30", close: 300, adjClose: 300 },
    ] },
    FAKEBD: { currency: "USD", exchangeName: "BETA", bars: [
      { date: "2026-11-27", close: 100, adjClose: 100 },
      { date: "2026-11-30", close: 120, adjClose: 120 },
    ] },
    FAKEINDEX: { ...CHARTS.FAKEINDEX, exchangeName: "BETA", bars: [
      ...CHARTS.FAKEINDEX.bars, { date: "2026-11-30", close: 510, adjClose: 510 },
    ] },
  };
  const calculate = (charts, at, env = calendarEnv) => runUpdate({
    env, now: new Date(at), dataDir, log, pause: async () => {},
    fetchChart: async symbol => structuredClone(charts[symbol]),
  });
  const points = async name => JSON.parse(await readFile(join(dataDir, name + ".json"), "utf8"));

  test("全天休市不采用完整伪日线，另一个市场照常计价，跨午夜重跑不改变结果", async () => {
    expect(await calculate(marketCharts, "2026-11-28T12:00:00Z")).toBe(0);
    const charts = structuredClone(marketCharts);
    charts.FAKEEQ.unsettledDate = "2026-11-30";
    charts.FAKEINDEX.sessionEnd = Date.parse("2026-11-30T17:00:00Z") / 1000;
    expect(await calculate(charts, "2026-11-30T19:00:00Z")).toBe(0);
    expect(await calculate(marketCharts, "2026-12-01T01:00:00Z")).toBe(0);
    expect(await points("performance")).toEqual([
      { date: "2026-11-27", index: 100, benchmarkIndex: 100 },
      { date: "2026-11-30", index: 110, benchmarkIndex: 102 },
    ]);
    expect(await points("weights")).toEqual([
      { date: "2026-11-27", weights: { equity: 50, bonds: 50 } },
      { date: "2026-11-30", weights: { equity: 45.5, bonds: 54.5 } },
    ]);
    assertLogsArePrivate();
  });

  test("只忽略确认为休市的缺口，开市日缺价要停止，回填后恢复", async () => {
    const charts = structuredClone(marketCharts);
    for (const symbol of ["FAKEEQ", "FAKEBD"]) {
      charts[symbol].bars.pop();
      charts[symbol].missingDates = ["2026-11-30"];
    }
    expect(await calculate(charts, "2026-12-01T01:00:00Z")).toBe(1);
    expect(await points("performance")).toEqual([]);
    expect(output[0]).toContain("持仓 #2");
    charts.FAKEBD = marketCharts.FAKEBD;
    expect(await calculate(charts, "2026-12-01T01:00:00Z")).toBe(0);
    expect((await points("performance"))[0].date).toBe("2026-11-30");
    assertLogsArePrivate();
  });

  test("基准休市时拒绝新增交易日", async () => {
    const charts = structuredClone(marketCharts);
    charts.FAKEINDEX.exchangeName = "ALPHA";
    expect(await calculate(charts, "2026-12-01T01:00:00Z")).toBe(0);
    expect(await points("performance")).toEqual([{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }]);
  });

  test("跨周末不接受伪日线，即使交易所列出的额外休市日期为空", async () => {
    const charts = structuredClone(marketCharts);
    for (const chart of Object.values(charts)) chart.bars[1].date = "2026-11-28";
    expect(await calculate(charts, "2026-12-01T01:00:00Z")).toBe(0);
    expect((await points("weights")).map(point => point.date)).toEqual(["2026-11-27"]);
  });

  test("自动任务漏传日历时在请求前失败，不静默使用未经筛选的行情", async () => {
    const { MARKET_CLOSURES, ...env } = calendarEnv;
    let requests = 0;
    expect(await runUpdate({
      env: { ...env, GITHUB_ACTIONS: "true" }, dataDir, log, pause: async () => {},
      fetchChart: async symbol => { requests += 1; return marketCharts[symbol]; },
    })).toBe(1);
    expect(requests).toBe(0);
    expect(output).toEqual(["更新失败：休市日历配置无效"]);
    expect(await points("performance")).toEqual([]);
  });

  test("日历配置为空、损坏、无效日期或缺少市场时保留原数据，日志不回显配置", async () => {
    for (const config of ["", "null", "{}", "[]", "{", '{"ALPHA":0}', '{"ALPHA":["2026-02-30"],"BETA":[]}', '{"BETA":[]}']) {
      expect(await calculate(marketCharts, "2026-12-01T01:00:00Z",
        { ...calendarEnv, MARKET_CLOSURES: config })).toBe(1);
      expect(await points("performance")).toEqual([]);
      expect(await points("weights")).toEqual([]);
    }
    expect(output.join(" ")).not.toMatch(/ALPHA|BETA|2026-02-30/);
    assertLogsArePrivate();
  });

  test("无法解密的快照在联网前停止，不回显输入或改写数据", async () => {
    let requests = 0;
    const exitCode = await runUpdate({
      env: {
        PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS), BENCHMARK_SYMBOL: "FAKEINDEX",
        CLOSING_SNAPSHOTS: "FAKEENVELOPE", CLOSING_SNAPSHOT_PRIVATE_KEY: "FAKEKEY",
      },
      dataDir, log, fetchChart: async (symbol) => { requests += 1; return CHARTS[symbol]; },
    });
    expect(exitCode).toBe(1);
    expect(requests).toBe(0);
    expect(output).toEqual(["更新失败：收盘快照校验失败"]);
    expect(await readFile(join(dataDir, "performance.json"), "utf8")).toBe("[]");
  });

  for (const symbol of ["FAKEEQ", "EURUSD=X", "FAKEINDEX"]) {
    test(`已收盘的 ${symbol} 日线缺失时保留全部公开文件`, async () => {
      const readFiles = () => Promise.all(["portfolio", "performance", "weights", "rebalances"].map(
        (name) => readFile(join(dataDir, name + ".json"), "utf8"),
      ));
      const before = await readFiles();
      const exitCode = await runUpdate({
        env: { BENCHMARK_SYMBOL: "FAKEINDEX", PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS) },
        dataDir, now: new Date("2026-11-27T22:30:00Z"), log, pause: async () => {},
        fetchChart: async (requested) => requested === symbol
          ? { ...CHARTS[symbol], bars: [{ date: "2026-11-26", close: 92, adjClose: 92 }], missingDates: ["2026-11-27"] }
          : CHARTS[requested],
      });
      expect(exitCode).toBe(1);
      expect(await readFiles()).toEqual(before);
      expect(output.join(" ")).toContain("2026-11-27");
      assertLogsArePrivate();
    });
  }

  test("成功时写入公开数据，日志不含持仓信息", async () => {
    const exitCode = await runUpdate({
      env: { BENCHMARK_SYMBOL: "FAKEINDEX", PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS) },
      dataDir,
      now: new Date("2026-11-27T22:30:00Z"),
      fetchChart: async (symbol) => CHARTS[symbol],
      log,
      pause: async () => {},
    });
    expect(exitCode).toBe(0);
    const performance = JSON.parse(await readFile(join(dataDir, "performance.json"), "utf8"));
    const portfolio = JSON.parse(await readFile(join(dataDir, "portfolio.json"), "utf8"));
    expect(performance).toEqual([{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }]);
    expect(portfolio.inceptionDate).toBe("2026-11-27");
    expect(output.join("\n")).toContain("2026-11-27");
    assertLogsArePrivate();
  });

  test("取价失败时日志只有序号，不回显代码", async () => {
    const exitCode = await runUpdate({
      env: { BENCHMARK_SYMBOL: "FAKEINDEX", PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS) },
      dataDir,
      now: new Date("2026-11-27T22:30:00Z"),
      fetchChart: async (symbol) => {
        if (symbol === "FAKEBD") throw new Error(`404 for https://query1.finance.yahoo.com/v8/finance/chart/${symbol}`);
        return CHARTS[symbol];
      },
      log,
      pause: async () => {},
    });
    expect(exitCode).toBe(1);
    expect(output.join("\n")).toContain("持仓 #2");
    assertLogsArePrivate();
  });

  test("没有配置持仓 secret 时失败", async () => {
    const exitCode = await runUpdate({ env: {}, dataDir, now: new Date(), fetchChart: async () => null, pause: async () => {}, log });
    expect(exitCode).toBe(1);
    expect(output.join("\n")).toContain("PORTFOLIO_HOLDINGS");
  });

  test("没有配置基准 secret 时失败", async () => {
    const exitCode = await runUpdate({
      env: { PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS) },
      dataDir,
      now: new Date("2026-11-27T22:30:00Z"),
      fetchChart: async (symbol) => CHARTS[symbol],
      pause: async () => {},
      log,
    });
    expect(exitCode).toBe(1);
    expect(output.join("\n")).toContain("BENCHMARK_SYMBOL");
    assertLogsArePrivate();
  });

  test("调仓原因为 none 时不记录调仓", async () => {
    const exitCode = await runUpdate({
      env: { BENCHMARK_SYMBOL: "FAKEINDEX", PORTFOLIO_HOLDINGS: JSON.stringify(HOLDINGS), REBALANCE_REASON: "none", REBALANCE_NOTE: "" },
      dataDir,
      now: new Date("2026-11-27T22:30:00Z"),
      fetchChart: async (symbol) => CHARTS[symbol],
      log,
      pause: async () => {},
    });
    expect(exitCode).toBe(0);
    expect(JSON.parse(await readFile(join(dataDir, "rebalances.json"), "utf8"))).toEqual([]);
  });
});

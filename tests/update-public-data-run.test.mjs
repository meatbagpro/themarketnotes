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

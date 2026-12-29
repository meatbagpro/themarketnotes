// 由 GitHub Actions 调用：读取 Secret 里的持仓，取收盘价，更新 site/data 下的公开数据。
//
// 环境变量：
//   PORTFOLIO_HOLDINGS  必填，JSON 数组 [{ "symbol": "...", "bucket": "<类别 id>", "shares": 1 }]
//   REBALANCE_REASON    可选，none / band_breach / new_cash / target_change / manual
//   REBALANCE_NOTE      可选，公开显示的调仓说明
//
// 日志所有人可见：这里只能打印日期和天数，绝不能打印代码、股数、价格、金额或权重以外的数值。

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  lastCompletedSessionDate,
  sessionDate,
  parseHoldingsSecret,
  updatePublicData,
} from "./lib/portfolio-performance.mjs";
import { validatePublicData } from "./lib/public-data-guard.mjs";
import { fetchDailyChart } from "./lib/yahoo-daily-chart.mjs";
import { applyTradingCalendar, readMarketClosures } from "./lib/trading-calendar.mjs";
import { readClosingSnapshots, restoreClosingSnapshots } from "./lib/closing-snapshots.mjs";

const DATA_FILES = ["portfolio", "performance", "weights", "rebalances"];

const pauseBetweenRequests = () => new Promise((resolve) => setTimeout(resolve, 300 + Math.floor(Math.random() * 700)));

async function readData(dataDir) {
  const entries = await Promise.all(
    DATA_FILES.map(async (name) => [name, JSON.parse(await readFile(join(dataDir, `${name}.json`), "utf8"))]),
  );
  return Object.fromEntries(entries);
}

async function writeData(dataDir, data) {
  for (const name of DATA_FILES) {
    await writeFile(join(dataDir, `${name}.json`), `${JSON.stringify(data[name], null, 2)}\n`);
  }
}

async function loadMarket(holdings, benchmarkSymbol, fetchChart, { pause, snapshots, now, calendars }) {
  const holdingCharts = [];
  for (const [index, holding] of holdings.entries()) {
    if (index > 0) await pause();
    let chart;
    try {
      chart = await fetchChart(holding.symbol);
    } catch {
      throw new Error(`持仓 #${index + 1} 取行情失败`);
    }
    const sessions = applyTradingCalendar(chart, calendars);
    holdingCharts.push(restoreClosingSnapshots(sessions, holding.symbol, snapshots, now));
  }

  const currencies = new Set(holdingCharts.map((chart) => chart.currency));
  currencies.delete("USD");
  const usdRateCharts = {};
  for (const currency of currencies) {
    await pause();
    try {
      usdRateCharts[currency] = await fetchChart(`${currency}USD=X`);
    } catch {
      throw new Error("取汇率失败");
    }
  }

  await pause();
  let benchmarkChart;
  try {
    benchmarkChart = await fetchChart(benchmarkSymbol);
  } catch {
    throw new Error("取基准行情失败");
  }
  return { holdingCharts, usdRateCharts, benchmarkChart: applyTradingCalendar(benchmarkChart, calendars) };
}

export async function runUpdate({
  env = process.env,
  dataDir = join(import.meta.dir, "..", "site", "data"),
  now = new Date(),
  fetchChart = (symbol) => fetchDailyChart(symbol, { now }),
  pause = pauseBetweenRequests,
  log = console.log,
} = {}) {
  try {
    if (!env.PORTFOLIO_HOLDINGS) throw new Error("缺少 PORTFOLIO_HOLDINGS（在仓库 Settings → Secrets 里配置）");
    // 基准代码也放在 Secret 里：基准所在市场会暗示持仓所在市场
    if (!env.BENCHMARK_SYMBOL) throw new Error("缺少 BENCHMARK_SYMBOL（在仓库 Settings → Secrets 里配置）");
    const data = await readData(dataDir);
    const holdings = parseHoldingsSecret(
      env.PORTFOLIO_HOLDINGS,
      data.portfolio.buckets.map((bucket) => bucket.id),
    );
    const snapshots = readClosingSnapshots(env.CLOSING_SNAPSHOTS, env.CLOSING_SNAPSHOT_PRIVATE_KEY);
    const calendars = readMarketClosures(env.MARKET_CLOSURES, { required: env.GITHUB_ACTIONS === "true" });
    const market = await loadMarket(holdings, env.BENCHMARK_SYMBOL.trim(), fetchChart, { pause, snapshots, now, calendars });
    const completedThrough = lastCompletedSessionDate(market.benchmarkChart, now);
    const reason = env.REBALANCE_REASON && env.REBALANCE_REASON !== "none" ? env.REBALANCE_REASON : null;

    const result = updatePublicData({
      ...data,
      buckets: data.portfolio.buckets,
      holdings,
      market,
      completedThrough,
      today: sessionDate(now, market.benchmarkChart.timeZone),
      rebalance: reason ? { reason, note: (env.REBALANCE_NOTE ?? "").trim() } : undefined,
    });

    const next = {
      portfolio: { ...data.portfolio, inceptionDate: data.portfolio.inceptionDate ?? result.performance[0].date },
      performance: result.performance,
      weights: result.weights,
      rebalances: result.rebalances,
    };
    // 写盘前先过一遍白名单，任何多出来的字段都不允许落进公开仓库
    const problems = validatePublicData(next);
    if (problems.length > 0) throw new Error(`公开数据校验失败：${problems.join("；")}`);
    await writeData(dataDir, next);

    log(
      result.addedDates.length > 0
        ? `公开数据已更新到 ${result.addedDates.at(-1)}，新增 ${result.addedDates.length} 个交易日`
        : `公开数据已是最新（${completedThrough}）`,
    );
    if (reason) log(`已记录调仓事件（${reason}）`);
    return 0;
  } catch (error) {
    // 错误信息都来自本仓库代码，已保证不含代码和数值；未知错误只打印通用提示
    const message = error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : "未知错误";
    log(`更新失败：${message}`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runUpdate();
}

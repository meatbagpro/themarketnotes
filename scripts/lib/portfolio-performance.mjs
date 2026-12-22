// 公开收益数据的计算逻辑（纯函数，不做网络请求）。
//
// 隐私约束：持仓代码、股数、金额只存在于 GitHub Secret 和内存里。
// 本文件抛出的所有错误都会进入公开的 Actions 日志，所以错误信息只能用「持仓 #序号」指代持仓，
// 不能拼接代码、分组名或任何数值。

export const REBALANCE_REASONS = ["band_breach", "new_cash", "target_change", "manual"];

const INDEX_DECIMALS = 4;
// Yahoo 在除息后才登记分红（复权价也随之调整），所以每次运行都重算最近一段的收益指数，
// 否则除息当天的价格下跳会被永久记成亏损。
// 登记可能晚一周以上（实测除息 7 个交易日后仍未登记），5 个交易日的窗口会漏掉，
// 所以窗口取 25 个交易日（约一个月），fetchDailyChart 默认取 3 个月行情，足够覆盖
const RECOMPUTE_RECENT_SESSIONS = 25;
const WEIGHT_DECIMALS = 1;
// 收盘后再等 20 分钟才把当天 K 线当作收盘价（留出收盘集合竞价和数据延迟）
export const SESSION_SETTLE_SECONDS = 20 * 60;

const round = (value, decimals) => Number(value.toFixed(decimals));

export function parseHoldingsSecret(raw, bucketIds) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("PORTFOLIO_HOLDINGS 不是合法 JSON");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("PORTFOLIO_HOLDINGS 必须是非空数组");
  }
  const holdings = parsed.map((holding, index) => {
    const label = `持仓 #${index + 1}`;
    if (typeof holding?.symbol !== "string" || holding.symbol.trim() === "") {
      throw new Error(`${label} 缺少 symbol`);
    }
    if (!bucketIds.includes(holding.bucket)) {
      throw new Error(`${label} 的 bucket 不在 portfolio.json 的类别里`);
    }
    if (typeof holding.shares !== "number" || !(holding.shares >= 0)) {
      throw new Error(`${label} 的 shares 必须是非负数`);
    }
    return { symbol: holding.symbol.trim(), bucket: holding.bucket, shares: holding.shares };
  });
  // 临时持仓（如待转换的同类 ETF）清仓后股数填 0；
  // 之前要求必须 > 0，填 0 会让当天更新失败。股数为 0 的直接忽略，也不再去取它的行情
  const heldHoldings = holdings.filter((holding) => holding.shares > 0);
  if (heldHoldings.length === 0) throw new Error("PORTFOLIO_HOLDINGS 里没有任何股数大于 0 的持仓");
  return heldHoldings;
}

// 交易日历、收盘时间都取自基准行情本身（交易所时区、当日收盘时间），代码里不写死任何市场：
// 写死时区会暴露基准所在市场
export function sessionDate(now, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

// 以基准的 K 线日期作为交易日历；盘中运行时当天的 K 线是实时价，不能当收盘价。
// 当天只有过了收盘时间 SESSION_SETTLE_SECONDS 之后才算完成；拿不到收盘时间时按未完成处理
export function lastCompletedSessionDate(benchmarkChart, now) {
  const today = sessionDate(now, benchmarkChart.timeZone);
  const todayClosed =
    benchmarkChart.sessionEnd > 0 &&
    sessionDate(new Date(benchmarkChart.sessionEnd * 1000), benchmarkChart.timeZone) === today &&
    now.getTime() / 1000 >= benchmarkChart.sessionEnd + SESSION_SETTLE_SECONDS;
  const isCompleted = (date) => date < today || (date === today && todayClosed);
  const completed = benchmarkChart.bars
    .map((bar) => bar.date)
    .filter(isCompleted);
  const missing = benchmarkChart.missingDates?.find((date) => isCompleted(date) && date > (completed.at(-1) ?? ""));
  if (missing) throw new Error(`基准在 ${missing} 缺少收盘行情`);
  return completed.at(-1) ?? null;
}

// 取某日（含）之前最近的一根 K 线：各市场假期不同，某个市场休市时沿用前一收盘价
function barOnOrBefore(chart, date) {
  let found = null;
  for (const bar of chart?.bars ?? []) {
    if (bar.date <= date && (found === null || bar.date > found.date)) found = bar;
  }
  // 有交易日记录却缺价时不能按休市沿用前收。更早且已被有效报价覆盖的缺口不影响本次估值。
  if (found && found.date === chart.unsettledDate) return null;
  if (chart?.missingDates?.some((gap) => gap <= date && (!found || gap > found.date))) return null;
  return found;
}

function usdRateOn(currency, date, usdRateCharts) {
  if (currency === "USD") return 1;
  const bar = barOnOrBefore(usdRateCharts[currency], date);
  // 币种也会暗示上市地，日志里不写具体币种
  if (!bar || !(bar.close > 0)) throw new Error(`缺少外币持仓的汇率（${date}）`);
  return bar.close;
}

// 返回各类别在某日收盘时的市值（只在内存里使用，绝不写出）
function bucketValuesOn(date, holdings, market, buckets) {
  const values = Object.fromEntries(buckets.map((bucket) => [bucket.id, 0]));
  holdings.forEach((holding, index) => {
    const chart = market.holdingCharts[index];
    const bar = barOnOrBefore(chart, date);
    if (!bar || !(bar.close > 0)) throw new Error(`持仓 #${index + 1} 在 ${date} 之前没有有效收盘价`);
    values[holding.bucket] += holding.shares * bar.close * usdRateOn(chart.currency, date, market.usdRateCharts);
  });
  return values;
}

/**
 * 组合在 previousDate → date 之间的总回报倍数：按前一日实际市值加权，各持仓用复权价的涨幅。
 * 以前直接用收盘价市值之比，派息 ETF 除息日的价格下跳会被算成亏损，
 * 而基准用的是复权价，两者口径不一致。汇率变动仍按两日汇率之比计入。
 */
function portfolioTotalReturnRatio(date, previousDate, holdings, market) {
  let previousValue = 0;
  let grownValue = 0;
  holdings.forEach((holding, index) => {
    const chart = market.holdingCharts[index];
    const bar = barOnOrBefore(chart, date);
    const previousBar = barOnOrBefore(chart, previousDate);
    if (!bar || !previousBar || !(bar.adjClose > 0) || !(previousBar.adjClose > 0)) {
      throw new Error(`持仓 #${index + 1} 在 ${previousDate}–${date} 之间没有有效复权价`);
    }
    const previousRate = usdRateOn(chart.currency, previousDate, market.usdRateCharts);
    const rate = usdRateOn(chart.currency, date, market.usdRateCharts);
    const value = holding.shares * previousBar.close * previousRate;
    previousValue += value;
    grownValue += value * (bar.adjClose / previousBar.adjClose) * (rate / previousRate);
  });
  if (!(previousValue > 0)) throw new Error("组合市值为 0，无法计算收益");
  return grownValue / previousValue;
}

const sumValues = (values) => Object.values(values).reduce((sum, value) => sum + value, 0);

function weightsFrom(values, buckets) {
  const total = sumValues(values);
  if (!(total > 0)) throw new Error("组合市值为 0，无法计算权重");
  return Object.fromEntries(buckets.map((bucket) => [bucket.id, round((values[bucket.id] / total) * 100, WEIGHT_DECIMALS)]));
}

function benchmarkAdjCloseOn(date, market) {
  const bar = barOnOrBefore(market.benchmarkChart, date);
  if (bar?.date !== date || !(bar.adjClose > 0)) throw new Error(`基准在 ${date} 没有有效复权价`);
  return bar.adjClose;
}

/**
 * 把截至 completedThrough 的收盘数据追加到公开数据里。
 *
 * 收益用「当前持仓」逐日链式计算：每天的涨跌 = 当前持仓按上一记录日市值加权的复权总回报（含分红）。
 * 入金、出金和调仓只改变持仓本身，不会被算成收益，相当于按日的时间加权收益率。
 */
export function updatePublicData({
  performance,
  weights,
  rebalances,
  buckets,
  holdings,
  market,
  completedThrough,
  today,
  rebalance,
}) {
  const nextPerformance = [...performance];
  const nextWeights = [...weights];
  const nextRebalances = [...rebalances];
  const addedDates = [];

  if (rebalance && !REBALANCE_REASONS.includes(rebalance.reason)) {
    throw new Error(`调仓原因必须是 ${REBALANCE_REASONS.join(" / ")} 之一`);
  }
  if (!completedThrough) throw new Error("基准还没有任何已收盘的交易日");

  const sessionDates = market.benchmarkChart.bars.map((bar) => bar.date).filter((date) => date <= completedThrough);
  const missingSession = market.benchmarkChart.missingDates?.find(
    (date) => date > (performance.at(-1)?.date ?? completedThrough) && date <= completedThrough,
  );
  if (missingSession) throw new Error(`基准在 ${missingSession} 缺少收盘行情`);

  if (nextPerformance.length === 0) {
    nextPerformance.push({ date: completedThrough, index: 100, benchmarkIndex: 100 });
    nextWeights.push({ date: completedThrough, weights: weightsFrom(bucketValuesOn(completedThrough, holdings, market, buckets), buckets) });
    addedDates.push(completedThrough);
  } else {
    // 重算窗口：最近 RECOMPUTE_RECENT_SESSIONS 个点，但不动起始日（恒为 100），
    // 也不跨过最近一次调仓——旧股数没有保存，用新持仓重算调仓前的收益是错的。
    // 只重算收益指数（组合和基准）；过去的权重反映当时的持仓，保持不变。
    // 记录调仓的这次运行整段跳过：调仓事件还没写进 rebalances，而传进来的已经是新持仓，
    // 不跳过就会用新持仓改写调仓前几天的收益
    const lastRebalanceDate = rebalances.at(-1)?.date;
    let recomputeFrom = rebalance
      ? nextPerformance.length
      : Math.max(1, nextPerformance.length - RECOMPUTE_RECENT_SESSIONS);
    while (
      recomputeFrom < nextPerformance.length &&
      lastRebalanceDate &&
      nextPerformance[recomputeFrom - 1].date < lastRebalanceDate
    ) {
      recomputeFrom += 1;
    }
    for (let i = recomputeFrom; i < nextPerformance.length; i += 1) {
      const previous = nextPerformance[i - 1];
      const { date } = nextPerformance[i];
      nextPerformance[i] = {
        date,
        index: round(previous.index * portfolioTotalReturnRatio(date, previous.date, holdings, market), INDEX_DECIMALS),
        benchmarkIndex: round(
          previous.benchmarkIndex * (benchmarkAdjCloseOn(date, market) / benchmarkAdjCloseOn(previous.date, market)),
          INDEX_DECIMALS,
        ),
      };
    }

    for (const date of sessionDates) {
      const previous = nextPerformance.at(-1);
      if (date <= previous.date) continue;
      const portfolioRatio = portfolioTotalReturnRatio(date, previous.date, holdings, market);
      const benchmarkRatio = benchmarkAdjCloseOn(date, market) / benchmarkAdjCloseOn(previous.date, market);
      nextPerformance.push({
        date,
        index: round(previous.index * portfolioRatio, INDEX_DECIMALS),
        benchmarkIndex: round(previous.benchmarkIndex * benchmarkRatio, INDEX_DECIMALS),
      });
      nextWeights.push({ date, weights: weightsFrom(bucketValuesOn(date, holdings, market, buckets), buckets) });
      addedDates.push(date);
    }
  }

  if (rebalance) {
    // 旧股数不保存，所以「调仓前」取本次运行之前最后一条公开权重（它是用旧持仓算的）；
    // 不能用本次新追加的权重，那些已经是用新持仓算的
    const before = weights.at(-1)?.weights;
    if (!before) throw new Error("还没有任何历史权重，无法记录调仓前后对比");
    const after = weightsFrom(bucketValuesOn(completedThrough, holdings, market, buckets), buckets);
    nextRebalances.push({
      date: today,
      reason: rebalance.reason,
      note: rebalance.note ?? "",
      changes: buckets.map((bucket) => ({
        bucket: bucket.id,
        beforePercent: before[bucket.id],
        afterPercent: after[bucket.id],
      })),
    });
  }

  return { performance: nextPerformance, weights: nextWeights, rebalances: nextRebalances, addedDates };
}

// 直接请求 Yahoo 的 chart 接口取日 K 线。
// 不用 yahoo-finance2 之类的库：库会自己往控制台打印提示和校验警告，内容可能带上代码，
// 而公开仓库的 Actions 日志所有人可见。自己请求就能保证这里不输出任何东西，
// 失败时抛出的错误也不带代码和 URL，由调用方补上「持仓 #序号」。

import { SESSION_SETTLE_SECONDS, sessionDate } from "./portfolio-performance.mjs";

const MAX_ATTEMPTS = 3;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const localDate = (timestampSeconds, timeZone) => sessionDate(new Date(timestampSeconds * 1000), timeZone);

const isPrice = (value) => Number.isFinite(value) && value > 0;

function parseChart(body, symbol, now) {
  const result = body?.chart?.result?.[0];
  if (!result?.timestamp) throw new Error("行情接口没有返回 K 线");
  const timeZone = result.meta.exchangeTimezoneName;
  if (!timeZone || !result.meta.currency || (result.meta.symbol && result.meta.symbol !== symbol)) {
    throw new Error("行情信息不匹配");
  }
  const closes = result.indicators.quote[0].close;
  const adjCloses = result.indicators.adjclose?.[0]?.adjclose ?? (symbol.endsWith("=X") ? closes : []);
  const bars = result.timestamp.map((timestamp, index) => ({
    date: localDate(timestamp, timeZone),
    close: closes[index],
    adjClose: adjCloses[index],
  }));
  // Yahoo 对部分交易所，当天的日线收盘价经常一直是 null（收盘几小时后仍未填），
  // 而 meta.regularMarketPrice 已是当天收盘价。以前直接丢掉空 K 线，导致当天沿用了上一交易日的价格
  // 只用同日的最新报价补最后一根，历史空 K 线必须保留日期以区别于休市。
  const last = bars.at(-1);
  const metaDate = result.meta.regularMarketTime ? localDate(result.meta.regularMarketTime, timeZone) : null;
  const sessionEnd = result.meta.currentTradingPeriod?.regular?.end ?? null;
  const today = sessionDate(now, timeZone);
  const settled = sessionEnd && localDate(sessionEnd, timeZone) === today &&
    now.getTime() / 1000 >= sessionEnd + SESSION_SETTLE_SECONDS;
  const confirmed = metaDate && (metaDate < today || (settled && result.meta.regularMarketTime >= sessionEnd));
  if (confirmed && last?.date === metaDate && !isPrice(last.close) && isPrice(result.meta.regularMarketPrice)) {
    // 当天的复权价就等于收盘价（复权只调整更早的价格）
    last.close = result.meta.regularMarketPrice;
    last.adjClose = result.meta.regularMarketPrice;
  }
  const eventDates = (events) => Object.values(events ?? {}).map((event) => localDate(event.date, timeZone));
  const complete = (bar) => isPrice(bar.close) && isPrice(bar.adjClose);
  return {
    currency: result.meta.currency,
    exchangeName: result.meta.exchangeName,
    timeZone,
    // 当前（或最近）交易日的收盘时间（秒），用来判断当天 K 线是否已收盘
    sessionEnd,
    unsettledDate: settled || symbol.endsWith("=X") ? null : today,
    dividendDates: eventDates(result.events?.dividends),
    splitDates: eventDates(result.events?.splits),
    missingDates: bars.filter((bar) => !complete(bar)).map((bar) => bar.date),
    unadjustedCloses: Object.fromEntries(
      bars.filter((bar) => isPrice(bar.close) && !complete(bar)).map((bar) => [bar.date, bar.close]),
    ),
    bars: bars.filter(complete),
  };
}

export async function fetchDailyChart(symbol, { range = "3mo", fetchImpl = fetch, now = new Date() } = {}) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d&events=div%2Csplits`;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return parseChart(await response.json(), symbol, now);
    } catch (error) {
      if (attempt === MAX_ATTEMPTS) {
        // 只保留状态码一类的信息，丢掉可能含 URL（即代码）的原始错误
        const reason = /^HTTP \d+$/.test(error.message) ? error.message : "请求或解析失败";
        throw new Error(`取行情失败（${reason}）`);
      }
      // 随机退避，避免固定节奏重试被限流
      await pause(1000 * attempt + Math.floor(Math.random() * 1000));
    }
  }
  throw new Error("取行情失败");
}

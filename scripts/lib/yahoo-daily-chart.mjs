// 直接请求 Yahoo 的 chart 接口取日 K 线。
// 不用 yahoo-finance2 之类的库：库会自己往控制台打印提示和校验警告，内容可能带上代码，
// 而公开仓库的 Actions 日志所有人可见。自己请求就能保证这里不输出任何东西，
// 失败时抛出的错误也不带代码和 URL，由调用方补上「持仓 #序号」。

const MAX_ATTEMPTS = 3;

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function localDate(timestampSeconds, timeZone) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(
    new Date(timestampSeconds * 1000),
  );
}

function parseChart(body) {
  const result = body?.chart?.result?.[0];
  if (!result?.timestamp) throw new Error("行情接口没有返回 K 线");
  const timeZone = result.meta.exchangeTimezoneName;
  const closes = result.indicators.quote[0].close;
  const adjCloses = result.indicators.adjclose?.[0]?.adjclose ?? closes;
  const bars = result.timestamp.map((timestamp, index) => ({
    date: localDate(timestamp, timeZone),
    close: closes[index],
    adjClose: adjCloses[index],
  }));
  // Yahoo 对部分交易所，当天的日线收盘价经常一直是 null（收盘几小时后仍未填），
  // 而 meta.regularMarketPrice 已是当天收盘价。以前直接丢掉空 K 线，导致当天沿用了上一交易日的价格
  // （2026-11-30 的数据点因此计错）。只补 regularMarketTime 同一天的那根，其余空 K 线仍丢掉
  const last = bars.at(-1);
  const metaDate = result.meta.regularMarketTime ? localDate(result.meta.regularMarketTime, timeZone) : null;
  if (last && !(last.close > 0) && metaDate === last.date && result.meta.regularMarketPrice > 0) {
    // 当天的复权价就等于收盘价（复权只调整更早的价格）
    last.close = result.meta.regularMarketPrice;
    last.adjClose = result.meta.regularMarketPrice;
  }
  return {
    currency: result.meta.currency,
    timeZone,
    // 当前（或最近）交易日的收盘时间（秒），用来判断当天 K 线是否已收盘
    sessionEnd: result.meta.currentTradingPeriod?.regular?.end ?? null,
    bars: bars.filter((bar) => bar.close > 0),
  };
}

export async function fetchDailyChart(symbol, { range = "3mo", fetchImpl = fetch } = {}) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=1d`;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetchImpl(url, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return parseChart(await response.json());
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

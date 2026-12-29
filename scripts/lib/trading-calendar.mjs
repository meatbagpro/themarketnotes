// 日历按行情源的交易所标识分组。不同市场即使时区相同也可能在不同日期休市。
export function readMarketClosures(raw, { required = false } = {}) {
  if (raw === undefined && !required) return null;
  try {
    const calendars = JSON.parse(raw);
    if (!calendars || typeof calendars !== "object" || Array.isArray(calendars)) throw new Error();
    const result = new Map();
    for (const [exchange, dates] of Object.entries(calendars)) {
      if (!exchange.trim() || !Array.isArray(dates)) throw new Error();
      for (const date of dates) {
        if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            new Date(date).toISOString().slice(0, 10) !== date) throw new Error();
      }
      result.set(exchange, new Set(dates));
    }
    if (!result.size) throw new Error();
    return result;
  } catch {
    throw new Error("休市日历配置无效");
  }
}

export function isClosedSession(closedDates, date) {
  if (!closedDates) return false;
  const weekday = new Date(date).getUTCDay();
  return weekday === 0 || weekday === 6 || closedDates.has(date);
}

// 行情源在休市日也可能给出完整日线。先过滤，再选择复权参考点和补录快照。
export function applyTradingCalendar(chart, calendars) {
  if (!calendars) return chart;
  const closedDates = calendars.get(chart.exchangeName);
  if (!closedDates) throw new Error("交易所未配置休市日历");
  const open = date => !isClosedSession(closedDates, date);
  return {
    ...chart,
    closedDates,
    bars: chart.bars.filter(bar => open(bar.date)),
    missingDates: (chart.missingDates ?? []).filter(open),
  };
}

// 页面上的统计指标，全部从公开的收益指数推导，不需要任何金额数据

const TRADING_DAYS_PER_YEAR = 252;
// 样本太少时年化波动率没有意义，宁可不显示
export const MIN_POINTS_FOR_VOLATILITY = 20;

export function totalReturnPercent(points, key = "index") {
  if (points.length === 0) return null;
  return (points.at(-1)[key] / points[0][key] - 1) * 100;
}

export function maxDrawdownPercent(points, key = "index") {
  let peak = -Infinity;
  let worst = 0;
  for (const point of points) {
    peak = Math.max(peak, point[key]);
    worst = Math.min(worst, (point[key] / peak - 1) * 100);
  }
  return points.length === 0 ? null : worst;
}

export function annualizedVolatilityPercent(points, key = "index") {
  if (points.length < MIN_POINTS_FOR_VOLATILITY) return null;
  const returns = points.slice(1).map((point, i) => Math.log(point[key] / points[i][key]));
  const mean = returns.reduce((sum, r) => sum + r, 0) / returns.length;
  const variance = returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1);
  return Math.sqrt(variance * TRADING_DAYS_PER_YEAR) * 100;
}

export function yearToDateReturnPercent(points, key = "index") {
  if (points.length === 0) return null;
  const year = points.at(-1).date.slice(0, 4);
  // 以去年最后一个记录点为基数；起始日就在今年时，以起始日为基数
  const base = points.filter((point) => point.date.slice(0, 4) < year).at(-1) ?? points[0];
  return (points.at(-1)[key] / base[key] - 1) * 100;
}

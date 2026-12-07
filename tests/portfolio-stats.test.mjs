import { describe, expect, test } from "bun:test";
import {
  annualizedVolatilityPercent,
  maxDrawdownPercent,
  MIN_POINTS_FOR_VOLATILITY,
  totalReturnPercent,
  yearToDateReturnPercent,
} from "../site/assets/portfolio-stats.mjs";

const series = (values, startDate = "2026-01-01") =>
  values.map((index, i) => {
    const date = new Date(`${startDate}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + i);
    return { date: date.toISOString().slice(0, 10), index };
  });

describe("portfolio stats", () => {
  test("累计收益", () => {
    expect(totalReturnPercent(series([100, 110, 121]))).toBeCloseTo(21, 10);
    expect(totalReturnPercent([])).toBeNull();
  });

  test("最大回撤取从前高到之后最低点的最大跌幅", () => {
    expect(maxDrawdownPercent(series([100, 120, 90, 130, 117]))).toBeCloseTo(-25, 10);
    expect(maxDrawdownPercent(series([100, 101, 102]))).toBe(0);
  });

  test("样本不足时不给年化波动率", () => {
    expect(annualizedVolatilityPercent(series(Array(MIN_POINTS_FOR_VOLATILITY - 1).fill(100)))).toBeNull();
  });

  test("年化波动率 = 日对数收益标准差 × √252", () => {
    // 交替 +1% / -1%：对数收益 ±ln(1.01) 附近，标准差约 0.01
    const values = [100];
    for (let i = 1; i < 41; i += 1) values.push(values[i - 1] * (i % 2 ? 1.01 : 1 / 1.01));
    const expected = Math.sqrt(252) * Math.log(1.01) * Math.sqrt(40 / 39) * 100;
    expect(annualizedVolatilityPercent(series(values))).toBeCloseTo(expected, 8);
  });

  test("年初至今以去年最后一个点为基数", () => {
    const points = [
      { date: "2026-12-30", index: 100 },
      { date: "2026-12-31", index: 110 },
      { date: "2027-01-04", index: 121 },
    ];
    expect(yearToDateReturnPercent(points)).toBeCloseTo(10, 10);
    expect(yearToDateReturnPercent(points.slice(0, 2))).toBeCloseTo(10, 10);
  });
});

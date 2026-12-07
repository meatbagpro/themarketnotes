import { describe, expect, test } from "bun:test";
import { findForbiddenTerms, validatePublicData } from "../scripts/lib/public-data-guard.mjs";

const portfolio = {
  inceptionDate: "2026-11-27",
  benchmark: { id: "equity_index", label: "股票指数" },
  buckets: [
    { id: "equity", label: "股票", targetPercent: 60, bandPercent: 5 },
    { id: "bonds", label: "债券", targetPercent: 40, bandPercent: 5 },
  ],
};

const clean = () => ({
  portfolio: structuredClone(portfolio),
  performance: [{ date: "2026-11-27", index: 100, benchmarkIndex: 100 }],
  weights: [{ date: "2026-11-27", weights: { equity: 60.2, bonds: 39.8 } }],
  rebalances: [
    {
      date: "2026-11-28",
      reason: "band_breach",
      note: "股票超出区间",
      changes: [{ bucket: "equity", beforePercent: 66, afterPercent: 60 }],
    },
  ],
});

describe("validatePublicData", () => {
  test("干净的数据通过", () => {
    expect(validatePublicData(clean())).toEqual([]);
  });

  test("多出任何字段都拒绝（如 valueUsd、shares）", () => {
    const data = clean();
    data.performance[0].valueUsd = 123456;
    data.rebalances[0].changes[0].shares = 10;
    const problems = validatePublicData(data);
    expect(problems.some((p) => p.includes("performance[0]") && p.includes("valueUsd"))).toBe(true);
    expect(problems.some((p) => p.includes("rebalances[0].changes[0]") && p.includes("shares"))).toBe(true);
  });

  test("权重里出现未定义的类别拒绝", () => {
    const data = clean();
    data.weights[0].weights.FAKESYM = 1;
    expect(validatePublicData(data).some((p) => p.includes("FAKESYM"))).toBe(true);
  });

  test("权重超出 0–100 拒绝（防止把金额误写成权重）", () => {
    const data = clean();
    data.weights[0].weights.equity = 52340.5;
    expect(validatePublicData(data).length).toBeGreaterThan(0);
  });

  test("调仓说明里出现货币符号或股数字样拒绝", () => {
    for (const note of ["买入 $5000", "卖了 30 股", "sold 30 shares", "£200", "€1k"]) {
      const data = clean();
      data.rebalances[0].note = note;
      expect(validatePublicData(data).some((p) => p.includes("note"))).toBe(true);
    }
  });

  test("日期格式不对拒绝", () => {
    const data = clean();
    data.performance[0].date = "2026-11-27T21:00:00Z";
    expect(validatePublicData(data).some((p) => p.includes("date"))).toBe(true);
  });
});

describe("findForbiddenTerms", () => {
  const files = [
    { path: "site/index.html", content: "<h1>组合</h1> 黄金 ABC" },
    { path: "site/data/rebalances.json", content: '{"note":"加仓 fakebroker"}' },
  ];

  test("命中禁用词时只报告序号和文件，不回显禁用词本身", () => {
    const hits = findForbiddenTerms(files, "FakeBroker, NOPE");
    expect(hits).toEqual(["第 1 个禁用词出现在 site/data/rebalances.json"]);
    expect(hits.join("")).not.toMatch(/fakebroker/i);
  });

  test("按整词匹配，避免 ABC 误伤 ABCX 之类的子串，也不会漏掉标点相邻的情况", () => {
    expect(findForbiddenTerms([{ path: "a", content: "ABCX" }], "ABC")).toEqual([]);
    expect(findForbiddenTerms([{ path: "a", content: "(ABC)" }], "ABC")).toEqual(["第 1 个禁用词出现在 a"]);
    expect(findForbiddenTerms([{ path: "a", content: "x.y" }], "X.Y")).toEqual(["第 1 个禁用词出现在 a"]);
  });

  test("禁用词列表为空时不报", () => {
    expect(findForbiddenTerms(files, "")).toEqual([]);
    expect(findForbiddenTerms(files, undefined)).toEqual([]);
  });
});

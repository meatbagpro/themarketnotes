// 公开数据的白名单校验和禁用词扫描。
//
// 校验用白名单：每个对象只允许列出的字段，多出任何字段（比如 valueUsd、shares）都算失败，
// 这样以后改计算脚本时即使不小心把金额带进数据，也会在提交前被拦下。
// 禁用词（持仓代码、券商名）从 Secret 传入，不能写进仓库——写进来就等于公开了清单本身。

import { REBALANCE_REASONS } from "./portfolio-performance.mjs";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
// 调仓说明是手填的自由文本，拦下最常见的金额和股数写法
const NOTE_FORBIDDEN_PATTERN = /[$£€¥]|\bUSD\b|\bshares?\b|\d\s*股/i;

function checkKeys(object, allowedKeys, path, problems) {
  if (object === null || typeof object !== "object" || Array.isArray(object)) {
    problems.push(`${path} 必须是对象`);
    return false;
  }
  for (const key of Object.keys(object)) {
    if (!allowedKeys.includes(key)) problems.push(`${path} 含有不允许的字段 ${key}`);
  }
  return true;
}

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isPercent = (value) => isNumber(value) && value >= 0 && value <= 100;

function checkDate(value, path, problems) {
  if (typeof value !== "string" || !DATE_PATTERN.test(value)) problems.push(`${path}.date 必须是 YYYY-MM-DD`);
}

function checkArray(value, path, problems) {
  if (!Array.isArray(value)) {
    problems.push(`${path} 必须是数组`);
    return [];
  }
  return value;
}

export function validatePublicData({ portfolio, performance, weights, rebalances }) {
  const problems = [];

  checkKeys(portfolio, ["inceptionDate", "benchmark", "buckets"], "portfolio", problems);
  if (portfolio.inceptionDate !== null) checkDate(portfolio.inceptionDate, "portfolio.inceptionDate", problems);
  checkKeys(portfolio.benchmark, ["id", "label"], "portfolio.benchmark", problems);
  const bucketIds = [];
  checkArray(portfolio.buckets, "portfolio.buckets", problems).forEach((bucket, index) => {
    const path = `portfolio.buckets[${index}]`;
    if (!checkKeys(bucket, ["id", "label", "targetPercent", "bandPercent"], path, problems)) return;
    bucketIds.push(bucket.id);
    if (!isPercent(bucket.targetPercent) || !isPercent(bucket.bandPercent)) problems.push(`${path} 的目标或区间不是 0–100 的数`);
  });

  checkArray(performance, "performance", problems).forEach((point, index) => {
    const path = `performance[${index}]`;
    if (!checkKeys(point, ["date", "index", "benchmarkIndex"], path, problems)) return;
    checkDate(point.date, path, problems);
    if (!isNumber(point.index) || !isNumber(point.benchmarkIndex)) problems.push(`${path} 的指数必须是数字`);
  });

  checkArray(weights, "weights", problems).forEach((point, index) => {
    const path = `weights[${index}]`;
    if (!checkKeys(point, ["date", "weights"], path, problems)) return;
    checkDate(point.date, path, problems);
    if (!checkKeys(point.weights, bucketIds, `${path}.weights`, problems)) return;
    for (const [bucket, value] of Object.entries(point.weights)) {
      if (!isPercent(value)) problems.push(`${path}.weights.${bucket} 必须是 0–100 的百分比`);
    }
  });

  checkArray(rebalances, "rebalances", problems).forEach((event, index) => {
    const path = `rebalances[${index}]`;
    if (!checkKeys(event, ["date", "reason", "note", "changes"], path, problems)) return;
    checkDate(event.date, path, problems);
    if (!REBALANCE_REASONS.includes(event.reason)) problems.push(`${path}.reason 不在允许列表里`);
    if (typeof event.note !== "string") problems.push(`${path}.note 必须是字符串`);
    else if (NOTE_FORBIDDEN_PATTERN.test(event.note)) problems.push(`${path}.note 疑似包含金额或股数`);
    checkArray(event.changes, `${path}.changes`, problems).forEach((change, changeIndex) => {
      const changePath = `${path}.changes[${changeIndex}]`;
      if (!checkKeys(change, ["bucket", "beforePercent", "afterPercent"], changePath, problems)) return;
      if (!bucketIds.includes(change.bucket)) problems.push(`${changePath}.bucket 不是已定义的类别`);
      if (!isPercent(change.beforePercent) || !isPercent(change.afterPercent)) problems.push(`${changePath} 的权重必须是 0–100 的百分比`);
    });
  });

  return problems;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 报告里只写禁用词的序号：GitHub 只会遮蔽整个 Secret 的原文，单个词被打印出来不会被遮蔽
export function findForbiddenTerms(files, rawTerms) {
  const terms = (rawTerms ?? "")
    .split(/[,\n]/)
    .map((term) => term.trim())
    .filter(Boolean);
  const hits = [];
  terms.forEach((term, termIndex) => {
    // 用「前后不是字母数字」代替 \b，这样含点号的代码（如 X.Y）也能整词匹配
    const pattern = new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(term)}(?![A-Za-z0-9])`, "i");
    for (const file of files) {
      if (pattern.test(file.content)) hits.push(`第 ${termIndex + 1} 个禁用词出现在 ${file.path}`);
    }
  });
  return hits;
}

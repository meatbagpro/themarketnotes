import { createDecipheriv, privateDecrypt } from "node:crypto";
import { sessionDate } from "./portfolio-performance.mjs";
import { isClosedSession } from "./trading-calendar.mjs";

// 公开的工作流输入只接收紧凑 JWE。私钥只在计算步骤中可用。
export function readClosingSnapshots(envelope, privateKey) {
  if (!envelope) return [];
  try {
    const parts = envelope.split(".");
    if (parts.length !== 5 || parts.some((part) => !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error();
    const [header, wrappedKey, iv, ciphertext, tag] = parts.map((part) => Buffer.from(part, "base64url"));
    if (header.toString() !== '{"alg":"RSA-OAEP-256","enc":"A256GCM"}' || iv.length !== 12 || tag.length !== 16) {
      throw new Error();
    }
    const key = privateDecrypt({ key: privateKey, oaepHash: "sha256" }, wrappedKey);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(parts[0]));
    decipher.setAuthTag(tag);
    const rows = JSON.parse(Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString());
    if (!Array.isArray(rows)) throw new Error();
    return rows;
  } catch {
    throw new Error("收盘快照校验失败");
  }
}

// Yahoo 的历史 close 已按拆股调整，原始快照没有。分红也会改变 adjClose / close。
// 仅使用缺口两侧独立的 Yahoo 报价，连续缺口之间不能相互作证。
function adjustmentFactor(chart, date) {
  const before = chart.bars.findLast((bar) => bar.date < date);
  const after = chart.bars.find((bar) => bar.date > date);
  if (!before || !after || chart.splitDates.some((day) => day > before.date)) return null;
  if (chart.dividendDates.some((day) => day > before.date && day <= after.date)) return null;
  const left = before.adjClose / before.close;
  const right = after.adjClose / after.close;
  if (!Number.isFinite(left) || !Number.isFinite(right) || !(left > 0 && right > 0) || Math.abs(left - right) > left * 1e-6) return null;
  return left;
}

export function restoreClosingSnapshots(chart, symbol, snapshots, now) {
  if (!snapshots.length) return chart;
  const byDate = new Map();
  const today = sessionDate(now, chart.timeZone);
  const earliest = sessionDate(new Date(now.getTime() - 59 * 86400000), chart.timeZone);
  for (const row of snapshots) {
    if (row?.symbol !== symbol || row.currency !== chart.currency) continue;
    const date = row.sessionDate;
    if (typeof date !== "string" || date < earliest || date > today) continue;
    if (isClosedSession(chart.closedDates, date)) continue;
    const timestamp = Date.parse(row.marketTime);
    const valid = Number.isFinite(timestamp) && timestamp <= now.getTime() &&
      new Date(timestamp).toISOString() === row.marketTime && sessionDate(new Date(timestamp), chart.timeZone) === date &&
      Number.isFinite(row.closePrice) && row.closePrice > 0;
    const conflict = byDate.has(date) && byDate.get(date) !== row.closePrice;
    byDate.set(date, valid && !conflict ? row.closePrice : null);
  }

  const bars = [...chart.bars];
  const missing = new Set(chart.missingDates);
  for (const [date, snapshotPrice] of byDate) {
    // 完整日线优先。快照也能证明 Yahoo 整行缺失的那天确实开过市。
    if (chart.bars.some((bar) => bar.date === date)) continue;
    const factor = adjustmentFactor(chart, date);
    const close = chart.unadjustedCloses?.[date] ?? snapshotPrice;
    if (!snapshotPrice || !factor || !Number.isFinite(close * factor) || Math.abs(close - snapshotPrice) > close * 1e-6) {
      missing.add(date);
      continue;
    }
    bars.push({ date, close, adjClose: close * factor });
    missing.delete(date);
  }
  bars.sort((a, b) => a.date.localeCompare(b.date));
  return { ...chart, bars, missingDates: [...missing] };
}

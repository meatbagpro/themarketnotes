import { describe, expect, test } from "bun:test";
import { createCipheriv, generateKeyPairSync, publicEncrypt, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readClosingSnapshots, restoreClosingSnapshots } from "../scripts/lib/closing-snapshots.mjs";
import { runUpdate } from "../scripts/update-public-data.mjs";

const now = new Date("2026-11-30T23:00:00Z");
const snapshot = {
  symbol: "FAKEEQ", sessionDate: "2026-11-26", currency: "USD",
  marketTime: "2026-11-27T01:00:00.000Z", closePrice: 120,
};
const next = { ...snapshot, sessionDate: "2026-11-27", marketTime: "2026-11-28T01:00:00.000Z", closePrice: 130 };
const chart = {
  timeZone: "Etc/GMT+5", currency: "USD", dividendDates: [], splitDates: [],
  bars: [
    { date: "2026-11-25", close: 100, adjClose: 95 },
    { date: "2026-11-30", close: 140, adjClose: 133 },
  ],
  missingDates: [snapshot.sessionDate, next.sessionDate],
};
const restore = (rows, overrides = {}, at = now) =>
  restoreClosingSnapshots({ ...chart, ...overrides }, snapshot.symbol, rows, at);

describe("历史收盘快照", () => {
  test("连续缺口按交易所当地日期补齐，沿用两边一致的复权因子，重复快照不重复计入", () => {
    const result = restore([next, snapshot, snapshot]);
    expect(result.missingDates).toEqual([]);
    expect(result.bars).toEqual([
      chart.bars[0],
      { date: snapshot.sessionDate, close: 120, adjClose: 114 },
      { date: next.sessionDate, close: 130, adjClose: 123.5 },
      chart.bars[1],
    ]);
    expect(chart.bars).toHaveLength(2);
    expect(restoreClosingSnapshots(result, snapshot.symbol, [snapshot, next], now)).toEqual(result);
  });

  test("正式行情优先，已恢复的 Yahoo 收盘和复权价都不改写", () => {
    const corrected = { date: snapshot.sessionDate, close: 121, adjClose: 115 };
    const bars = [chart.bars[0], corrected, chart.bars[1]];
    expect(restore([snapshot], { missingDates: [], bars }).bars).toEqual(bars);
  });

  test("只缺复权价时保留正式收盘价，原价与快照冲突时停止补缺", () => {
    const withPrice = (price) => restore([snapshot], { unadjustedCloses: { [snapshot.sessionDate]: price } });
    expect(withPrice(120.000001).bars[1].close).toBe(120.000001);
    expect(withPrice(110).missingDates).toEqual(chart.missingDates);
  });

  test("有快照能识别完全漏掉的日线，没有交易记录的休市日不强补", () => {
    const result = restore([snapshot], { missingDates: [] });
    expect(result.bars.map((bar) => bar.date)).toEqual(["2026-11-25", "2026-11-26", "2026-11-30"]);
    expect(result.missingDates).toEqual([]);
  });

  test("旧快照不能把已确认的全天休市重新变成交易日", () => {
    const result = restore([snapshot, next], { missingDates: [], closedDates: new Set([snapshot.sessionDate]) });
    expect(result.bars.map(bar => bar.date)).toEqual(["2026-11-25", "2026-11-27", "2026-11-30"]);
    expect(result.missingDates).toEqual([]);
  });

  for (const replacement of [
    { symbol: "FAKEBD" }, { currency: "EUR" }, { marketTime: "invalid" }, { marketTime: next.marketTime },
    { closePrice: 0 }, { closePrice: -1 }, { closePrice: Infinity }, { closePrice: "120" },
  ]) {
    test("拒绝错配或无效的快照 " + JSON.stringify(replacement), () => {
      expect(restore([{ ...snapshot, ...replacement }])).toEqual(chart);
    });
  }

  test("冲突报价、过期快照和未来时间均不用于补缺", () => {
    expect(restore([snapshot, { ...snapshot, closePrice: 101 }, snapshot])).toEqual(chart);
    expect(restore([snapshot], {}, new Date("2027-01-25T18:00:00Z"))).toEqual(chart);
    expect(restore([snapshot], {}, new Date("2027-01-24T18:00:00Z")).bars).toHaveLength(3);
    expect(restore([snapshot], {}, new Date("2026-11-27T00:30:00Z"))).toEqual(chart);
  });

  test("两侧因子不一致、缺边、跨分红或后续有拆股时保留缺口", () => {
    for (const overrides of [
      { bars: [chart.bars[0], { ...chart.bars[1], adjClose: 139 }] },
      { bars: [chart.bars[0]] }, { bars: [chart.bars[1]] },
      { dividendDates: ["2026-11-27"] }, { dividendDates: ["2026-11-30"] },
      { splitDates: ["2026-11-26"] }, { splitDates: ["2026-12-01"] },
    ]) {
      expect(restore([snapshot, next], overrides)).toEqual({ ...chart, ...overrides });
    }
  });
});

describe("私有快照解密", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  function seal(rows) {
    const key = randomBytes(32);
    const iv = randomBytes(12);
    const header = Buffer.from('{"alg":"RSA-OAEP-256","enc":"A256GCM"}').toString("base64url");
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(header));
    const data = Buffer.concat([cipher.update(JSON.stringify(rows)), cipher.final()]);
    const wrapped = publicEncrypt({ key: publicKey, oaepHash: "sha256" }, key);
    return [header, ...[wrapped, iv, data, cipher.getAuthTag()].map((value) => value.toString("base64url"))].join(".");
  }

  test("手动运行可留空，解密时不混用各批次数据", () => {
    expect(readClosingSnapshots("", "")).toEqual([]);
    const envelopes = [seal([snapshot]), seal([next])];
    const batches = envelopes.map((value) => readClosingSnapshots(value, privateKey));
    expect(batches).toEqual([[snapshot], [next]]);
    expect(envelopes.join("")).not.toContain(snapshot.symbol);
  });

  test("并发回放各自的快照，补齐历史并重复运行，缺一日时整批保留原文件", async () => {
    const dates = ["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-30"];
    const benchmark = {
      currency: "USD", timeZone: "UTC", sessionEnd: Date.UTC(2026, 10, 30, 21) / 1000,
      bars: dates.map((date) => ({ date, close: 500, adjClose: 500 })),
    };
    const replay = async (rows) => {
      const dataDir = await mkdtemp(join(tmpdir(), "closing-snapshot-replay-"));
      try {
        const initial = {
          portfolio: {
            inceptionDate: dates[0], benchmark: { id: "index", label: "基准" },
            buckets: [{ id: "equity", label: "股票", targetPercent: 100, bandPercent: 5 }],
          },
          performance: dates.slice(0, 3).map((date) => ({ date, index: 100, benchmarkIndex: 100 })),
          weights: dates.slice(0, 3).map((date) => ({ date, weights: { equity: 100 } })), rebalances: [],
        };
        for (const [name, data] of Object.entries(initial)) {
          await writeFile(join(dataDir, name + ".json"), JSON.stringify(data));
        }
        const logs = [];
        const run = () => runUpdate({
          env: {
            PORTFOLIO_HOLDINGS: JSON.stringify([{ symbol: snapshot.symbol, bucket: "equity", shares: 10 }]),
            BENCHMARK_SYMBOL: "FAKEINDEX", CLOSING_SNAPSHOTS: seal(rows), CLOSING_SNAPSHOT_PRIVATE_KEY: privateKey,
          },
          dataDir, now, pause: async () => {}, log: (message) => logs.push(message),
          fetchChart: async (symbol) => symbol === snapshot.symbol ? chart : benchmark,
        });
        const read = () => Promise.all(Object.keys(initial).map((name) => readFile(join(dataDir, name + ".json"), "utf8")));
        const before = await read();
        const status = await run();
        const after = await read();
        expect(await run()).toBe(status);
        expect(await read()).toEqual(after);
        expect([...logs, ...after].join(" ")).not.toMatch(/FAKE|PRIVATE KEY|marketTime|closePrice/);
        return { status, unchanged: JSON.stringify(before) === JSON.stringify(after), indices: JSON.parse(after[1]).map((point) => point.index) };
      } finally {
        await rm(dataDir, { recursive: true, force: true });
      }
    };
    const [success, incomplete] = await Promise.all([replay([snapshot, next]), replay([next])]);
    expect(success).toEqual({ status: 0, unchanged: false, indices: [100, 120, 130, 140] });
    expect(incomplete).toEqual({ status: 1, unchanged: true, indices: [100, 100, 100] });
  });

  test("密文损坏、密钥缺失或内容无效时只返回脱敏错误", () => {
    const envelope = seal([snapshot]);
    const parts = envelope.split(".");
    parts[3] = (parts[3][0] === "A" ? "B" : "A") + parts[3].slice(1);
    for (const [value, key] of [[parts.join("."), privateKey], [envelope, ""], [seal(snapshot), privateKey], ["FAKEEQ", privateKey]]) {
      expect(() => readClosingSnapshots(value, key)).toThrow(/^收盘快照校验失败$/);
    }
  });
});

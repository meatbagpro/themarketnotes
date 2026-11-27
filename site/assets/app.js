import {
  annualizedVolatilityPercent,
  maxDrawdownPercent,
  totalReturnPercent,
  yearToDateReturnPercent,
} from "./portfolio-stats.mjs";

const { createChart, createSeriesMarkers, LineSeries } = window.LightweightCharts;

const BUCKET_COLORS = ["#1f6feb", "#d4a017", "#7c3aed", "#0f9d8a", "#db2777", "#64748b"];
const REASON_LABELS = {
  band_breach: "超出区间",
  new_cash: "新资金配置",
  target_change: "调整目标",
  manual: "手动调仓",
};

const loadJson = async (name) => {
  // 数据每天更新，避免浏览器和 CDN 缓存旧数据
  const response = await fetch(`data/${name}.json?ts=${Date.now()}`);
  if (!response.ok) throw new Error(`无法加载 ${name}.json`);
  return response.json();
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const formatSigned = (value, digits = 2) =>
  value === null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(digits)}%`;
const signClass = (value) => (value === null || value === 0 ? "" : value > 0 ? "positive" : "negative");

function chartOptions(container) {
  return {
    width: container.clientWidth,
    height: container.clientHeight,
    // 页脚已按 Lightweight Charts 许可要求注明 TradingView 出处，图内 logo 会挡住曲线，关闭
    layout: { background: { color: "transparent" }, textColor: "#6b7280", fontSize: 12, attributionLogo: false },
    grid: { vertLines: { color: "#f0eee8" }, horzLines: { color: "#f0eee8" } },
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false },
    crosshair: { mode: 0 },
    localization: { locale: "zh-CN" },
  };
}

function fitOnResize(chart, container) {
  new ResizeObserver(() => chart.applyOptions({ width: container.clientWidth })).observe(container);
}

function renderLegend(container, items) {
  container.replaceChildren(
    ...items.map(({ color, label }) => {
      const item = el("span");
      const swatch = el("span", "legend-swatch");
      swatch.style.background = color;
      item.append(swatch, label);
      return item;
    }),
  );
}

function renderEmpty(container, text) {
  container.replaceChildren(el("p", "empty", text));
}

function renderStats(container, performance) {
  const stats = [
    { label: "累计收益", value: totalReturnPercent(performance), sub: `自 ${performance[0]?.date ?? "—"}` },
    {
      label: "相对 SPY",
      value:
        performance.length > 0
          ? totalReturnPercent(performance) - totalReturnPercent(performance, "benchmarkIndex")
          : null,
      sub: `SPY ${formatSigned(totalReturnPercent(performance, "benchmarkIndex"))}`,
    },
    { label: "今年以来", value: yearToDateReturnPercent(performance), sub: "" },
    { label: "最大回撤", value: maxDrawdownPercent(performance), sub: "" },
    {
      label: "年化波动率",
      value: annualizedVolatilityPercent(performance),
      sub: annualizedVolatilityPercent(performance) === null ? "满 20 个交易日后显示" : "",
      unsigned: true,
    },
  ];
  container.replaceChildren(
    ...stats.map(({ label, value, sub, unsigned }) => {
      const card = el("div", "stat");
      const valueText = unsigned && value !== null ? `${value.toFixed(2)}%` : formatSigned(value);
      card.append(
        el("div", "stat-label", label),
        el("div", `stat-value ${unsigned ? "" : signClass(value)}`, valueText),
        el("div", "stat-sub", sub),
      );
      return card;
    }),
  );
}

function renderPerformanceChart(container, legend, performance, rebalances, benchmarkLabel) {
  if (performance.length === 0) return renderEmpty(container, "首个收盘日之后开始记录");
  renderLegend(legend, [
    { color: "#1f6feb", label: "组合" },
    { color: "#9ca3af", label: benchmarkLabel },
  ]);
  const chart = createChart(container, chartOptions(container));
  const benchmarkSeries = chart.addSeries(LineSeries, { color: "#9ca3af", lineWidth: 2, priceLineVisible: false });
  const portfolioSeries = chart.addSeries(LineSeries, { color: "#1f6feb", lineWidth: 2, priceLineVisible: false });
  benchmarkSeries.setData(performance.map((p) => ({ time: p.date, value: p.benchmarkIndex })));
  portfolioSeries.setData(performance.map((p) => ({ time: p.date, value: p.index })));

  // 调仓日不一定是交易日（比如周末标记），标记点吸附到之后最近的记录日
  const markers = rebalances
    .map((event) => {
      const point = performance.find((p) => p.date >= event.date) ?? performance.at(-1);
      return { time: point.date, position: "aboveBar", color: "#c2410c", shape: "circle", text: REASON_LABELS[event.reason] };
    })
    .sort((a, b) => a.time.localeCompare(b.time));
  createSeriesMarkers(portfolioSeries, markers);
  chart.timeScale().fitContent();
  fitOnResize(chart, container);
}

function renderAllocation(container, dateNote, buckets, weights) {
  const latest = weights.at(-1);
  if (!latest) return renderEmpty(container, "首个收盘日之后显示");
  dateNote.textContent = `${latest.date} 收盘 · 竖线为目标，浅色为允许区间`;
  // 横轴最大值取 50%，让各类别的差异看得清楚
  const scaleMax = Math.max(50, ...Object.values(latest.weights).map((w) => Math.ceil(w / 10) * 10));
  container.replaceChildren(
    ...buckets.map((bucket, index) => {
      const weight = latest.weights[bucket.id];
      const outOfBand = Math.abs(weight - bucket.targetPercent) > bucket.bandPercent;
      const row = el("div", "allocation-row");
      const name = el("div", "allocation-name", bucket.label);
      name.append(el("small", "", `目标 ${bucket.targetPercent}%，区间 ${bucket.targetPercent - bucket.bandPercent}–${bucket.targetPercent + bucket.bandPercent}%`));

      const track = el("div", "allocation-track");
      const band = el("div", "allocation-band");
      band.style.left = `${((bucket.targetPercent - bucket.bandPercent) / scaleMax) * 100}%`;
      band.style.width = `${((bucket.bandPercent * 2) / scaleMax) * 100}%`;
      const fill = el("div", "allocation-fill");
      fill.style.width = `${(weight / scaleMax) * 100}%`;
      fill.style.background = BUCKET_COLORS[index % BUCKET_COLORS.length];
      const target = el("div", "allocation-target");
      target.style.left = `${(bucket.targetPercent / scaleMax) * 100}%`;
      track.append(band, fill, target);

      row.append(name, track, el("div", `allocation-weight${outOfBand ? " out-of-band" : ""}`, `${weight.toFixed(1)}%`));
      return row;
    }),
  );
}

function renderWeightsChart(container, legend, buckets, weights) {
  if (weights.length === 0) return renderEmpty(container, "首个收盘日之后开始记录");
  renderLegend(
    legend,
    buckets.map((bucket, index) => ({ color: BUCKET_COLORS[index % BUCKET_COLORS.length], label: bucket.label })),
  );
  const chart = createChart(container, chartOptions(container));
  buckets.forEach((bucket, index) => {
    const series = chart.addSeries(LineSeries, {
      color: BUCKET_COLORS[index % BUCKET_COLORS.length],
      lineWidth: 2,
      priceLineVisible: false,
      priceFormat: { type: "custom", formatter: (value) => `${value.toFixed(1)}%` },
    });
    series.setData(weights.map((point) => ({ time: point.date, value: point.weights[bucket.id] })));
  });
  chart.timeScale().fitContent();
  fitOnResize(chart, container);
}

function renderRebalances(container, buckets, rebalances) {
  if (rebalances.length === 0) return renderEmpty(container, "还没有调仓");
  const labelOf = Object.fromEntries(buckets.map((bucket) => [bucket.id, bucket.label]));
  container.replaceChildren(
    ...[...rebalances].reverse().map((event) => {
      const item = el("article", "rebalance");
      const head = el("div", "rebalance-head");
      head.append(el("span", "rebalance-date", event.date), el("span", "tag", REASON_LABELS[event.reason] ?? event.reason));
      const changes = el("ul", "rebalance-changes");
      for (const change of event.changes) {
        if (Math.abs(change.afterPercent - change.beforePercent) < 0.05) continue;
        changes.append(el("li", "", `${labelOf[change.bucket]} ${change.beforePercent.toFixed(1)}% → ${change.afterPercent.toFixed(1)}%`));
      }
      item.append(head, changes);
      if (event.note) item.append(el("p", "rebalance-note", event.note));
      return item;
    }),
  );
}

async function main() {
  const [portfolio, performance, weights, rebalances] = await Promise.all(
    ["portfolio", "performance", "weights", "rebalances"].map(loadJson),
  );
  renderStats(document.getElementById("stats"), performance);
  renderPerformanceChart(
    document.getElementById("performance-chart"),
    document.getElementById("performance-legend"),
    performance,
    rebalances,
    portfolio.benchmark.label,
  );
  renderAllocation(document.getElementById("allocation"), document.getElementById("allocation-date"), portfolio.buckets, weights);
  renderWeightsChart(document.getElementById("weights-chart"), document.getElementById("weights-legend"), portfolio.buckets, weights);
  renderRebalances(document.getElementById("rebalances"), portfolio.buckets, rebalances);
}

main().catch((error) => {
  document.getElementById("stats").replaceChildren(el("p", "empty", `数据加载失败：${error.message}`));
});

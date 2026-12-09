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
// 两个收益率相减的结果单位是「百分点」，不带 %，避免被读成相对比例
const formatPoints = (value, digits = 2) => (value === null ? "—" : `${value > 0 ? "+" : ""}${value.toFixed(digits)}`);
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
    // 关掉图表自带的拖动和缩放：手机上手指落在图表上时页面会滚不动，数据点少时还能把曲线拖出画面
    handleScroll: false,
    handleScale: false,
    localization: { locale: "zh-CN" },
  };
}

function fitOnResize(chart, container) {
  new ResizeObserver(() => chart.applyOptions({ width: container.clientWidth })).observe(container);
}

// 图例同时显示数值：默认是最新一天，鼠标或手指移到图上时显示所指那天
function renderLegend(container, items) {
  const dateNode = el("span", "legend-date");
  const valueNodes = items.map(() => el("span", "legend-value"));
  container.replaceChildren(
    dateNode,
    ...items.map(({ color, label }, index) => {
      const item = el("span", "legend-item");
      const swatch = el("span", "legend-swatch");
      swatch.style.background = color;
      item.append(swatch, label, valueNodes[index]);
      return item;
    }),
  );
  return ({ date, values }) => {
    dateNode.textContent = date;
    values.forEach((text, index) => {
      valueNodes[index].textContent = text;
    });
  };
}

// 十字线回调里的 time 可能是字符串，也可能是 { year, month, day }
const timeToDate = (time) =>
  typeof time === "string"
    ? time
    : `${time.year}-${String(time.month).padStart(2, "0")}-${String(time.day).padStart(2, "0")}`;

function followCrosshair(chart, seriesList, formatValue, latest, setLegend) {
  setLegend(latest);
  chart.subscribeCrosshairMove((param) => {
    if (!param.time || !param.point) return setLegend(latest);
    setLegend({
      date: timeToDate(param.time),
      values: seriesList.map((series) => {
        const point = param.seriesData.get(series);
        return point ? formatValue(point.value) : "—";
      }),
    });
  });
}

function renderEmpty(container, text) {
  container.replaceChildren(el("p", "empty", text));
}

function renderStats(container, performance) {
  const stats = [
    { label: "累计收益", value: totalReturnPercent(performance), sub: `自 ${performance[0]?.date ?? "—"}` },
    {
      label: "相对基准",
      value:
        performance.length > 0
          ? totalReturnPercent(performance) - totalReturnPercent(performance, "benchmarkIndex")
          : null,
      sub: `基准 ${formatSigned(totalReturnPercent(performance, "benchmarkIndex"))}`,
      unit: "个百分点",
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
    ...stats.map(({ label, value, sub, unsigned, unit }) => {
      const card = el("div", "stat");
      const valueText = unit ? formatPoints(value) : unsigned && value !== null ? `${value.toFixed(2)}%` : formatSigned(value);
      const valueNode = el("div", `stat-value ${unsigned ? "" : signClass(value)}`, valueText);
      if (unit && value !== null) valueNode.append(el("span", "stat-unit", unit));
      card.append(el("div", "stat-label", label), valueNode, el("div", "stat-sub", sub));
      return card;
    }),
  );
}

function renderPerformanceChart(container, legend, performance, rebalances, benchmarkLabel) {
  if (performance.length === 0) return renderEmpty(container, "首个收盘日之后开始记录");
  const setLegend = renderLegend(legend, [
    { color: "#1f6feb", label: "组合" },
    { color: "#9ca3af", label: benchmarkLabel },
  ]);
  // 纵轴用自起始日的累计涨跌幅，和上面卡片的口径一致（数据文件里存的是起始日 = 100 的指数）
  const changePercent = (value, base) => (value / base - 1) * 100;
  const seriesOptions = {
    lineWidth: 2,
    priceLineVisible: false,
    // 最新值已经显示在图例里；右轴上的最新值标签会盖住刻度
    lastValueVisible: false,
    priceFormat: { type: "custom", minMove: 0.01, formatter: (value) => formatSigned(value) },
  };
  const chart = createChart(container, chartOptions(container));
  const benchmarkSeries = chart.addSeries(LineSeries, { ...seriesOptions, color: "#9ca3af" });
  const portfolioSeries = chart.addSeries(LineSeries, { ...seriesOptions, color: "#1f6feb" });
  const first = performance[0];
  const latest = performance.at(-1);
  benchmarkSeries.setData(performance.map((p) => ({ time: p.date, value: changePercent(p.benchmarkIndex, first.benchmarkIndex) })));
  portfolioSeries.setData(performance.map((p) => ({ time: p.date, value: changePercent(p.index, first.index) })));
  portfolioSeries.createPriceLine({ price: 0, color: "#d6d3ca", lineWidth: 1, lineStyle: 2, axisLabelVisible: false });
  followCrosshair(
    chart,
    [portfolioSeries, benchmarkSeries],
    formatSigned,
    {
      date: latest.date,
      values: [
        formatSigned(changePercent(latest.index, first.index)),
        formatSigned(changePercent(latest.benchmarkIndex, first.benchmarkIndex)),
      ],
    },
    setLegend,
  );

  // 调仓日不一定是交易日（比如周末标记），标记点吸附到之后最近的记录日
  // 圆点画在曲线上（inBar）且不带文字：aboveBar 的默认大圆点会悬在曲线上方，文字在图右缘会挤；
  // 调仓原因已在下方「调仓记录」里列出，图注说明了圆点含义
  const markers = rebalances
    .map((event) => {
      const point = performance.find((p) => p.date >= event.date) ?? performance.at(-1);
      return { time: point.date, position: "inBar", color: "#c2410c", shape: "circle", size: 0.6 };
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

      const weightNode = el("div", `allocation-weight${outOfBand ? " out-of-band" : ""}`, `${weight.toFixed(1)}%`);
      // 偏离目标多少个百分点：快到区间边界时一眼能看出来
      weightNode.append(el("small", "", `${outOfBand ? "超出区间 " : "偏离 "}${formatPoints(weight - bucket.targetPercent, 1)}`));
      row.append(name, track, weightNode);
      return row;
    }),
  );
}

function renderWeightsChart(container, legend, buckets, weights) {
  if (weights.length === 0) return renderEmpty(container, "首个收盘日之后开始记录");
  const setLegend = renderLegend(
    legend,
    buckets.map((bucket, index) => ({ color: BUCKET_COLORS[index % BUCKET_COLORS.length], label: bucket.label })),
  );
  const formatWeight = (value) => `${value.toFixed(1)}%`;
  const chart = createChart(container, chartOptions(container));
  const seriesList = buckets.map((bucket, index) => {
    const series = chart.addSeries(LineSeries, {
      color: BUCKET_COLORS[index % BUCKET_COLORS.length],
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: false,
      priceFormat: { type: "custom", minMove: 0.1, formatter: formatWeight },
    });
    series.setData(weights.map((point) => ({ time: point.date, value: point.weights[bucket.id] })));
    return series;
  });
  const latest = weights.at(-1);
  followCrosshair(
    chart,
    seriesList,
    formatWeight,
    { date: latest.date, values: buckets.map((bucket) => formatWeight(latest.weights[bucket.id])) },
    setLegend,
  );
  chart.timeScale().fitContent();
  fitOnResize(chart, container);
}

function renderRebalances(container, buckets, rebalances) {
  if (rebalances.length === 0) return renderEmpty(container, "还没有触发再平衡");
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
  if (performance.length > 0) {
    document.getElementById("as-of").textContent = `数据截至 ${performance.at(-1).date} 收盘`;
  }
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

# The Market Notes

一个以永久组合为原型的长期资产配置策略展示：收益指数、类别权重和再平衡记录。仓库公开，只存比例数据，不存持仓代码、股数和金额。

## 工作方式

- `.github/workflows/update-portfolio-data.yml` 在每个交易日收盘后由外部定时任务通过 `workflow_dispatch` 触发（不用 GitHub 自带的 schedule，它常晚几个小时）：读取 Secret 里的持仓，取收盘价，更新 `site/data/`，以 `github-actions[bot]` 提交并发布 GitHub Pages。
- 收益按日链式计算（当前持仓今天收盘市值 / 上一记录日收盘市值），入金、出金和调仓不算收益。
- 公开数据只允许白名单字段（`scripts/lib/public-data-guard.mjs`），写盘前和每次发布前都会校验。

## Secrets

| 名称 | 内容 |
|---|---|
| `PORTFOLIO_HOLDINGS` | `[{"symbol":"<Yahoo 代码>","bucket":"<portfolio.json 里的类别 id>","shares":<股数>}]`；同一类别可以有多只，清仓的填 0 即可 |
| `BENCHMARK_SYMBOL` | 基准的 Yahoo 代码 |
| `MARKET_CLOSURES` | 以 Yahoo 交易所标识为键、全天休市日期数组为值的 JSON 对象。日期按交易所当地日历写成 `YYYY-MM-DD`，半日市不列入。新增市场或交易所调整日历时同步更新私有采集任务。 |
| `FORBIDDEN_TERMS` | 不允许出现在仓库里的词，逗号分隔（持仓代码、券商名等） |

Actions 日志是公开的：脚本只打印日期，错误信息只用「持仓 #序号」，不要在工作流里加任何会打印持仓的调试输出。

## 调仓后

1. 更新 `PORTFOLIO_HOLDINGS`。
2. 手动运行「更新组合数据」，选择调仓原因，可填一句公开说明（不要写金额、股数、代码）。

## 本地开发

```sh
bun test
FORBIDDEN_TERMS="..." bun scripts/check-public-data.mjs
```

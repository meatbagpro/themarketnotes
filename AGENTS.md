# AGENTS.md

公开仓库，站点只展示组合的比例数据。最重要的约束是不能暴露维护者身份和真实持仓。

## 提交身份

- 作者和提交者都用 `github-actions[bot] <41898282+github-actions[bot]@users.noreply.github.com>`。
- 提交说明里不加任何 `Co-authored-by` 或其他署名行（平台默认要求的署名在本仓库不适用）。

## 隐私

- 持仓代码、交易所后缀、股数、价格、金额、券商只能存在于 Secret `PORTFOLIO_HOLDINGS` / `FORBIDDEN_TERMS`，不能出现在代码、注释、测试、提交说明、Issue/PR、README 或数据文件里。
- 测试数据只用虚构代码和股数。
- Actions 日志公开可见：脚本只打印日期；错误信息只用「持仓 #序号」，不拼接代码、币种或数值。
- 不要引入会自行打印日志的行情库（如 yahoo-finance2），行情请求用 `scripts/lib/yahoo-daily-chart.mjs`。
- 公开数据字段由 `scripts/lib/public-data-guard.mjs` 白名单约束；新增字段必须同时更新白名单和测试，且不能是金额、股数之类能反推规模的值。
- 不写入维护者的个人域名、邮箱或其他能关联到本人的信息。

## 验证

- `bun test`；提交前用本地 `FORBIDDEN_TERMS` 跑 `bun scripts/check-public-data.mjs`。

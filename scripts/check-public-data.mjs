// 提交前的隐私检查：
// 1. site/data 下的公开数据必须符合白名单结构；
// 2. 仓库里所有文件（含未跟踪文件）不能出现 FORBIDDEN_TERMS 里的词（持仓代码、券商名等）。
//    FORBIDDEN_TERMS 来自 GitHub Secret 或本地环境变量，逗号或换行分隔，绝不能写进仓库。

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { findForbiddenTerms, validatePublicData } from "./lib/public-data-guard.mjs";

const repoRoot = join(import.meta.dir, "..");
const dataDir = join(repoRoot, "site", "data");

const readJson = async (name) => JSON.parse(await readFile(join(dataDir, `${name}.json`), "utf8"));

const problems = validatePublicData({
  portfolio: await readJson("portfolio"),
  performance: await readJson("performance"),
  weights: await readJson("weights"),
  rebalances: await readJson("rebalances"),
});

const trackedFiles = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
  cwd: repoRoot,
  encoding: "utf8",
})
  .split("\n")
  .filter(Boolean)
  // 第三方图表库是压缩代码，体积大且与持仓无关
  .filter((path) => !path.startsWith("site/assets/vendor/"));

const files = await Promise.all(
  trackedFiles.map(async (path) => ({ path, content: await readFile(join(repoRoot, path), "utf8").catch(() => "") })),
);
problems.push(...findForbiddenTerms(files, process.env.FORBIDDEN_TERMS));

if (!process.env.FORBIDDEN_TERMS) console.log("提示：未设置 FORBIDDEN_TERMS，只做了结构校验");

if (problems.length > 0) {
  console.log(`隐私检查失败：\n- ${problems.join("\n- ")}`);
  process.exitCode = 1;
} else {
  console.log("隐私检查通过");
}

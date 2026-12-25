#!/usr/bin/env node
/**
 * NovelFork 前端 UI 规范静态门禁（基线棘轮版）。
 *
 * 原则：
 * - 硬规则（基线锁定为 0）：原生 Tailwind 调色板色、小于 12px 字号、rounded-full 按钮。
 * - 渐进规则（棘轮基线，只许降不许升）：任意像素字号、原生 <select>、checkbox/radio/range/number、原生 title。
 * - 豁免语法：同行或上一行写 `nf-ui-allow: <非空原因>`，空原因不放行并报错。
 *
 * 用法：
 *   node scripts/check-ui-rules.mjs                    # 校验当前代码是否超过基线
 *   node scripts/check-ui-rules.mjs --update-baseline  # 以当前实测结果重写基线（用于收紧）
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = process.cwd();
const SCAN_DIRS = [
  "packages/studio/src/app-next",
  "packages/novel-plugin/src/pages",
];
const BASELINE_PATH = path.join(ROOT, "scripts", "ui-rules-baseline.json");
const ALLOW_RE = /nf-ui-allow:\s*(.*)/;

const RULES = [
  {
    id: "hardcoded-palette-color",
    description: "禁止使用原生 Tailwind 调色板色（请改用 success/warning/info/destructive/chart-* 语义令牌）",
    regex: /\b(?:bg|text|border)-(?:emerald|amber|blue|sky|indigo|violet|purple|rose|red|green|yellow|orange|slate|zinc|gray|neutral)(?:-\d+)?(?:\/\d+)?\b/g,
    hardZero: true,
  },
  {
    id: "sub-12px-font",
    description: "禁止小于 12px 的界面字号（中文最小字号为 text-2xs / 12px）",
    regex: /\btext-\[(?:[0-9]|10|11)px\]/g,
    hardZero: true,
  },
  {
    id: "rounded-full-button",
    description: "禁止用 rounded-full 做按钮（胶囊/圆点仅用于头像与角标）",
    regex: /<(?:button|Button)\b[^>]*\brounded-full\b/g,
    hardZero: true,
  },
  {
    id: "arbitrary-font-size",
    description: "尽量使用 DESIGN.md 字号阶梯（text-2xs / xs / sm / base / lg）替代任意像素字号",
    regex: /\btext-\[\d+(?:\.\d+)?px\]/g,
    hardZero: false,
  },
  {
    id: "native-select",
    description: "避免新增原生 <select>（请改用 @/components/ui/select 或 simple-select）",
    regex: /<select\b/g,
    hardZero: false,
  },
  {
    id: "native-check-range-number",
    description: "避免新增原生 checkbox/radio/range/number 输入控件（请改用 Switch / 分段按钮 / 主题化数字框）",
    regex: /\btype\s*=\s*(?:["'](?:checkbox|radio|range|number)["']|\{\s*["'](?:checkbox|radio|range|number)["']\s*\})/g,
    hardZero: false,
  },
  {
    id: "native-title-attr",
    description: "避免新增原生 title 悬停提示（建议改用统一 Tooltip 组件）",
    regex: /\btitle\s*=/g,
    hardZero: false,
  },
];

function collectTsxFiles(relDir) {
  const fullDir = path.join(ROOT, relDir);
  if (!fs.existsSync(fullDir)) return [];
  const results = [];
  const stack = [fullDir];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".tsx") &&
        !entry.name.endsWith(".test.tsx") &&
        !entry.name.endsWith(".spec.tsx")
      ) {
        results.push(fullPath);
      }
    }
  }
  return results.sort();
}

function checkAllowance(lines, lineIndex) {
  const current = lines[lineIndex] ?? "";
  const prev = lineIndex > 0 ? lines[lineIndex - 1] : "";
  for (const candidate of [current, prev]) {
    const match = ALLOW_RE.exec(candidate);
    if (match) {
      const reason = match[1].replace(/\*\/\s*\}?\s*$/, "").replace(/-->\s*$/, "").trim();
      return { present: true, valid: reason.length > 0 };
    }
  }
  return { present: false, valid: false };
}

const files = SCAN_DIRS.flatMap(collectTsxFiles);
const findings = Object.fromEntries(RULES.map((rule) => [rule.id, []]));
const emptyAllows = [];

for (const filePath of files) {
  const relPath = path.relative(ROOT, filePath).replaceAll("\\", "/");
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const allow = checkAllowance(lines, idx);
    if (allow.present && !allow.valid) {
      emptyAllows.push({ file: relPath, line: idx + 1, text: line.trim() });
    }
    for (const rule of RULES) {
      rule.regex.lastIndex = 0;
      const matches = line.match(rule.regex);
      if (!matches) continue;
      if (allow.present && allow.valid) continue;
      for (const m of matches) {
        findings[rule.id].push({ file: relPath, line: idx + 1, match: m });
      }
    }
  }
}

const counts = Object.fromEntries(RULES.map((rule) => [rule.id, findings[rule.id].length]));

if (process.argv.includes("--update-baseline")) {
  const hardFailures = RULES.filter((rule) => rule.hardZero && counts[rule.id] > 0);
  if (hardFailures.length > 0) {
    console.error("硬规则未清零，无法更新基线：");
    for (const rule of hardFailures) {
      console.error(`  - ${rule.id}: ${counts[rule.id]} 处（${rule.description}）`);
    }
    process.exit(1);
  }
  const payload = {
    version: 1,
    scannedDirs: SCAN_DIRS,
    fileCount: files.length,
    rules: counts,
  };
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`已更新 UI 规则基线（扫描 ${files.length} 个 TSX）：`);
  for (const rule of RULES) {
    console.log(`  - ${rule.id}: ${counts[rule.id]}`);
  }
  process.exit(0);
}

if (emptyAllows.length > 0) {
  console.error("发现空的 nf-ui-allow 豁免注释（必须写明原因）：");
  for (const item of emptyAllows.slice(0, 10)) {
    console.error(`  ${item.file}:${item.line}  ${item.text}`);
  }
  process.exit(1);
}

if (!fs.existsSync(BASELINE_PATH)) {
  console.error(`缺少基线文件：${BASELINE_PATH}，请先运行 node scripts/check-ui-rules.mjs --update-baseline`);
  process.exit(1);
}

const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
const baselineRules = baseline.rules ?? {};
let failed = false;
const tighter = [];

console.log(`UI 规范静态检查（扫描 ${files.length} 个页面 TSX）：`);
for (const rule of RULES) {
  const current = counts[rule.id];
  const limit = rule.hardZero ? 0 : (baselineRules[rule.id] ?? 0);
  if (current > limit) {
    failed = true;
    console.error(`  ✗ ${rule.id}: ${current} > 基线 ${limit} — ${rule.description}`);
    for (const hit of findings[rule.id].slice(0, 8)) {
      console.error(`      ${hit.file}:${hit.line}  ${hit.match}`);
    }
    if (findings[rule.id].length > 8) {
      console.error(`      ... 其余 ${findings[rule.id].length - 8} 处省略`);
    }
  } else {
    console.log(`  ✓ ${rule.id}: ${current} / ${limit}`);
    if (!rule.hardZero && current < limit) {
      tighter.push(`${rule.id}: ${limit} → ${current}`);
    }
  }
}

if (tighter.length > 0) {
  console.log(`提示：以下规则已低于基线，可运行 node scripts/check-ui-rules.mjs --update-baseline 收紧：${tighter.join("，")}`);
}

if (failed) {
  process.exit(1);
}

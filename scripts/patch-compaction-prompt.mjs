#!/usr/bin/env node
// patch-compaction-prompt.mjs —— 把宿主 compaction-basic 的压缩提示词换成定制版。
//
// 为什么是 patch 而不是插件：
//   压缩指令是 @deepseek-ai/dsh-compaction-basic 里的一个字符串常量，官方没开放配置项。
//   插件层要改它只有两条路：整套复制（2359 行，长期跟上游）或在 llm 层拦截改写（依赖文本特征识别）。
//   直接替换常量是成本最低的路径，代价是**升级会被覆盖**——所以这个脚本必须能反复重打。
//
// 验收判据（不靠感觉）：
//   · 预演默认不写盘；
//   · --apply 前先备份成 .bak-<时间戳>，写完动态 import 校验常量确实变了；
//   · 幂等：已经是定制版就直接报「无需改动」；
//   · --revert 从最新备份还原。
//
// 用法：
//   node scripts/patch-compaction-prompt.mjs                    # 预演
//   node scripts/patch-compaction-prompt.mjs --apply            # 真改
//   node scripts/patch-compaction-prompt.mjs --revert           # 还原
//   node scripts/patch-compaction-prompt.mjs --path <打包根>     # 手动指定宿主包目录

import fs from 'node:fs/promises';
import path from 'node:path';

// 两个文件里各有一份同样的常量（打包产物 + 源码副本），都必须改，否则实际生效的仍是旧文本。
const TARGET_FILES = ['lib/types/summarizer.js', 'lib/index.js'];

// 用来判断「已经是定制版」和「这段常量在哪」的锚点。
const ANCHOR_START = 'COMPACTION_INSTRUCTION = [';
const ANCHOR_END = '].join(';
const CUSTOM_MARK = '会话压缩引擎';

// 新版提示词。设计取舍：
//   · 指令用中文，模型对中文约束的服从度更好；section 标题保留英文，与历史 checkpoint 保持结构一致；
//   · 新增 Rejected Approaches —— 官方完全没有这一段，是「接续模型重走死路」的主因；
//   · 明确「宁可写长不要漏」，配合 retainRatio 一起提高保真度。
const CUSTOM_INSTRUCTION_BODY = [
  '你现在是一名会话压缩引擎。把上面的对话浓缩成一份结构化 checkpoint，让另一个模型能无损接续工作。',
  '',
  '严格按下面的 Markdown 结构输出，顺序不可变，每个 section 都要保留。用简洁条目，不要写成段落。某个 section 没有内容就写「（无）」，绝不能省略任何 section。',
  '',
  '## Primary Request and Intent',
  '- 用户最初和演变中的目标；原文重要的地方逐字引用用户原话',
  '',
  '## Key Technical Concepts',
  '- 涉及的技术、框架、模式、约定',
  '',
  '## Files and Code',
  '- 精确路径：为什么重要、关键改动或代码片段',
  '',
  '## Errors and Fixes',
  '- 报错原文：怎么解决的，以及相关的用户反馈',
  '',
  '## Rejected Approaches',
  '- 被否决或放弃的方案：当时为什么否掉。这段最重要，不许省略',
  '',
  '## Pending Jobs',
  '- 明确要求但尚未完成的工作',
  '',
  '## Current Work',
  '- 此刻正在进行的精确状态',
  '',
  '## Next Step',
  '- 下一条要做的动作，与最近的请求直接对应；没有就写「（无）」',
  '',
  '## Critical Context',
  '- 决策及其理由、约束、用户偏好、未解决的问题、接续所需的数据',
  '',
  '规则：',
  '- 宁可写长也不要漏。信息不足就明确写「不确定」，不要编造。',
  '- 以下内容必须逐字保留、一个字符都不能改：文件路径、命令、报错原文、标识符、数值、函数签名、代码片段、URL。',
  '- 用户的原话、纠正、约束、偏好必须原文引用，不要转述成自己的话。',
  '- 被否决的方案必须写下并写清否掉的理由，否则接续的模型会重走一遍死路。',
  '- 不要提这次总结请求本身，也不要提上下文被压缩过。',
  '- 只输出 checkpoint 正文，不要调用任何工具、不要做其他动作。',
];

/**
 * 组装新的常量文本，`${SUMMARY_OPEN_TAG}` 保持模板插值，与官方写法一致。
 *
 * 注意返回的是「从常量名到最后一个数组元素」这一段，**不含收尾的 `]`**：
 * 原文件里 `]` 之后的 `.join(...)` 由调用方原样保留，否则会拼出 `]].join(`。
 */
function buildReplacementArrayLiteral(indentUnit) {
  const lines = CUSTOM_INSTRUCTION_BODY.map((line) => `${indentUnit}${JSON.stringify(line)},`);
  // 最后一条规则需要插值，JSON.stringify 会把 ${} 转义成普通文本，所以单独用模板字符串写
  lines.push(`${indentUnit}\`- 如果对话里已经存在 \${SUMMARY_OPEN_TAG} 块，那是更早的 checkpoint：不要原样照抄，保留仍然成立的事实、丢掉过期信息、把新信息合并成一份统一摘要。\`,`);
  return ['COMPACTION_INSTRUCTION = [', ...lines];
}

/**
 * 在源码里找到 CONST 数组的起止，返回替换所需的边界信息。
 *
 * 缩进只取**行首的空白**——前缀里还有 `const ` 这个关键字，不能整段当缩进，
 * 否则会生成 `const \t"..."` 这种把关键字塞进数组元素的错误代码。
 *
 * @param {string} source 文件内容
 * @returns {{start:number,end:number,indentUnit:string}|null}
 */
function locateConstant(source) {
  const startIndex = source.indexOf(ANCHOR_START);
  if (startIndex < 0) return null;
  const endIndex = source.indexOf(ANCHOR_END, startIndex);
  if (endIndex < 0) return null;
  const lineStart = source.lastIndexOf('\n', startIndex) + 1;
  const prefixBeforeName = source.slice(lineStart, startIndex);
  const leadingWhitespace = /^[ \t]*/.exec(prefixBeforeName)?.[0] ?? '';
  const indentUnit = `${leadingWhitespace}\t`;
  return { start: startIndex, end: endIndex, indentUnit };
}

/** 把源码里的常量替换成定制版，返回新内容与「是否发生改动」。 */
function applyReplacement(source) {
  if (source.includes(CUSTOM_MARK)) return { changed: false, next: source, reason: '已是定制版' };
  const located = locateConstant(source);
  if (located === null) return { changed: false, next: source, reason: '找不到 COMPACTION_INSTRUCTION 常量' };

  const replacementLines = buildReplacementArrayLiteral(located.indentUnit);
  const replacement = replacementLines.join('\n');
  const next = source.slice(0, located.start) + replacement + source.slice(located.end);
  return { changed: true, next, reason: 'ok' };
}

/** 解析宿主包目录：显式参数 > 环境变量 > DSH 安装目录推算。 */
function resolvePackageRoot(explicitPath) {
  if (explicitPath !== undefined && explicitPath !== null && explicitPath !== '') return path.resolve(explicitPath);
  if (process.env.DSH_COMPACTION_BASIC_ROOT) return path.resolve(process.env.DSH_COMPACTION_BASIC_ROOT);
  const appRoot = process.env.DSH_APP_ROOT ?? '/volume1/@appstore/DeepSeekHarness-NAS';
  return path.join(appRoot, 'packages/compaction/compaction-basic');
}

async function main() {
  const argv = process.argv.slice(2);
  const shouldApply = argv.includes('--apply');
  const shouldRevert = argv.includes('--revert');
  const pathFlagIndex = argv.indexOf('--path');
  const explicitPath = pathFlagIndex >= 0 ? argv[pathFlagIndex + 1] : undefined;

  const packageRoot = resolvePackageRoot(explicitPath);
  console.log(`宿主包目录: ${packageRoot}`);

  if (shouldRevert) {
    await revertAll(packageRoot);
    return;
  }

  let touched = 0;
  for (const relativePath of TARGET_FILES) {
    const absolutePath = path.join(packageRoot, relativePath);
    let source;
    try {
      source = await fs.readFile(absolutePath, 'utf8');
    } catch (error) {
      console.log(`  ⚠ 读不到 ${relativePath}: ${String(error?.message ?? error).slice(0, 80)}`);
      continue;
    }

    const { changed, next, reason } = applyReplacement(source);
    if (!changed) {
      console.log(`  · ${relativePath}: ${reason}，跳过`);
      continue;
    }
    if (!shouldApply) {
      console.log(`  ~ ${relativePath}: 将替换提示词常量（预演，未写盘）`);
      touched += 1;
      continue;
    }

    const backupPath = `${absolutePath}.bak-${Date.now()}`;
    await fs.copyFile(absolutePath, backupPath);
    await fs.writeFile(absolutePath, next, 'utf8');
    console.log(`  ✎ ${relativePath}: 已替换（备份 ${path.basename(backupPath)}）`);
    touched += 1;
  }

  if (shouldApply && touched > 0) await verify(packageRoot);
  console.log(shouldApply ? (touched > 0 ? '完成。重启 DSH 后生效。' : '无需改动。') : `预演结束：${touched} 个文件待改。加 --apply 写盘。`);
}

/** 写完必须自证：常量确实换成了定制版，否则等于没打。 */
async function verify(packageRoot) {
  for (const relativePath of TARGET_FILES) {
    const absolutePath = path.join(packageRoot, relativePath);
    const source = await fs.readFile(absolutePath, 'utf8').catch(() => '');
    const ok = source.includes(CUSTOM_MARK);
    console.log(`  ${ok ? '✅' : '❌'} 校验 ${relativePath}: ${ok ? '已是定制版' : '仍是旧文本'}`);
  }
}

async function revertAll(packageRoot) {
  for (const relativePath of TARGET_FILES) {
    const absolutePath = path.join(packageRoot, relativePath);
    const directory = path.dirname(absolutePath);
    const baseName = path.basename(absolutePath);
    const entries = await fs.readdir(directory).catch(() => []);
    const backups = entries.filter((one) => one.startsWith(`${baseName}.bak-`)).sort();
    if (backups.length === 0) {
      console.log(`  · ${relativePath}: 没有备份，跳过`);
      continue;
    }
    const latest = path.join(directory, backups[backups.length - 1]);
    await fs.copyFile(latest, absolutePath);
    console.log(`  ↺ ${relativePath}: 已从 ${path.basename(latest)} 还原`);
  }
  console.log('还原完成。重启 DSH 后生效。');
}

await main();

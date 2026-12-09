#!/usr/bin/env node
// patch-compaction-prompt.mjs —— 把宿主 compaction-basic 的压缩提示词换成 prompts/compaction.md 里的内容。
//
// 为什么是 patch 而不是插件：
//   压缩指令是 @deepseek-ai/dsh-compaction-basic 里的一个字符串常量，官方没开放配置项。
//   插件层要改它只有两条路：整套复制（2359 行，长期跟上游）或在 llm 层拦截改写（依赖文本特征识别）。
//   直接替换常量是成本最低的路径，代价是**升级会被覆盖**——所以这个脚本要能反复重打。
//
// 为什么提示词要外置成 md：
//   提示词是会反复调的文本，塞在脚本里每改一个字都要动代码、过 review、跑测试。外置之后
//   改 md → 重跑 --apply 即可，脚本本身只在「怎么替换」这一层变化时才需要动。
//
// 幂等判据是**内容比对**而不是标记位：已有常量文本与 md 一致就跳过，不一致就更新。
//   这样改完 md 重跑能生效；官方升级覆盖后重跑也能恢复。
//
// 用法：
//   node scripts/patch-compaction-prompt.mjs                    # 预演
//   node scripts/patch-compaction-prompt.mjs --apply            # 写入
//   node scripts/patch-compaction-prompt.mjs --revert           # 从备份还原
//   --prompt <文件>   换一份提示词（默认 prompts/compaction.md）
//   --path <目录>     手动指定宿主 compaction-basic 包目录

import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// 两个文件里各有一份同样的常量（源码副本 + 打包产物），都必须改，否则实际生效的可能是旧文本。
const TARGET_FILES = ['lib/types/summarizer.js', 'lib/index.js'];

const ANCHOR_START = 'COMPACTION_INSTRUCTION = [';
const ANCHOR_END = '].join(';

// 常量里含 ${SUMMARY_OPEN_TAG} 的模板插值，比对时需要一个同名的值才能求值。
const SUMMARY_OPEN_TAG = '<compacted-summary>';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROMPT_FILE = path.join(SCRIPT_DIR, '..', 'prompts', 'compaction.md');

/** 解析命令行参数。 */
function parseArgs(argv) {
  const pathFlagIndex = argv.indexOf('--path');
  const promptFlagIndex = argv.indexOf('--prompt');
  return {
    shouldApply: argv.includes('--apply'),
    shouldRevert: argv.includes('--revert'),
    packageRoot: pathFlagIndex >= 0 ? argv[pathFlagIndex + 1] : undefined,
    promptFile: promptFlagIndex >= 0 ? argv[promptFlagIndex + 1] : undefined,
  };
}

/**
 * 解析宿主 compaction-basic 包目录。
 *
 * 不猜路径：这里**没有任何默认安装位置**，只认显式指定的三种来源，探不到就由调用方报错。
 * 写死安装目录在别人机器上必然失效，而且错了还容易静默改到别的地方。
 *
 * 优先级：--path > DSH_COMPACTION_BASIC_ROOT（直接给包目录）> DSH_APP_ROOT（给安装根）
 *
 * @param {string|undefined} explicitPath --path 传入的包目录
 * @returns {string|null} 解析到的目录；null 表示无法确定
 */
function resolvePackageRoot(explicitPath) {
  if (typeof explicitPath === 'string' && explicitPath !== '') return path.resolve(explicitPath);

  const directRoot = process.env.DSH_COMPACTION_BASIC_ROOT;
  if (typeof directRoot === 'string' && directRoot !== '') return path.resolve(directRoot);

  const appRoot = process.env.DSH_APP_ROOT;
  if (typeof appRoot === 'string' && appRoot !== '') {
    const derived = path.join(appRoot, 'packages', 'compaction', 'compaction-basic');
    // DSH_APP_ROOT 指错了就报 null，让调用方给出明确提示，而不是拿着错路径继续写
    return fsSync.existsSync(derived) ? derived : null;
  }

  return null;
}

/** 打印「路径没确定」时的三种解决办法。 */
function reportMissingPackageRoot() {
  console.error('找不到宿主 compaction-basic 包目录。请任选一种方式指定：');
  console.error('  1) --path <DSH 安装根>/packages/compaction/compaction-basic');
  console.error('  2) DSH_COMPACTION_BASIC_ROOT=<同上>');
  console.error('  3) DSH_APP_ROOT=<DSH 安装根>（其下应存在 packages/compaction/compaction-basic）');
}

/**
 * 把提示词里的 `${SUMMARY_OPEN_TAG}` 展开成实际值。
 *
 * 比对时必须两侧都展开再比：md 里写的是字面量占位符，而源码求值后得到的是真实标签
 * （`<compacted-summary>`），不展开会永远判定「不一致」，每次 apply 都白写一遍。
 *
 * @param {string} text 原始提示词正文
 * @returns {string} 展开占位符后的正文
 */
function expandPromptText(text) {
  return text.split('${SUMMARY_OPEN_TAG}').join(SUMMARY_OPEN_TAG);
}

/** 读提示词文件，返回去掉尾部空行的正文。 */
async function readPromptText(promptFile) {
  const absolutePath = path.resolve(promptFile ?? DEFAULT_PROMPT_FILE);
  const raw = await fs.readFile(absolutePath, 'utf8');
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return { text: lines.join('\n'), lines, absolutePath };
}

/** 把一行 JS 字符串字面量写出来；含 ${SUMMARY_OPEN_TAG} 的行用模板字符串，保住插值。 */
function toLiteral(line) {
  if (line.includes('${SUMMARY_OPEN_TAG}')) {
    const escaped = line.replace(/\\/g, '\\\\').replace(/`/g, '\\`');
    return `\`${escaped}\``;
  }
  return JSON.stringify(line);
}

/** 组装替换块：从常量名到最后一个数组元素，不含收尾的 `]`（由原文的 `.join(...)` 补上）。 */
function buildReplacementBlock(indentUnit, promptLines) {
  const lines = promptLines.map((line) => `${indentUnit}${toLiteral(line)},`);
  return ['COMPACTION_INSTRUCTION = [', ...lines].join('\n');
}

/**
 * 在源码里定位常量，返回边界与缩进。
 *
 * 缩进只取**行首空白**——前缀里还有 `const ` 这个关键字，整段当缩进会生成
 * `const \t"..."` 这种把关键字塞进数组元素的错误代码。
 */
function locateConstant(source) {
  const startIndex = source.indexOf(ANCHOR_START);
  if (startIndex < 0) return null;
  const endIndex = source.indexOf(ANCHOR_END, startIndex);
  if (endIndex < 0) return null;
  const lineStart = source.lastIndexOf('\n', startIndex) + 1;
  const prefixBeforeName = source.slice(lineStart, startIndex);
  const leadingWhitespace = /^[ \t]*/.exec(prefixBeforeName)?.[0] ?? '';
  return { start: startIndex, end: endIndex, indentUnit: `${leadingWhitespace}\t` };
}

/** 取出源码里现有的提示词正文，用于与 md 比对。 */
function readCurrentPromptText(source) {
  const located = locateConstant(source);
  if (located === null) return null;
  const literal = source.slice(source.indexOf('[', located.start), located.end + 1);
  try {
    return eval(literal).join('\n');
  } catch {
    // 求值失败说明结构已变（官方重构），此时不该静默跳过，返回 null 让调用方报出来
    return null;
  }
}

async function main() {
  const { shouldApply, shouldRevert, packageRoot: explicitRoot, promptFile } = parseArgs(process.argv.slice(2));
  const packageRoot = resolvePackageRoot(explicitRoot);
  if (packageRoot === null) {
    reportMissingPackageRoot();
    process.exit(2);
  }

  if (shouldRevert) {
    await revertAll(packageRoot);
    return;
  }

  const { text: promptText, lines: promptLines, absolutePath: promptPath } = await readPromptText(promptFile);
  console.log(`宿主包目录: ${packageRoot}`);
  console.log(`提示词文件: ${promptPath}（${promptLines.length} 行 / ${promptText.length} 字符）`);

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

    const located = locateConstant(source);
    if (located === null) {
      console.log(`  ❌ ${relativePath}: 找不到 COMPACTION_INSTRUCTION（官方结构可能变了，需人工确认）`);
      continue;
    }

    const currentText = readCurrentPromptText(source);
    if (currentText === null) {
      console.log(`  ❌ ${relativePath}: 常量无法求值（结构已变），跳过以免写坏`);
      continue;
    }
    if (currentText === expandPromptText(promptText)) {
      console.log(`  · ${relativePath}: 与 md 一致，跳过`);
      continue;
    }

    const replacement = buildReplacementBlock(located.indentUnit, promptLines);
    const next = source.slice(0, located.start) + replacement + source.slice(located.end);

    if (!shouldApply) {
      console.log(`  ~ ${relativePath}: 待更新（预演，未写盘）`);
      touched += 1;
      continue;
    }

    const backupPath = `${absolutePath}.bak-${Date.now()}`;
    await fs.copyFile(absolutePath, backupPath);
    await fs.writeFile(absolutePath, next, 'utf8');
    console.log(`  ✎ ${relativePath}: 已更新（备份 ${path.basename(backupPath)}）`);
    touched += 1;
  }

  if (shouldApply && touched > 0) await verify(packageRoot, promptText);
  console.log(shouldApply
    ? (touched > 0 ? '完成。重启 DSH 后生效。' : '无需改动。')
    : `预演结束：${touched} 个文件待更新。加 --apply 写盘。`);
}

/** 写完自证：常量正文必须与 md 完全一致，否则等于没打。 */
async function verify(packageRoot, promptText) {
  for (const relativePath of TARGET_FILES) {
    const absolutePath = path.join(packageRoot, relativePath);
    const source = await fs.readFile(absolutePath, 'utf8').catch(() => '');
    const currentText = readCurrentPromptText(source);
    const ok = currentText === expandPromptText(promptText);
    console.log(`  ${ok ? '✅' : '❌'} 校验 ${relativePath}: ${ok ? '与 md 一致' : '与 md 不一致'}`);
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

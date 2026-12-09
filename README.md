# dsh-compaction-adapter

替换 DSH 会话压缩提示词，控制压缩时保留什么。

## 改提示词

提示词正文在 `prompts/compaction.md`，直接编辑它，然后重新应用：

```bash
node scripts/patch-compaction-prompt.mjs --apply
```

脚本按**内容**判断是否需要更新（与 md 一致就跳过），所以改完 md 重跑即可，不必关心之前打过几次。

换用另一份提示词：

```bash
node scripts/patch-compaction-prompt.mjs --apply --prompt prompts/another.md
```

## 用法

先指定宿主包目录（脚本不猜安装位置，必须显式给出），然后：

```bash
node scripts/patch-compaction-prompt.mjs            # 预演，不写盘
node scripts/patch-compaction-prompt.mjs --apply    # 写入（自动备份）
node scripts/patch-compaction-prompt.mjs --revert   # 从备份还原
```

指定宿主包目录的三种方式，任选一种：

```bash
node scripts/patch-compaction-prompt.mjs --apply --path <DSH 安装根>/packages/compaction/compaction-basic

DSH_COMPACTION_BASIC_ROOT=<同上> node scripts/patch-compaction-prompt.mjs --apply

DSH_APP_ROOT=<DSH 安装根> node scripts/patch-compaction-prompt.mjs --apply
```

三者都未提供、或提供的路径下找不到该包时，脚本直接报错退出（退出码 2），不会去猜别的位置。

## 改了什么

替换 `@deepseek-ai/dsh-compaction-basic` 里的 `COMPACTION_INSTRUCTION` 常量，涉及两个文件：

```
lib/types/summarizer.js
lib/index.js
```

`prompts/compaction.md` 与官方提示词的差异：

| 项 | 官方 | 本适配器 |
|---|---|---|
| 指令语言 | 英文 | 中文（section 标题保留英文） |
| 被否决的方案 | 无 | 新增 `## Rejected Approaches` |
| 用户强调过的要求 | 无独立位置 | 新增 `## Standing Instructions`，要求带正确做法 |
| 技术细节 | 保留路径/命令/报错 | 逐字保留，并明确"一个字符都不能改" |
| 用户原话 | 尽力引用 | 必须原文引用，禁止转述 |
| 取舍倾向 | 简洁优先 | 宁可写长也不要漏 |

提示词里写 `${SUMMARY_OPEN_TAG}` 会被替换成实际标签（`<compacted-summary>`），与官方写法一致。

## 生效条件

重启 DSH 后生效。压缩在主实例与各会话间共享同一份包文件，重启一次即可。

## 升级后

宿主升级会覆盖补丁。升级后重跑 `--apply` 即可（幂等）。

## 恢复

```bash
node scripts/patch-compaction-prompt.mjs --revert
```

或直接还原同目录下的 `*.bak-<时间戳>` 备份文件。

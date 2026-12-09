# dsh-compaction-adapter

替换 DSH 会话压缩提示词，控制压缩时保留什么。

## 用法

```bash
node scripts/patch-compaction-prompt.mjs            # 预演，不写盘
node scripts/patch-compaction-prompt.mjs --apply    # 写入（自动备份）
node scripts/patch-compaction-prompt.mjs --revert   # 从备份还原
```

指定宿主包目录：

```bash
node scripts/patch-compaction-prompt.mjs --apply --path <compaction-basic 包目录>
```

## 改了什么

替换 `@deepseek-ai/dsh-compaction-basic` 里的 `COMPACTION_INSTRUCTION` 常量，涉及两个文件：

```
lib/types/summarizer.js
lib/index.js
```

新版提示词与官方差异：

| 项 | 官方 | 本适配器 |
|---|---|---|
| 指令语言 | 英文 | 中文（section 标题保留英文） |
| 被否决的方案 | 无 | 新增 `## Rejected Approaches` |
| 技术细节 | 保留路径/命令/报错 | 逐字保留，并明确"一个字符都不能改" |
| 用户原话 | 尽力引用 | 必须原文引用，禁止转述 |
| 取舍倾向 | 简洁优先 | 宁可写长也不要漏 |

## 生效条件

重启 DSH 后生效。压缩在主实例与各会话间共享同一份包文件，重启一次即可。

## 升级后

宿主升级会覆盖补丁。升级后重跑 `--apply` 即可（幂等：已是定制版会跳过）。

## 恢复

```bash
node scripts/patch-compaction-prompt.mjs --revert
```

或直接还原同目录下的 `*.bak-<时间戳>` 备份文件。

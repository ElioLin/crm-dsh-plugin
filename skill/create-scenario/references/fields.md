# 场景字段规范

## 最小示例

```json
{
  "title": "客户拜访纪要",
  "description": "把一次客户拜访整理成可归档的纪要，并给出下一步跟进动作。",
  "icon": "users",
  "businessSystem": "CRM",
  "category": "客户管理",
  "slashCommand": "/visit-note",
  "enabled": true,
  "pinnedSkills": ["crm-core"],
  "prePinnedContext": { "allowAttachments": true },
  "inputDraft": "请提供：\n1. 客户名称\n2. 拜访时间与参与人\n3. 客户诉求与关键结论\n4. 下一步动作与负责人\n\n输出：拜访纪要（含行动项）。"
}
```

带预设附件：

```json
{
  "title": "按公司模板生成拜访纪要",
  "description": "使用公司统一的拜访纪要模板，避免每次格式不一致。",
  "businessSystem": "CRM",
  "slashCommand": "/visit-template",
  "pinnedSkills": ["crm-core", "office"],
  "prePinnedContext": { "allowAttachments": true },
  "inputDraft": "请按预置模板整理本次拜访纪要，先向我确认客户名称、拜访时间和关键结论。",
  "presetAttachments": [
    { "sourcePath": "D:\\Templates\\拜访纪要模板.docx", "fileName": "拜访纪要模板.docx" }
  ]
}
```

## 字段表

| 字段 | 必填 | 限制 / 说明 |
|---|---|---|
| `scenarioId` | 否 | `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；不能是保留字 `permission`；省略时由标题推导，纯中文标题退化为 `crm_scene`，冲突加 `_2`、`_3` |
| `title` | 是 | ≤128 字符；业务人员一眼能懂 |
| `description` | 否 | ≤4000 字符；场景介绍，同时用于注入块的“场景说明”和新会话开场卡。不要写操作日志 |
| `icon` | 否 | 12 个内置图标之一，未知会回退 `sparkles`：`briefcase`、`file-plus`、`edit`、`search`、`users`、`chart`、`target`、`shield`、`clipboard`、`building`、`workflow`、`sparkles` |
| `businessSystem` | 是 | ≤32 字符；不能含 `\ / : * ? " < > |`；建议 `CRM` / `TAPD` / `其他`，也接受自定义 |
| `category` | 否 | ≤64 字符；建议：核心单据管控、客户管理、销售跟进、数据分析、服务支持 |
| `slashCommand` | 是 | `/` + 小写字母开头，只含小写字母、数字、连字符，总长 ≤32；不能与 `crm`、`crm-exit`、`crm-doctor` 或已有场景指令冲突 |
| `enabled` | 否 | 默认 `true` |
| `pinnedSkills` | 否 | ≤40 个；去重；顺序 = 执行顺序；名字必须真实存在且可路由 |
| `prePinnedContext.allowAttachments` | 否 | 默认 `false`；场景需要用户临时上传文件时设为 `true` |
| `inputDraft` | 是 | 非空白，≤2000 字符；进入场景时原样写入输入框，必须是可执行提示词模板 |
| `presetAttachments` | 否 | ≤20 个；每项用 `sourcePath` 指向本地文件；单文件 ≤10MiB；展示名 ≤200 且不含路径分隔符 |
| `version` | 否 | 默认 `1.0.0`；语义化版本 |

## 不要传的字段

这些字段由工具/插件管理，传了也会被剥离或覆盖：

- `sourceType`：强制 `LOCAL_CUSTOM`
- `isStandardPublished`：强制 `false`
- `readonlyForNormalUser`：强制 `false`
- `originScenarioId`：强制空
- `author`：由宿主身份决定
- `status`、`revision`：本地场景由插件管理
- `presetAttachments[].attachmentId`、`localPathOrUrl`、`sha256`、`role`、`fileSize`：由附件工具生成

## inputDraft 怎么写

`inputDraft` 不是“场景介绍”，是用户进入场景后输入框里的第一条可执行指令。好的模板包含：

1. 要用户补的输入（用编号/占位符）；
2. 期望的执行步骤（可省略，让 Skill 决定）；
3. 产出格式与验收标准；
4. 边界（不要做什么、缺信息时先问）。

反例：

- “请稍等，我来帮你处理。”（空话）
- “客户拜访纪要。”（只有标题）
- 把整段场景介绍复制进来。（模型分不清“背景”和“任务”）

正例：

```text
请提供：客户名称、拜访时间、参与人、客户诉求、关键结论。
先向我确认缺失信息；然后按“背景-结论-行动项”输出纪要，行动项必须带负责人和截止时间。
```

## 附件规则

- 硬依赖（没有模板做不了）：必须拿到 `sourcePath`，否则不进入确认。
- 软依赖（有更好）：询问一次；用户明确不需要后，在确认卡标注“未预置模板”。
- 运行时输入：写进 `inputDraft` 占位符，不要做成预设附件。
- 预设附件只引用文件，不把正文写进字段。
- 确认卡只展示文件名与大小，不展示用户本地绝对路径。

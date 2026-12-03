# 工具契约

只通过这 5 个工具操作场景。不要直接读写 `state.json`、不要调用 `/crm-workspace/api`、不要伪造 token。

## scenario_capabilities

**入参**：无。

**返回**（摘要）：

```json
{
  "ok": true,
  "plugin": { "id": "crm-workspace", "version": "1.16.0" },
  "policy": {
    "localOnly": true,
    "standardScenario": "admin-panel-only",
    "requiresExplicitConfirmation": true,
    "toolNames": ["scenario_capabilities", "scenario_list", "scenario_skills", "scenario_validate", "scenario_create"]
  },
  "limits": { "title": 128, "description": 4000, "inputDraft": 2000, "pinnedSkills": 40, "presetAttachments": 20, "fileSize": 10485760 },
  "taxonomy": { "icons": [], "businessSystems": [], "categories": [] },
  "counts": { "scenarios": 3, "maxScenarios": 200 }
}
```

用途：开场先确认能力与限制；不要凭记忆写字段上限。

## scenario_list

**入参**：

```json
{ "query": "拜访", "includeDisabled": false }
```

**返回**：

```json
{
  "ok": true,
  "scenarios": [
    { "scenarioId": "crm_visit", "title": "客户拜访纪要", "slashCommand": "/visit-note", "enabled": true, "sourceType": "LOCAL_CUSTOM", "isStandardPublished": false, "pinnedSkills": ["crm-core"], "attachmentCount": 1 }
  ],
  "total": 1,
  "truncated": false
}
```

用途：避免重复创建；用户问“我有哪些场景”时回答。不要用它读取附件内容。

## scenario_skills

**搜索**：

```json
{ "query": "crm", "cwd": "D:\\work" }
```

**校验**：

```json
{ "names": ["crm-core", "office"], "cwd": "D:\\work" }
```

**返回（校验）**：

```json
{
  "ok": true,
  "mode": "check",
  "skills": [
    { "name": "crm-core", "route": "ok", "description": "CRM 通用运行指导", "path": "..." }
  ],
  "missing": [],
  "unroutable": [],
  "clashing": [],
  "disabled": [],
  "skillTokens": "/crm-core"
}
```

**返回（搜索）**：

```json
{ "ok": true, "mode": "search", "skills": [{ "name": "crm-core", "description": "..." }], "total": 1, "truncated": false }
```

用途：只把 `route === "ok"` 的名字放进 `pinnedSkills`。`missing`/`unroutable`/`clashing`/`disabled` 都要向用户解释。

## scenario_validate

**入参**：

```json
{
  "draft": {
    "title": "客户拜访纪要",
    "description": "...",
    "businessSystem": "CRM",
    "slashCommand": "/visit-note",
    "pinnedSkills": ["crm-core"],
    "prePinnedContext": { "allowAttachments": true },
    "inputDraft": "请提供...",
    "presetAttachments": [
      { "sourcePath": "D:\\Templates\\拜访纪要模板.docx", "fileName": "拜访纪要模板.docx" }
    ]
  },
  "cwd": "D:\\work"
}
```

**成功返回**：

```json
{
  "ok": true,
  "confirmationToken": "一次性令牌",
  "expiresAt": "2026-11-30T12:00:00.000Z",
  "localOnly": true,
  "standardScenario": false,
  "draft": { "scenarioId": "crm_visit", "sourceType": "LOCAL_CUSTOM", "isStandardPublished": false },
  "skills": [{ "name": "crm-core", "route": "ok", "missing": false }],
  "skillTokens": "/crm-core",
  "attachments": [{ "fileName": "拜访纪要模板.docx", "mimeType": "application/vnd...", "fileSize": 36864 }],
  "warnings": [],
  "preview": "进入场景后模型看到的上下文（不含 Skill 正文）"
}
```

**失败返回**：

```json
{ "ok": false, "errors": [{ "field": "slashCommand", "message": "指令 /crm 是插件保留指令，请换一个" }], "warnings": [] }
```

或附件错误：

```json
{ "ok": false, "code": "ATTACHMENT_NOT_FOUND", "message": "找不到预设附件：D:\\...\\模板.docx" }
```

要点：

- 只读，不写存档、不写附件。
- 会剥离 `sourceType` / `isStandardPublished` / `readonlyForNormalUser` / `originScenarioId`。
- 会检查保留指令、数量上限、附件可读性/大小/哈希。
- token 默认 10 分钟有效，一次性，绑定当前会话。

## scenario_create

**入参**：

```json
{ "confirmationToken": "scenario_validate 返回的令牌", "confirmed": true }
```

**成功返回**：

```json
{
  "ok": true,
  "card": {
    "scenarioId": "crm_visit",
    "title": "客户拜访纪要",
    "slashCommand": "/visit-note",
    "sourceType": "LOCAL_CUSTOM",
    "isStandardPublished": false,
    "pinnedSkills": ["crm-core"],
    "presetAttachments": [{ "fileName": "拜访纪要模板.docx" }]
  },
  "warnings": [],
  "localOnly": true,
  "standardScenario": false,
  "message": "已创建为本地场景；未设为标准场景"
}
```

**错误码**：

| code | 含义 | 处理 |
|---|---|---|
| `CONFIRMATION_REQUIRED` | `confirmed` 不是 `true` | 先展示确认卡并取得明确确认 |
| `TOKEN_UNKNOWN` | 令牌不存在/已用 | 重新 validate，重新确认 |
| `TOKEN_EXPIRED` | 超过 10 分钟 | 重新 validate |
| `TOKEN_STALE` | 附件在确认后变化 | 告知用户，重新 validate |
| `TOKEN_SESSION_MISMATCH` | 令牌属于别的会话 | 回原会话操作 |
| `TOKEN_IN_USE` | 并发重复提交 | 等待或重新 validate |
| `ATTACHMENT_NOT_FOUND` / `ATTACHMENT_TOO_LARGE` / `ATTACHMENT_EMPTY` | 附件问题 | 指出文件，换路径/压缩/补内容 |
| `SAVE_FAILED` / `CREATE_FAILED` | 保存/创建失败 | 展示字段错误，修正后重新 validate |

要点：

- 唯一写操作；只会创建 `LOCAL_CUSTOM`。
- 不覆盖、不删除已有场景。
- 成功后令牌立即失效；不要重复调用。
- 附件在 create 阶段才复制进附件目录；失败会回滚本次已复制的附件。

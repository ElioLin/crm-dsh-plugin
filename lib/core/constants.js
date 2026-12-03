/**
 * 场景工作台 —— 常量与硬约束。
 *
 * 这里定义的所有上限都会被 Host 端校验读取一次（lib/core/schema.js），
 * 也会通过 `bootstrap` 下发给客户端，前端据此渲染计数与提示，
 * 避免「界面允许输入、后端静默截断」这种生产事故。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 版本与包名的唯一真源是 `package.json`：发版只改一处，避免出现
 * 「package.json 1.11.0 / 代码里 1.11.1」这种让更新器判错新旧的分裂。
 * 读不到（打包裁剪、路径变更）时退回兜底值，绝不让插件因此起不来。
 */
function readManifest() {
  try {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

const manifest = readManifest();

export const PLUGIN_ID = 'crm-workspace';
export const PLUGIN_NAME =
  typeof manifest.name === 'string' && manifest.name !== ''
    ? manifest.name
    : '@runner-corp/dsh-scenario-workspace';
export const PLUGIN_VERSION =
  typeof manifest.version === 'string' && manifest.version !== '' ? manifest.version : '1.11.1';

/**
 * MCP 控制平面服务的默认基础地址。
 *
 * 地址解析只有一条规则：优先 `config.apiBaseUrl`，未配置时直接用这个默认值，
 * 随后统一去掉末尾斜杠。上生产时只需要改 `cordis.patch.yml` 的 `apiBaseUrl`。
 */
export const DEFAULT_MCP_API_BASE_URL = 'http://crmmcptest.runner-corp.com.cn:9000';

/** 插件调用的 MCP 标准场景接口前缀。 */
export const MCP_API_PREFIX = '/api/dsh';

/**
 * 本地身份文件：`<DSH_HOME>/identity.json`，由登录门禁写下当前用户的薪号。
 *
 * `internal_bearer` 模式的「平台用户标识」就是它（MCP 控制面按
 * `sfoa_identity_route.platform_user_id` 查路由），所以插件不需要用户手工填。
 */
export const IDENTITY_FILE = 'identity.json';

/** 身份文件里可能承载平台用户标识的字段，按优先级取第一个非空值。 */
export const IDENTITY_KEYS = Object.freeze(['salary_id', 'salaryId', 'employeeId', 'platformUserId', 'userId']);

/** 登录门禁维护的 Bearer 会话文件（`buntu` 模式的自动 Token 来源）。 */
export const SESSION_TOKEN_FILE = 'dify-token.json';

/**
 * 平台身份头默认名：与 MCP 控制面 `MCP_PLATFORM_USER_HEADER` 的默认值一致。
 * 该部署实际校验 `x-platform-user-id`；老版本插件只发过下面的别名。
 */
export const DEFAULT_PLATFORM_USER_HEADER = 'x-platform-user-id';

/** 历史别名：早期插件/部署约定的身份头，仍然一并发送以兼容旧服务端。 */
export const LEGACY_PLATFORM_USER_HEADER = 'x-sfoa-platform-user';

/** 场景配置文件的 schema 版本；升级结构时必须同步 bump 并写迁移。 */
export const STATE_VERSION = 2;

export const DEFAULT_DATA_DIRNAME = 'crm-workspace';
export const STATE_FILE = 'state.json';
export const BACKUP_FILE = 'state.backup.json';

/** 卡片默认动作类型。 */
export const ACTIONS = Object.freeze(['CREATE', 'UPDATE', 'AUTO']);

/** 表单上下文入口。 */
export const FORM_CONTEXT_ENTRIES = Object.freeze(['STANDARD', 'QUICK_ACTION']);

/** 所有长度/数量上限（字符数按 Unicode 码点计）。 */
export const LIMITS = Object.freeze({
  maxScenarioCards: 200,
  title: 128,
  description: 4000,
  category: 64,
  /** 业务系统名：必填，长度上限。 */
  businessSystem: 32,
  inputDraft: 2000,
  presetAttachments: 20,
  fileName: 200,
  fileSize: 10 * 1024 * 1024,
  attachmentPath: 512,
  version: 32,
  author: 80,
  pinnedSkills: 40,
  skillName: 128,
  objectApiName: 80,
  icon: 64,
  slashCommand: 32,
  /** 整张 activations 表最多保留多少条会话（按最近使用裁剪）。 */
  maxActivations: 50,
  /** 单个会话最多同时叠加多少个场景。 */
  maxScenariosPerSession: 8,
  /* ── DSH-02 可见范围（与服务端 zod 上限一致） ───────────────── */
  /** 单场景最多授权多少个事业体。 */
  businessUnits: 50,
  /** 单场景最多授权多少个平台用户编号。 */
  allowedPlatformUserIds: 500,
  /** 事业体 API 编码长度上限。 */
  businessUnitApi: 64,
  /** 平台用户编号长度上限。 */
  platformUserId: 128,
  /** `GET /platform-users?q=` 的关键词长度上限。 */
  platformUserQuery: 128,
  /** 平台用户检索一次最多返回多少条。 */
  platformUsers: 50,
});

/** 公司标准场景的远端状态；只有 PUBLISHED 会出现在「公司推出的场景」页签。 */
export const SCENARIO_STATUSES = Object.freeze(['PUBLISHED', 'DRAFT', 'ARCHIVED']);

/**
 * 标准场景的可见范围（DSH-02）。
 *
 * `ALL` = 全员可见，是迁移给所有存量场景的默认值，行为与升级前完全一致；
 * `RESTRICTED` = 事业体命中 **或** 白名单命中（并集，没有黑名单）。
 */
export const SCOPE_MODES = Object.freeze(['ALL', 'RESTRICTED']);

/**
 * 事业体 API 编码的合法形态：与服务端 `dshBusinessUnitApiSchema` 完全一致。
 * **大小写敏感**：`SALES_EAST` 与 `sales_east` 是两个不同的值，任何环节都不许折叠。
 */
export const BUSINESS_UNIT_API_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

/**
 * 场景来源：本地自建/克隆 vs 公司标准场景。
 *
 * 兼容旧存档：历史上本地来源写的是 `LOCAL_INSTALLED`，读档时统一迁移为
 * `LOCAL_CUSTOM`（见 schema.js 的 coerceStoredScenario）。
 */
export const SCENARIO_SOURCE_TYPES = Object.freeze({
  LOCAL: 'LOCAL_CUSTOM',
  COMPANY: 'COMPANY_STANDARD',
});

/** 旧版本存档里的来源值 → 当前值。 */
export const LEGACY_SOURCE_TYPES = Object.freeze({
  LOCAL_INSTALLED: 'LOCAL_CUSTOM',
});

/** 场景预设附件的固定角色标识：与用户临时上传的业务归档附件严格区分。 */
export const PRESET_ATTACHMENT_ROLE = 'SCENARIO_PRESET';

/**
 * 预设附件的扩展名白名单：**已放开**，任意扩展名（PPT、压缩包、图片……）都可上传。
 *
 * 这里保留空数组而不是删掉常量，是因为 `bootstrap.taxonomy.presetAttachmentExtensions`
 * 仍以数组形态下发；客户端据此生成 `<input accept>`，空数组即「不限制文件类型」。
 */
export const PRESET_ATTACHMENT_EXTENSIONS = Object.freeze([]);

/** 预设附件的落盘目录（相对插件数据目录）与只读下发路由。 */
export const ASSET_DIRNAME = 'attachments';
export const ASSET_ROUTE = '/crm-workspace/asset';

/**
 * scenarioId：与服务端 zod 校验保持一致。
 * 首字符必须是字母或数字，其余允许字母/数字/点/下划线/连字符，最长 64。
 */
export const SCENARIO_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 服务端保留字：不能作为 scenarioId。 */
export const RESERVED_SCENARIO_IDS = Object.freeze(['permission']);

/**
 * 内置「退出场景」指令名。
 *
 * 命令名必须匹配 `/^[a-z][a-z0-9_-]*$/u`（宿主 commands.register 的约束），
 * 所以这里只能用 ASCII 名，中文只能放在 description 里。
 */
export const EXIT_COMMAND = 'crm-exit';

/**
 * 内置「诊断」指令名：把会话、激活、注入、附件与版本信息一次性打出来。
 * 与 EXIT_COMMAND 同样只能用 ASCII 名（宿主 commands.register 的约束）。
 */
export const DOCTOR_COMMAND = 'crm-doctor';

export function isValidScenarioId(value) {
  return (
    typeof value === 'string' &&
    SCENARIO_ID_PATTERN.test(value) &&
    !RESERVED_SCENARIO_IDS.includes(value.toLowerCase())
  );
}

/** slashCommand：`/` + 小写字母开头，允许小写字母/数字/连字符。 */
export const SLASH_COMMAND_PATTERN = /^\/[a-z][a-z0-9-]{0,31}$/;

/**
 * 能被输入框里的 `/技能名` 手势识别的名字（kebab-case）。
 *
 * 宿主 `dsh-tool-skill` 的扫描正则是 `/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/`：
 * 名字里带大写、下划线、中文或点号的技能，写进草稿也**永远不会**变成技能引用，
 * 只能靠模型自己调 skill 工具。预检据此把这类技能单独标成 not-routable。
 */
export const SKILL_ROUTE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * 宿主的指令表先于技能手势解析：`/crm-exit` 永远是退出指令，不会是同名技能。
 * 这些是插件自己注册的兜底指令（另外每张场景卡的 slashCommand 也会占名）。
 */
export const RESERVED_COMMAND_NAMES = Object.freeze(['crm', EXIT_COMMAND, DOCTOR_COMMAND]);

/** Salesforce 对象 API 名（自定义对象带 `__c`）。 */
export const OBJECT_API_NAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;

/**
 * 业务系统建议值。**不是枚举**：管理员可以在「业务系统」里写任意名字，
 * 这里只给面板的输入建议与前三个默认选项。
 *
 * `key` 是稳定的 ASCII 标识，用于在 DSH 里定位/创建该系统的工作区目录与标题；
 * 自定义业务的 key 按 `businessSystemKey()` 规则从名字派生（见 schema.js）。
 */
export const BUSINESS_SYSTEMS = Object.freeze([
  { key: 'crm', label: 'CRM' },
  { key: 'tapd', label: 'TAPD' },
  { key: 'other', label: '其他' },
]);

/**
 * 插件显示名。
 *
 * 包名是 `@runner-corp/dsh-scenario-workspace`（面向分发），这里是界面上的名字；
 * 两者故意不同：包名要能长期不变，显示名跟着产品走。
 */
export const DISPLAY_NAME = '场景工作台';

/** 管理员新增卡片时的分类建议值（可自由输入，不是枚举）。 */
export const SCENARIO_CATEGORIES = Object.freeze([
  '核心单据管控',
  '客户管理',
  '销售跟进',
  '数据分析',
  '服务支持',
]);

/**
 * 图标目录：键是持久化在卡片里的标识，值是中英文标签。
 * 客户端 `lib/client.js` 持有同一份键的 SVG 图形；未知键会回退到 `sparkles`，
 * 因此升级目录不会让历史卡片变成空白图标。
 */
export const ICON_CATALOG = Object.freeze([
  { id: 'briefcase', zh: '核心单据', en: 'Core record' },
  { id: 'file-plus', zh: '新建单据', en: 'New record' },
  { id: 'edit', zh: '编辑修改', en: 'Edit' },
  { id: 'search', zh: '查询检索', en: 'Search' },
  { id: 'users', zh: '客户', en: 'Customer' },
  { id: 'chart', zh: '分析', en: 'Analytics' },
  { id: 'target', zh: '商机', en: 'Opportunity' },
  { id: 'shield', zh: '权限合规', en: 'Governance' },
  { id: 'clipboard', zh: '流程清单', en: 'Checklist' },
  { id: 'building', zh: '组织', en: 'Organization' },
  { id: 'workflow', zh: '协同流程', en: 'Workflow' },
  { id: 'sparkles', zh: '智能助手', en: 'Assistant' },
]);

export const DEFAULT_ICON = 'sparkles';

export const ICON_IDS = Object.freeze(ICON_CATALOG.map((icon) => icon.id));

/** 场景上下文块在模型请求里的首行标记：用于人工排查与幂等判定。 */
export const CONTEXT_MARKER = '[[crm-workspace:context]]';

/** 注入预算：单个 Skill 正文与整块上下文的上限（字符）。 */
export const INJECTION_BUDGET = Object.freeze({
  perSkill: 16000,
  total: 48000,
});

export const EVENTS = Object.freeze({
  preStep: 'agent/pre-step',
});

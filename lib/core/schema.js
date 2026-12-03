/**
 * 场景配置数据模型（Scenario Configuration Schema）—— 唯一的写入校验入口。
 *
 * 设计原则：
 * 1. 校验只在这里做一次，Host 端 API 全部经过 `normalizeScenario`；
 *    返回值要么是完整的 `ScenarioCardConfig`，要么是字段级错误列表。
 * 2. 「可修复的偏差」不阻断保存（例如 Skill 仓库里暂时找不到某个名、
 *    未知图标标识），以 `warnings` 形式返回并在界面上标红，
 *    避免一次误配就把整张卡片判死。
 * 3. 输出对象的键顺序与对外接口一致，便于持久化文件的 diff 阅读。
 */

import {
  ACTIONS,
  BUSINESS_SYSTEMS,
  BUSINESS_UNIT_API_PATTERN,
  DEFAULT_ICON,
  FORM_CONTEXT_ENTRIES,
  ICON_IDS,
  LEGACY_SOURCE_TYPES,
  LIMITS,
  OBJECT_API_NAME_PATTERN,
  PRESET_ATTACHMENT_ROLE,
  SCENARIO_SOURCE_TYPES,
  SCENARIO_STATUSES,
  SLASH_COMMAND_PATTERN,
  isValidScenarioId,
} from './constants.js';

const FIELD = Object.freeze({
  scenarioId: 'scenarioId',
  title: 'title',
  description: 'description',
  icon: 'icon',
  businessSystem: 'businessSystem',
  category: 'category',
  slashCommand: 'slashCommand',
  enabled: 'enabled',
  pinnedSkills: 'pinnedSkills',
  inputDraft: 'inputDraft',
  presetAttachments: 'presetAttachments',
  version: 'version',
  author: 'author',
  sourceType: 'sourceType',
  originScenarioId: 'originScenarioId',
});

/** 版本号：`1` / `1.0` / `1.0.0` 都会被补成三段，便于比较更新。 */
const VERSION_PATTERN = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;

const MIME_BY_EXTENSION = Object.freeze({
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
});

/** 相对路径：允许一级或多级目录，但不允许 `..`、盘符、反斜杠与协议前缀。 */
const SAFE_RELATIVE_PATH = /^(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

export function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 按 Unicode 码点计数，避免中文/emoji 被 `String.length` 低估或高估。 */
export function charLength(value) {
  return typeof value === 'string' ? [...value].length : 0;
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function asBoolean(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** 把标题压成 ASCII slug；中文标题会得到空串，由调用方兜底。 */
export function slugify(value) {
  return text(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

/**
 * 业务系统名的规范化形态：去首尾空白、把连续空白压成一个空格。
 * 业务系统是自由文本（预设 CRM / TAPD / 其他，可自定义），这里只要求它
 * 能被安全地用作工作区标题与目录名，所以下面还会单独检查路径保留字符。
 */
export function normalizeBusinessSystem(value) {
  return text(value).replace(/\s+/g, ' ');
}

/**
 * 业务系统 → 稳定 ASCII key。用于在 DSH 里定位/创建该系统的工作区：
 * 目录名、工作区标题匹配都用它，因此同一个名字必须永远派生出同一个 key。
 *
 * 预设值直接映射（CRM→crm、TAPD→tapd、其他→other）；自定义值先 slug，
 * 纯中文这类 slug 为空的情况退化为稳定哈希，避免「同名不同工作区」。
 */
export function businessSystemKey(value) {
  const label = normalizeBusinessSystem(value);
  if (label === '') return '';
  const preset = BUSINESS_SYSTEMS.find((item) => item.label.toLowerCase() === label.toLowerCase());
  if (preset) return preset.key;
  const slug = slugify(label).replace(/_+/g, '-').replace(/^-+|-+$/g, '');
  if (slug !== '') return slug.slice(0, 40);
  let hash = 5381;
  for (const ch of label) hash = ((hash * 33) ^ (ch.codePointAt(0) ?? 0)) >>> 0;
  return `sys-${hash.toString(36)}`;
}

/** 业务系统名里不允许出现的字符：它们会被当作工作区目录名的一部分。 */
const BUSINESS_SYSTEM_FORBIDDEN = /[\\/:*?"<>|]/;

/**
 * 生成一个稳定且唯一的 scenarioId。
 * 优先用标题 slug，纯中文标题退化为 `crm_scene`，冲突时追加序号。
 */
export function deriveScenarioId(title, taken = []) {
  const base = slugify(title);
  const prefix = base === '' ? 'crm_scene' : `crm_${base}`;
  const used = new Set(taken);
  if (!used.has(prefix) && isValidScenarioId(prefix)) return prefix;
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${prefix}_${index}`;
    if (!used.has(candidate) && isValidScenarioId(candidate)) return candidate;
  }
  return `${prefix}_${Date.now().toString(36)}`;
}

/** 统一 slashCommand 形态：补前导 `/`、转小写、去空白。 */
export function normalizeSlashCommand(value) {
  const raw = text(value).toLowerCase().replace(/\s+/g, '');
  if (raw === '') return '';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

function dedupeStrings(values) {
  const seen = new Set();
  const result = [];
  for (const value of values) {
    if (seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

/**
 * 可见范围的两个授权列表（DSH-02）：trim、去空、去重、**保留原大小写**。
 *
 * 服务端入库前同样只做 trim/去重/排序，不做大小写折叠 —— 事业体编码与平台用户编号
 * 都是大小写敏感的值（`SALES_EAST` ≠ `sales_east`），任何一端擅自转小写都会让
 * 「授权了但匹配不上」变成一条查不出来的故障。
 *
 * @param {unknown} raw
 * @param {{max?: number, pattern?: RegExp, label?: string}} [options]
 * @returns {{values: string[], overflow: number, invalid: string[]}}
 */
export function normalizeScopeValues(raw, { max = 0, pattern, label = '值' } = {}) {
  if (!Array.isArray(raw)) return { values: [], overflow: 0, invalid: [] };
  const values = [];
  const invalid = [];
  const seen = new Set();
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const item = entry.trim();
    if (item === '') continue;
    if (charLength(item) > LIMITS.platformUserId || (pattern !== undefined && !pattern.test(item))) {
      if (!invalid.includes(item)) invalid.push(item);
      continue;
    }
    if (seen.has(item)) continue;
    seen.add(item);
    values.push(item);
  }
  const overflow = max > 0 && values.length > max ? values.length - max : 0;
  return {
    values: overflow > 0 ? values.slice(0, max) : values,
    overflow,
    // 只回传前几项：错误文案里列 200 条非法编码没有意义。
    invalid: invalid.slice(0, 5),
    label,
  };
}

/** 取小写扩展名（含点）；没有扩展名返回空串。 */
export function extensionOf(fileName) {
  const name = text(fileName);
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index).toLowerCase();
}

export function mimeForFileName(fileName) {
  return MIME_BY_EXTENSION[extensionOf(fileName)] ?? 'application/octet-stream';
}

/**
 * 预设附件不再按扩展名收紧：任意文件都可以作为模板/规则随场景带入。
 *
 * 仍然拒绝的是「无法安全落盘」的名字：空名、`.`/`..`、带路径分隔符或 NUL。
 */
export function isAllowedPresetFile(fileName) {
  const name = text(fileName);
  if (name === '' || name === '.' || name === '..') return false;
  return !/[/\\\0]/.test(name);
}

/**
 * 把版本号补成 `major.minor.patch`；无法识别时返回空串。
 * 允许 `1`、`1.2` 这类懒写法，免得管理员因为少写一段就被判错。
 */
export function normalizeVersion(value) {
  const raw = text(value);
  if (raw === '') return '1.0.0';
  if (VERSION_PATTERN.test(raw)) return raw;
  const parts = raw.split('.');
  if (parts.length > 3) return '';
  const filled = [...parts, '0', '0'].slice(0, 3).map((part) => part.trim());
  if (filled.some((part) => !/^\d{1,4}$/.test(part))) return '';
  return filled.join('.');
}

/**
 * 兼容只带 `url` 的附件视图（老客户端 / 对外卡片视图）。
 *
 * 编辑弹窗的初值来自卡片视图：那里把内部字段 `localPathOrUrl` 收起来、只留
 * 一个可 GET 的 `url`（`/crm-workspace/asset/<文件名>`）。用户不改附件直接保存时，
 * 这份数据会原样交回 Host —— 若这里不还原路径，就会误报「缺少合法的存储路径」。
 * 远端地址（http/https）原样保留；资产路由取文件名末段。
 */
function attachmentPathFromUrl(url) {
  const raw = text(url);
  if (raw === '') return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  const path = raw.split('#')[0].split('?')[0];
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name === '') return '';
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

/**
 * 规范化场景预设附件列表。
 *
 * 这些附件是「场景资产」：随场景安装落盘到插件数据目录，进入场景时挂到输入框，
 * 但**永远不会**被当作业务材料归档到 CRM 单据（block.js 会向模型声明边界）。
 *
 * @param {unknown} raw
 * @param {{fail?: (field: string, message: string) => void, warn?: (field: string, message: string) => void, lenient?: boolean}} [options]
 */
export function normalizePresetAttachments(raw, options = {}) {
  const { fail = () => undefined, warn = () => undefined, lenient = false } = options;
  if (raw === undefined || raw === null || raw === '') return [];
  if (!Array.isArray(raw)) {
    if (!lenient) fail(FIELD.presetAttachments, 'presetAttachments 必须是附件数组');
    return [];
  }
  if (!lenient && raw.length > LIMITS.presetAttachments) {
    fail(FIELD.presetAttachments, `单张卡片最多 ${LIMITS.presetAttachments} 个预设附件`);
    return [];
  }

  const result = [];
  const seen = new Set();
  for (const [index, entry] of raw.entries()) {
    if (!isPlainObject(entry)) {
      if (!lenient) fail(FIELD.presetAttachments, `第 ${index + 1} 个预设附件必须是对象`);
      continue;
    }
    const fileName = text(entry.fileName);
    if (fileName === '' || fileName.includes('/') || fileName.includes('\\')) {
      if (!lenient) fail(FIELD.presetAttachments, `第 ${index + 1} 个预设附件的文件名不合法`);
      continue;
    }
    if (charLength(fileName) > LIMITS.fileName) {
      if (!lenient) fail(FIELD.presetAttachments, `文件名不能超过 ${LIMITS.fileName} 个字符`);
      continue;
    }

    const localPathOrUrl = text(entry.localPathOrUrl) || attachmentPathFromUrl(entry.url);
    const isRemote = /^https?:\/\//i.test(localPathOrUrl);
    if (localPathOrUrl === '' || (!isRemote && !SAFE_RELATIVE_PATH.test(localPathOrUrl))) {
      if (!lenient) {
        fail(FIELD.presetAttachments, `「${fileName}」缺少合法的存储路径或下载地址`);
      }
      continue;
    }
    if (charLength(localPathOrUrl) > LIMITS.attachmentPath) {
      if (!lenient) fail(FIELD.presetAttachments, `附件地址不能超过 ${LIMITS.attachmentPath} 个字符`);
      continue;
    }

    const sizeRaw = Number(entry.fileSize);
    const fileSize = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.trunc(sizeRaw) : 0;
    if (!lenient && fileSize > LIMITS.fileSize) {
      fail(FIELD.presetAttachments, `「${fileName}」超过单附件上限 ${Math.trunc(LIMITS.fileSize / (1024 * 1024))} MB`);
      continue;
    }

    const mimeType = text(entry.mimeType) || mimeForFileName(fileName);
    let attachmentId = text(entry.attachmentId);
    if (attachmentId === '') {
      const slug = slugify(fileName.replace(/\.[^.]+$/, '')) || 'file';
      attachmentId = `att_${slug}_${index + 1}`.slice(0, 64);
    }
    if (!/^[a-z][a-z0-9_-]{5,63}$/.test(attachmentId)) {
      if (!lenient) fail(FIELD.presetAttachments, `附件标识「${attachmentId}」格式不合法（小写字母开头，允许小写字母/数字/下划线/连字符）`);
      continue;
    }
    if (seen.has(attachmentId)) {
      if (!lenient) fail(FIELD.presetAttachments, `附件标识「${attachmentId}」重复`);
      continue;
    }
    seen.add(attachmentId);

    const sha256Raw = text(entry.sha256).toLowerCase();
    const sha256 = /^[a-f0-9]{64}$/.test(sha256Raw) ? sha256Raw : '';
    const downloadUrl = text(entry.downloadUrl);
    const originScenario = text(entry.scenarioId);

    result.push({
      attachmentId,
      fileName,
      mimeType,
      localPathOrUrl,
      fileSize,
      // 固定标识：与用户临时上传的业务归档附件区分开，注入时据此做防误传声明。
      role: PRESET_ATTACHMENT_ROLE,
      ...(sha256 === '' ? {} : { sha256 }),
      ...(downloadUrl === '' ? {} : { downloadUrl }),
      ...(originScenario === '' ? {} : { scenarioId: originScenario }),
    });
  }

  if (!lenient && result.length === 0 && raw.length > 0) {
    warn(FIELD.presetAttachments, '没有任何合法的预设附件，已按空列表保存');
  }
  return result;
}

/**
 * 规范化 + 校验一张场景卡片。
 *
 * @param {unknown} raw 管理员提交的原始对象
 * @param {object} [options]
 * @param {ReadonlyArray<{scenarioId: string, slashCommand?: string}>} [options.existing] 已有卡片（用于唯一性）
 * @param {ReadonlyArray<string>} [options.skillNames] 当前 Skill 仓库里的名字（用于 warning）
 * @param {number} [options.maxCards] 卡片数量上限（新建时生效）
 * @param {string} [options.previousId] 编辑前的 scenarioId（改 id 时排除自身）
 * @returns {{ok: true, card: object, warnings: Array<{field: string, message: string}>}
 *          | {ok: false, errors: Array<{field: string, message: string}>, warnings: Array<{field: string, message: string}>}}
 */
export function normalizeScenario(raw, options = {}) {
  const {
    existing = [],
    skillNames = [],
    maxCards = LIMITS.maxScenarioCards,
    previousId,
    strictScope = false,
  } = options;

  const errors = [];
  const warnings = [];
  const fail = (field, message) => errors.push({ field, message });
  const warn = (field, message) => warnings.push({ field, message });

  if (!isPlainObject(raw)) {
    return { ok: false, errors: [{ field: '', message: '场景配置必须是一个 JSON 对象' }], warnings };
  }

  const others = existing.filter((item) => item && item.scenarioId !== previousId);

  /* ── 标题 ───────────────────────────────────────────────────── */
  const title = text(raw.title);
  if (title === '') fail(FIELD.title, '标题必填：业务人员在卡片上看到的第一行文字');
  else if (charLength(title) > LIMITS.title) fail(FIELD.title, `标题不能超过 ${LIMITS.title} 个字符`);

  /* ── 场景介绍（选填；1.13.0 起合并了原「开场引导语」） ───────── */
  // 一个字段同时承担两件事：
  //   1. 注入块里的「场景说明（管理员填写）」——给模型读；
  //   2. 新会话输入框上方的「场景开场」卡片正文——给业务人员读。
  // 因此它们是同一段文字，不再分两个栏位（旧版两个栏位内容几乎总是一样）。
  // 老存档里的 `welcomeMessage` 只作兜底：场景介绍为空时读进它，
  // 否则升级后旧卡片的描述会凭空消失。
  const description = text(raw.description) || text(raw.welcomeMessage);
  if (charLength(description) > LIMITS.description) {
    fail(FIELD.description, `场景介绍不能超过 ${LIMITS.description} 个字符`);
  }

  /* ── 图标 ───────────────────────────────────────────────────── */
  const iconRaw = text(raw.icon);
  let icon = iconRaw === '' ? DEFAULT_ICON : iconRaw;
  if (!ICON_IDS.includes(icon)) {
    warn(FIELD.icon, `未知图标标识「${iconRaw}」，已回退为默认图标`);
    icon = DEFAULT_ICON;
  }

  /* ── 业务系统（必填） ───────────────────────────────────────── */
  const businessSystem = normalizeBusinessSystem(raw.businessSystem);
  let systemKey = '';
  if (businessSystem === '') {
    fail(FIELD.businessSystem, '业务系统必填：例如 CRM / TAPD / 其他，也可以填自己的系统名');
  } else if (charLength(businessSystem) > LIMITS.businessSystem) {
    fail(FIELD.businessSystem, `业务系统不能超过 ${LIMITS.businessSystem} 个字符`);
  } else if (BUSINESS_SYSTEM_FORBIDDEN.test(businessSystem)) {
    fail(FIELD.businessSystem, '业务系统名不能包含 \\ / : * ? " < > | 这些字符（它会作为工作区目录名）');
  } else {
    systemKey = businessSystemKey(businessSystem);
    if (systemKey === '') fail(FIELD.businessSystem, '业务系统名无法生成稳定的工作区标识，请换一个名字');
  }

  /* ── 分类（选填：只作补充说明，面板按业务系统过滤） ─────────── */
  const category = text(raw.category);
  if (charLength(category) > LIMITS.category) fail(FIELD.category, `分类不能超过 ${LIMITS.category} 个字符`);

  /* ── 快捷指令 ───────────────────────────────────────────────── */
  const slashCommand = normalizeSlashCommand(raw.slashCommand);
  if (slashCommand === '') fail(FIELD.slashCommand, '快捷唤醒指令必填，例如 /record');
  else if (!SLASH_COMMAND_PATTERN.test(slashCommand)) {
    fail(FIELD.slashCommand, '指令格式：/ 开头，仅小写字母、数字、连字符，长度不超过 32，例如 /record');
  } else {
    const clash = others.find((item) => normalizeSlashCommand(item.slashCommand) === slashCommand);
    if (clash) {
      fail(FIELD.slashCommand, `指令 ${slashCommand} 已被「${clash.title || clash.scenarioId}」占用`);
    }
  }

  /* ── scenarioId ─────────────────────────────────────────────── */
  const ids = others.map((item) => item.scenarioId).filter((id) => typeof id === 'string');
  let scenarioId = text(raw.scenarioId);
  if (scenarioId === '') {
    scenarioId = deriveScenarioId(title, ids);
  } else if (!isValidScenarioId(scenarioId)) {
    fail(
      FIELD.scenarioId,
      '场景编码格式：字母或数字开头，仅字母、数字、点、下划线、连字符，最长 64，且不能是保留字 permission',
    );
  } else if (ids.includes(scenarioId)) {
    fail(FIELD.scenarioId, `场景编码 ${scenarioId} 已存在`);
  }

  /* ── 开关 ───────────────────────────────────────────────────── */
  const enabled = asBoolean(raw.enabled, true);

  /* ── pinnedSkills（顺序即执行顺序） ─────────────────────────── */
  const pinnedSkillsRaw = Array.isArray(raw.pinnedSkills) ? raw.pinnedSkills : [];
  const pinnedSkills = [];
  for (const entry of pinnedSkillsRaw) {
    if (typeof entry !== 'string') {
      fail(FIELD.pinnedSkills, 'pinnedSkills 只能包含 Skill 标识字符串');
      continue;
    }
    const name = entry.trim();
    if (name === '') continue;
    if (charLength(name) > LIMITS.skillName) {
      fail(FIELD.pinnedSkills, `Skill 标识过长（上限 ${LIMITS.skillName} 个字符）：${name.slice(0, 40)}…`);
      continue;
    }
    pinnedSkills.push(name);
  }
  const dedupedSkills = dedupeStrings(pinnedSkills);
  if (dedupedSkills.length !== pinnedSkills.length) {
    warn(FIELD.pinnedSkills, '已自动去除重复的 Skill 标识');
  }
  if (dedupedSkills.length > LIMITS.pinnedSkills) {
    fail(FIELD.pinnedSkills, `单张卡片最多绑定 ${LIMITS.pinnedSkills} 个 Skill`);
  }
  if (dedupedSkills.length === 0) {
    warn(FIELD.pinnedSkills, '尚未绑定任何 Skill：进入场景后模型只拿到场景说明，不会显式加载技能栈');
  }
  if (Array.isArray(skillNames) && skillNames.length > 0) {
    const known = new Set(skillNames);
    const missing = dedupedSkills.filter((name) => !known.has(name));
    if (missing.length > 0) {
      warn(
        FIELD.pinnedSkills,
        `以下 Skill 未出现在面板可见的 Skill 视图（仍会按名称注入，执行时由模型自行加载）：${missing.join('、')}`,
      );
    }
  }

  /* ── prePinnedContext ──────────────────────────────────────── */
  // 这里只剩「允许附件」是可配置项。目标对象 / 默认动作 / 表单入口由模型按上下文
  // 自行判断，界面已不再暴露；存档里若带着历史值，只做收敛（坏值丢弃或回落默认），
  // 绝不用一个用户看不见的字段把保存卡死。
  const contextRaw = isPlainObject(raw.prePinnedContext) ? raw.prePinnedContext : {};
  const objectApiNameRaw = text(contextRaw.defaultObjectApiName);
  const objectApiName = OBJECT_API_NAME_PATTERN.test(objectApiNameRaw) ? objectApiNameRaw : '';

  const actionRaw = text(contextRaw.defaultAction).toUpperCase();
  const defaultAction = ACTIONS.includes(actionRaw) ? actionRaw : 'AUTO';

  const entryRaw = text(contextRaw.formContextEntry).toUpperCase();
  const formContextEntry = FORM_CONTEXT_ENTRIES.includes(entryRaw) ? entryRaw : 'STANDARD';

  const allowAttachments = asBoolean(contextRaw.allowAttachments, false);

  /* ── 输入框预填（inputDraft，1.13.0 起必填） ───────────────── */
  // 场景的价值就是「预设智能体要执行的内容」：没有这段模板，进场景后输入框是空的，
  // 业务人员只能自己想一句，场景就退化成一个技能栈快捷方式。所以这里必须填。
  const inputDraft = text(raw.inputDraft);
  if (inputDraft === '') {
    fail(FIELD.inputDraft, '输入框预填内容必填：进入场景时会原样写进新会话输入框，写清楚这一句该填什么');
  } else if (charLength(inputDraft) > LIMITS.inputDraft) {
    fail(FIELD.inputDraft, `输入框预填内容不能超过 ${LIMITS.inputDraft} 个字符`);
  }

  /* ── 场景预设附件 ───────────────────────────────────────────── */
  const presetAttachments = normalizePresetAttachments(raw.presetAttachments, { fail, warn });

  /* ── 发布元数据 ─────────────────────────────────────────────── */
  const sourceRawRaw = text(raw.sourceType).toUpperCase();
  const sourceRaw = LEGACY_SOURCE_TYPES[sourceRawRaw] ?? sourceRawRaw;
  const sourceAllowed = [SCENARIO_SOURCE_TYPES.LOCAL, SCENARIO_SOURCE_TYPES.COMPANY];
  let sourceType = sourceRaw === '' ? SCENARIO_SOURCE_TYPES.LOCAL : sourceRaw;
  if (!sourceAllowed.includes(sourceType)) {
    warn(FIELD.sourceType, `未知场景来源「${sourceRawRaw}」，已按本地场景保存`);
    sourceType = SCENARIO_SOURCE_TYPES.LOCAL;
  }

  const companyStandard = sourceType === SCENARIO_SOURCE_TYPES.COMPANY;
  const isStandardPublished = companyStandard || asBoolean(raw.isStandardPublished, false);
  // 公司标准场景对普通用户永远只读；本地场景保留调用方声明的值。
  const readonlyForNormalUser = companyStandard ? true : asBoolean(raw.readonlyForNormalUser, false);

  /* ── 可见范围（DSH-02） ─────────────────────────────────────── */
  // 只有标准场景有「发给谁」的问题；本地卡的这两个字段只是随卡片往返，
  // 因此宽松收敛、不做硬校验（老存档缺字段按 `ALL` 处理，整张卡照旧可用）。
  //
  // `strictScope` 只在「真的要写服务端」的两条路径（create/update 标准场景）打开：
  // 那时候「RESTRICTED 却一个授权都没有」会被服务端 400 拒掉，本地先拦一次，
  // 用户才知道该补哪一格，而不是收到一句 zod 套话。
  const scopeSource = isPlainObject(raw.scope) ? raw.scope : raw;
  const scopeModeRaw = text(scopeSource.scopeMode).toUpperCase();
  const scopeMode = scopeModeRaw === 'RESTRICTED' ? 'RESTRICTED' : 'ALL';
  const unitResult = normalizeScopeValues(scopeSource.businessUnitApis, {
    max: LIMITS.businessUnits,
    pattern: BUSINESS_UNIT_API_PATTERN,
    label: '事业体编码',
  });
  const userResult = normalizeScopeValues(scopeSource.allowedPlatformUserIds, {
    max: LIMITS.allowedPlatformUserIds,
    label: '平台用户编号',
  });
  const businessUnitApis = unitResult.values;
  const allowedPlatformUserIds = userResult.values;
  if (strictScope === true && scopeMode === 'RESTRICTED') {
    if (businessUnitApis.length === 0 && allowedPlatformUserIds.length === 0) {
      fail('scope', '指定范围至少要有一个事业体或一个用户，否则等于把场景对所有人藏起来');
    }
    if (unitResult.overflow > 0) {
      fail('scope', `最多授权 ${LIMITS.businessUnits} 个事业体（当前多出 ${unitResult.overflow} 个）`);
    }
    if (userResult.overflow > 0) {
      fail('scope', `最多授权 ${LIMITS.allowedPlatformUserIds} 个平台用户（当前多出 ${userResult.overflow} 个）`);
    }
    if (unitResult.invalid.length > 0) {
      fail('scope', `事业体编码格式不合法：${unitResult.invalid.join('、')}（字母或数字开头，允许字母/数字/点/下划线/连字符/冒号）`);
    }
    if (userResult.invalid.length > 0) {
      fail('scope', `平台用户编号不合法（最多 ${LIMITS.platformUserId} 个字符）：${userResult.invalid.join('、')}`);
    }
  } else {
    if (unitResult.overflow > 0 || userResult.overflow > 0) {
      warn('scope', '可见范围超过上限，已截断保存；请到 MCP 后台核对授权清单');
    }
    if (unitResult.invalid.length > 0 || userResult.invalid.length > 0) {
      warn('scope', '可见范围里有格式不合法的条目，已忽略');
    }
  }

  const versionRaw = text(raw.version);
  const version = normalizeVersion(versionRaw === '' ? '1.0.0' : versionRaw);
  if (version === '') fail(FIELD.version, '版本号格式：主.次.修订，例如 1.0.0');

  const revisionRaw = Number(raw.revision);
  const revision = Number.isFinite(revisionRaw) && revisionRaw >= 0 ? Math.trunc(revisionRaw) : 0;

  const statusRaw = text(raw.status).toUpperCase();
  const status = SCENARIO_STATUSES.includes(statusRaw)
    ? statusRaw
    : companyStandard
      ? 'PUBLISHED'
      : 'DRAFT';

  const author = text(raw.author);
  if (charLength(author) > LIMITS.author) fail(FIELD.author, `创建人不能超过 ${LIMITS.author} 个字符`);

  // 公司标准场景的原始编码：安装到本地后仍然记住它，用于「是否需要更新」与已安装标记。
  const originRaw = text(raw.originScenarioId);
  let originScenarioId = originRaw;
  if (originRaw !== '' && !isValidScenarioId(originRaw)) {
    warn(FIELD.originScenarioId, `来源场景编码「${originRaw}」不合法，已忽略`);
    originScenarioId = '';
  }

  /* ── 数量上限（仅新建） ─────────────────────────────────────── */
  if (previousId === undefined && existing.length >= maxCards) {
    fail('', `场景卡片数量已达上限（${maxCards}），请先归档或删除不再使用的卡片`);
  }

  if (errors.length > 0) return { ok: false, errors, warnings };

  return {
    ok: true,
    warnings,
    card: {
      scenarioId,
      title,
      description,
      icon,
      businessSystem,
      businessSystemKey: systemKey,
      category,
      slashCommand,
      enabled,
      pinnedSkills: dedupedSkills,
      prePinnedContext: {
        ...(objectApiName === '' ? {} : { defaultObjectApiName: objectApiName }),
        defaultAction,
        formContextEntry,
        allowAttachments,
      },
      inputDraft,
      presetAttachments,
      sourceType,
      readonlyForNormalUser,
      isStandardPublished,
      status,
      // 可见范围（DSH-02）：老存档没有这两个字段时按「全员可见 + 空列表」补齐，
      // 绝不能因为缺字段就把整张卡判死（1.16.1 的存档里一条都没有）。
      scopeMode,
      businessUnitApis,
      allowedPlatformUserIds,
      version,
      revision,
      author,
      originScenarioId,
      ...(text(raw.createdByPlatformUid) === '' ? {} : { createdByPlatformUid: text(raw.createdByPlatformUid) }),
      ...(text(raw.createdByCrmUser) === '' ? {} : { createdByCrmUser: text(raw.createdByCrmUser) }),
      ...(text(raw.updatedAt) === '' ? {} : { updatedAt: text(raw.updatedAt) }),
      // 已安装、但当前账号已经看不到这张标准场景了（被收回可见性 / 下架）。
      // 它只是本机的一个标记：副本与资产都还在，激活也不清，见 performSync 的三态算法。
      ...(raw.remoteUnavailable === true ? { remoteUnavailable: true } : {}),
    },
  };
}

/**
 * 读取持久化文件时使用：只做形状收敛，不产生错误（错误文件由 store 处理）。
 * 与 `normalizeScenario` 的区别是不要求必填项全齐，坏卡片会被过滤掉。
 */
export function coerceStoredScenario(raw) {
  if (!isPlainObject(raw)) return undefined;
  // 存档只做形状收敛：把历史上可能脏掉的元数据先修平，避免整张卡片被丢弃。
  const candidate = { ...raw };
  candidate.presetAttachments = normalizePresetAttachments(raw.presetAttachments, { lenient: true });
  candidate.version = normalizeVersion(raw.version) || '1.0.0';
  if (typeof candidate.author === 'string' && charLength(candidate.author) > LIMITS.author) {
    candidate.author = [...candidate.author].slice(0, LIMITS.author).join('');
  }
  // 1.7.0 之前没有「业务系统」这个必填项：老卡片统一归到 CRM（本插件此前的唯一业务域），
  // 否则新增的必填校验会把整张卡片判死，用户已有的场景会凭空消失。
  if (normalizeBusinessSystem(candidate.businessSystem) === '') {
    const preset = BUSINESS_SYSTEMS.find(
      (item) => item.key === String(candidate.businessSystemKey ?? '').trim().toLowerCase(),
    );
    candidate.businessSystem = preset === undefined ? 'CRM' : preset.label;
  }
  // 1.13.0 的字段合并：`welcomeMessage` 并入 `description`，且 `inputDraft` 变成必填。
  // 老卡片升级后必须还能打开——否则「两个栏位合并」的结果是用户的场景列表变短。
  // 迁移方向按旧版的显示契约来：场景介绍为空时继承旧的开场引导语；
  // 输入框预填为空时继承旧的开场引导语（旧版预填本来就是 `inputDraft || welcomeMessage`），
  // 再退到场景介绍。迁移只在这里做，不污染 `normalizeScenario` 的写入校验。
  const legacyWelcome = text(candidate.welcomeMessage);
  if (text(candidate.description) === '' && legacyWelcome !== '') {
    candidate.description = legacyWelcome;
  }
  if (text(candidate.inputDraft) === '') {
    candidate.inputDraft = legacyWelcome || text(candidate.description);
  }
  delete candidate.welcomeMessage;
  const result = normalizeScenario(candidate, { existing: [], skillNames: [] });
  if (result.ok) return result.card;
  return undefined;
}

/** 在数组里移动一张卡片，返回新数组（不修改入参）。 */
export function moveScenario(list, scenarioId, direction) {
  const items = [...list];
  const index = items.findIndex((item) => item.scenarioId === scenarioId);
  if (index < 0) return { ok: false, message: `未找到场景 ${scenarioId}` };
  const target = direction === 'up' ? index - 1 : index + 1;
  if (target < 0 || target >= items.length) {
    return { ok: false, message: direction === 'up' ? '已经是第一张卡片' : '已经是最后一张卡片' };
  }
  const [moved] = items.splice(index, 1);
  items.splice(target, 0, moved);
  return { ok: true, items };
}

/** 复制一张卡片（新编码、新指令、标题加「副本」），返回未校验的草稿。 */
export function duplicateScenario(card, taken = []) {
  const candidate = `${card.scenarioId}_copy`.slice(0, 64);
  const base = isValidScenarioId(candidate) ? candidate : 'crm_copy';
  let scenarioId = base;
  for (let index = 2; taken.includes(scenarioId); index += 1) {
    scenarioId = `${base.slice(0, 60)}_${index}`;
  }
  const usedCommands = new Set(taken);
  let slashCommand = `${card.slashCommand}-copy`;
  if (usedCommands.has(slashCommand)) slashCommand = `${card.slashCommand}-${Date.now().toString(36).slice(-3)}`;
  return {
    ...card,
    scenarioId,
    title: `${card.title}（副本）`.slice(0, LIMITS.title),
    slashCommand: slashCommand.slice(0, LIMITS.slashCommand),
    sourceType: SCENARIO_SOURCE_TYPES.LOCAL,
    readonlyForNormalUser: false,
    isStandardPublished: false,
    originScenarioId: '',
    presetAttachments: (card.presetAttachments ?? []).map((item) => ({ ...item })),
  };
}

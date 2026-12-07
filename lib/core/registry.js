/**
 * MCP 控制平面（`/api/dsh/**`）客户端 + 远端/本地场景的双向映射。
 *
 * 这里只做三件事：
 *   1. 解析基础地址（`config.apiBaseUrl` → 默认值，去末尾斜杠）；
 *   2. 按契约调用 8 个标准场景接口（带身份头、超时、correlationId 提取）；
 *   3. 在远端「主字段 + scenarioPayload」与本地扁平场景结构之间转换。
 *
 * 红线：`POST/PUT` 的服务端请求体绝不能出现 version / revision / createdAt /
 * updatedAt / presetAttachments（顶层与 scenarioPayload 内都不行），否则服务端
 * zod 会直接返回 400 DSH_SCENARIO_INPUT_INVALID。所有写请求统一经过
 * `toRemoteWritePayload`，禁止在别处手拼请求体。
 */

import { createHash } from 'node:crypto';

import {
  businessSystemKey,
  normalizeBusinessSystem,
} from './schema.js';
import {
  DEFAULT_ICON,
  DEFAULT_MCP_API_BASE_URL,
  DEFAULT_PLATFORM_USER_HEADER,
  BUSINESS_UNIT_API_PATTERN,
  LEGACY_PLATFORM_USER_HEADER,
  LIMITS,
  MCP_API_PREFIX,
  PLUGIN_ID,
  PRESET_ATTACHMENT_ROLE,
  SCENARIO_SOURCE_TYPES,
  isValidScenarioId,
} from './constants.js';
import {
  isAllowedPresetFile,
  mimeForFileName,
  normalizeScopeValues,
  normalizeVersion,
} from './schema.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_DOWNLOAD_BYTES = LIMITS.fileSize;

/** 服务端严格禁止出现在 POST/PUT 请求体里的字段（顶层与 scenarioPayload 内）。 */
export const FORBIDDEN_WRITE_FIELDS = Object.freeze([
  'version',
  'revision',
  'createdAt',
  'updatedAt',
  'presetAttachments',
]);

const ACTIONS = Object.freeze(['CREATE', 'UPDATE', 'AUTO']);
const FORM_CONTEXT_ENTRIES = Object.freeze(['STANDARD', 'QUICK_ACTION']);
const STATUS_VALUES = Object.freeze(['PUBLISHED', 'DRAFT', 'ARCHIVED']);

/** 远端契约要求 category 非空，本地选填；发远端时用这个占位分类兜底。 */
const REMOTE_DEFAULT_CATEGORY = '未分类';

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function truncateText(value, max) {
  const raw = String(value ?? '');
  return [...raw].length <= max ? raw : [...raw].slice(0, max).join('');
}

function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
}

function uniqueStrings(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const item = text(value);
    if (item === '' || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function normalizeSha256(value) {
  const raw = text(value).toLowerCase();
  return /^[a-f0-9]{64}$/.test(raw) ? raw : '';
}

/** 单一优先级：显式 apiBaseUrl → 内置默认值，并去掉末尾斜杠。 */
export function resolveApiBaseUrl(value) {
  const raw = text(value);
  const base = raw === '' ? DEFAULT_MCP_API_BASE_URL : raw;
  return base.replace(/\/+$/, '');
}

/** 远端 `downloadUrl` 可能是相对路径，必须基于 apiBaseUrl 拼成完整地址。 */
export function resolveAttachmentUrl(downloadUrl, apiBaseUrl = DEFAULT_MCP_API_BASE_URL) {
  const raw = text(downloadUrl);
  if (raw === '') return '';
  if (/^https?:\/\//i.test(raw)) return raw;
  try {
    return new URL(raw, resolveApiBaseUrl(apiBaseUrl)).toString();
  } catch {
    return '';
  }
}

/** 公司标准场景的本地快捷指令：由 scenarioId 推导，保证能被本地 schema 接受。 */
export function deriveSlashCommandFromScenarioId(scenarioId) {
  const slug = text(scenarioId)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const safe = slug === '' ? 'scene' : /^[a-z]/.test(slug) ? slug : `s-${slug}`.slice(0, 32);
  return `/${safe}`;
}

function sanitizeAttachmentId(raw, index) {
  const candidate = text(raw)
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .slice(0, 64);
  if (/^[a-z][a-z0-9_-]{5,63}$/.test(candidate)) return candidate;
  const fragment = candidate.replace(/^[^a-z]+/, '').slice(0, 40) || 'remote';
  return `att_${fragment}_${index + 1}`.slice(0, 64);
}

/**
 * 服务端 `auth` 块 → 本地结构。
 *
 * DSH-02 之后「认证」与「写授权」是两件事：只有平台用户档案（没有身份路由、
 * 没有 CRM 账号）的人也是合法调用者，`crmUsername` 为 `null` 是正常状态，不是缺字段。
 * `businessUnitApi` / `businessUnitLabel` 只用于解释「为什么我看不到某个场景」，
 * 不参与任何本地判定 —— 可见性由服务端过滤，插件不要自己再算一遍。
 */
function normalizeAuth(raw) {
  const source = asObject(raw);
  return {
    authenticated: source.authenticated === true,
    platformUserId: text(source.platformUserId) || null,
    crmUsername: text(source.crmUsername) || null,
    canManageStandardScenario: source.canManageStandardScenario === true,
    businessUnitApi: text(source.businessUnitApi) || null,
    businessUnitLabel: text(source.businessUnitLabel) || null,
  };
}

export { normalizeAuth };

function normalizePrePinnedContext(raw) {
  const source = asObject(raw);
  const action = text(source.defaultAction).toUpperCase();
  const entry = text(source.formContextEntry).toUpperCase();
  const result = {
    defaultAction: ACTIONS.includes(action) ? action : 'AUTO',
    formContextEntry: FORM_CONTEXT_ENTRIES.includes(entry) ? entry : 'STANDARD',
    allowAttachments: source.allowAttachments === true,
  };
  const objectApiName = text(source.defaultObjectApiName);
  if (objectApiName !== '') result.defaultObjectApiName = objectApiName;
  return result;
}

/**
 * 远端附件 → 本地附件的公共视图。
 * `localPathOrUrl` 一律使用 `new URL(downloadUrl, apiBaseUrl)` 的完整地址，
 * 后续由 Host 在安装/升级时下载并缓存到资产目录。
 */
export function fromRemoteAttachment(raw, index, apiBaseUrl, scenarioId) {
  const source = asObject(raw);
  const fileName = text(source.fileName ?? source.name);
  if (fileName === '' || fileName.includes('/') || fileName.includes('\\')) return undefined;
  if (!isAllowedPresetFile(fileName)) return undefined;

  const downloadUrl = text(source.downloadUrl ?? source.url);
  const resolved = resolveAttachmentUrl(downloadUrl, apiBaseUrl);
  if (resolved === '') return undefined;

  const attachmentId = sanitizeAttachmentId(source.attachmentId ?? source.id, index);
  const sizeRaw = Number(source.fileSize ?? source.size);
  const fileSize = Number.isFinite(sizeRaw) && sizeRaw >= 0 ? Math.trunc(sizeRaw) : 0;

  return {
    attachmentId,
    fileName,
    mimeType: text(source.mimeType) || mimeForFileName(fileName),
    localPathOrUrl: resolved,
    fileSize,
    sha256: normalizeSha256(source.sha256 ?? source.contentSha256 ?? source.checksum),
    downloadUrl: downloadUrl === '' ? resolved : downloadUrl,
    // 场景预设附件的固定角色：注入块据此声明「不得归档到 CRM 单据」。
    role: PRESET_ATTACHMENT_ROLE,
    scenarioId: text(source.scenarioId) || scenarioId,
  };
}

/**
 * 远端场景 → 本地扁平场景。
 *
 * @param {object} remote 服务端返回的场景对象
 * @param {string} apiBaseUrl MCP 服务基础地址
 * @param {{local?: object}} [options.local] 本地已安装卡片（保留 slashCommand/enabled/排序）
 */
export function fromRemoteScenario(remote, apiBaseUrl = DEFAULT_MCP_API_BASE_URL, options = {}) {
  const source = asObject(remote);
  const scenarioId = text(source.scenarioId);
  if (!isValidScenarioId(scenarioId)) return undefined;

  const payload = asObject(source.scenarioPayload);
  const local = asObject(options.local);
  /** 规范结构是 `scenarioPayload.*`；同时容忍旧服务端把字段平铺在顶层。 */
  const pick = (key) => (payload[key] !== undefined ? payload[key] : source[key]);
  const title = truncateText(text(source.title) || scenarioId, LIMITS.title);
  // 1.13.0 起「开场引导语」并入「场景介绍」：远端旧数据里可能还带着
  // scenarioPayload.welcomeMessage，只在 description 缺失时把它读进来，
  // 这样旧的服务端数据升级后仍然有场景说明。
  const legacyWelcome = truncateText(text(pick('welcomeMessage')), LIMITS.description);
  const description = truncateText(
    text(source.description) || legacyWelcome || `${title}（公司标准场景）`,
    LIMITS.description,
  );
  const category = truncateText(text(source.category) || '核心单据管控', LIMITS.category);
  // 远端（老服务端）还没下发业务系统：按 CRM 兜底。业务系统在本地是必填，
  // 但「导入公司场景」不该因为服务端字段滞后而整张失败。
  const businessSystem =
    truncateText(normalizeBusinessSystem(pick('businessSystem') ?? source.businessSystem), LIMITS.businessSystem) ||
    'CRM';
  const version = normalizeVersion(source.version) || '1.0.0';
  const revisionRaw = Number(source.revision);
  const revision = Number.isFinite(revisionRaw) && revisionRaw >= 0 ? Math.trunc(revisionRaw) : 0;
  const statusRaw = text(source.status).toUpperCase();
  const status = STATUS_VALUES.includes(statusRaw) ? statusRaw : 'PUBLISHED';

  const pinnedSkillsRaw = pick('pinnedSkills');
  const pinnedSkills = Array.isArray(pinnedSkillsRaw)
    ? uniqueStrings(
        pinnedSkillsRaw
          .filter((item) => typeof item === 'string')
          .filter((item) => [...item.trim()].length <= LIMITS.skillName),
      ).slice(0, LIMITS.pinnedSkills)
    : [];

  const remoteAttachments = Array.isArray(source.presetAttachments) ? source.presetAttachments : [];
  const presetAttachments = [];
  for (const [index, item] of remoteAttachments.entries()) {
    if (presetAttachments.length >= LIMITS.presetAttachments) break;
    const attachment = fromRemoteAttachment(item, index, apiBaseUrl, scenarioId);
    if (attachment !== undefined) presetAttachments.push(attachment);
  }

  const localSlash = text(local.slashCommand);
  const slashCommand =
    /^\/[a-z][a-z0-9-]{0,31}$/.test(localSlash)
      ? localSlash
      : deriveSlashCommandFromScenarioId(scenarioId);

  // 可见范围（DSH-02）：老服务端没有这两个字段，按「全员可见 + 空列表」兜底。
  // 非管理者拿到的 `allowedPlatformUserIds` 恒为 `[]`（服务端刻意不下发），
  // 这里不区分「没有白名单」与「看不到白名单」—— 插件不需要知道，也不能拿它做判断。
  const scopeMode = text(source.scopeMode).toUpperCase() === 'RESTRICTED' ? 'RESTRICTED' : 'ALL';
  const businessUnitApis = normalizeScopeValues(source.businessUnitApis, {
    max: LIMITS.businessUnits,
    pattern: BUSINESS_UNIT_API_PATTERN,
  }).values;
  const allowedPlatformUserIds = normalizeScopeValues(source.allowedPlatformUserIds, {
    max: LIMITS.allowedPlatformUserIds,
  }).values;

  return {
    scenarioId,
    title,
    description,
    icon: text(pick('icon')) || text(local.icon) || DEFAULT_ICON,
    businessSystem,
    businessSystemKey: businessSystemKey(businessSystem),
    category,
    slashCommand,
    enabled: local.enabled !== false,
    pinnedSkills,
    prePinnedContext: normalizePrePinnedContext(pick('prePinnedContext')),
    // 输入框预填在本地是必填项：远端没给模板时依次退到本机已有模板、旧的开场引导语、
    // 最后退到场景介绍本身。**不能**回落到空串——空串会让安装/复制这张卡片在
    // normalizeScenario 里被判成「输入框预填内容必填」而整张失败。
    inputDraft: truncateText(
      text(pick('inputDraft')) || text(local.inputDraft) || legacyWelcome || description,
      LIMITS.inputDraft,
    ),
    presetAttachments,
    sourceType: SCENARIO_SOURCE_TYPES.COMPANY,
    readonlyForNormalUser: true,
    isStandardPublished: true,
    status,
    scopeMode,
    businessUnitApis,
    allowedPlatformUserIds,
    version,
    revision,
    // 「创建人」在本地永远表示 DSH 里创建/安装这张卡片的人：
    // 远端只提供 createdByCrmUser / createdByPlatformUid（Salesforce 账号与平台工号），
    // 两者都不写进 author，避免把另一个系统的用户名显示成创建人。
    author: truncateText(text(local.author), LIMITS.author),
    originScenarioId: scenarioId,
    createdByPlatformUid: text(source.createdByPlatformUid),
    createdByCrmUser: text(source.createdByCrmUser),
    updatedAt: text(source.updatedAt),
  };
}

/**
 * 可见范围 → 请求体里的顶层 `scope`（DSH-02）。
 *
 * 为什么要单独一个函数：`scope` 是**顶层**字段，和 `businessSystem` 不一样 ——
 * 服务端顶层是 zod `.strict()`，只能出现契约里写明的键；而 `scenarioPayload`
 * 是 `.passthrough()`，塞进去服务端照收但永远不会当成可见范围生效。
 *
 * 传 `undefined` / 不认识的 `scopeMode` 一律返回 `undefined`（= 整块省略），
 * 语义是「保持原值」，新建即 `ALL`。`RESTRICTED` 且两个列表都空时不生成 ——
 * 那会被服务端 400 拒掉，本地校验已先行拦住。
 *
 * @param {unknown} raw `{scopeMode, businessUnitApis, allowedPlatformUserIds}` 或整张卡片
 * @returns {{scopeMode: string, businessUnitApis?: string[], allowedPlatformUserIds?: string[]} | undefined}
 */
export function toRemoteScopePayload(raw) {
  const source = asObject(raw);
  const mode = text(source.scopeMode).toUpperCase();
  if (mode !== 'ALL' && mode !== 'RESTRICTED') return undefined;
  // `ALL` 相对服务端是「放宽并清空两个列表」，因此只发 mode 一个键就够了。
  if (mode === 'ALL') return { scopeMode: 'ALL' };
  const businessUnitApis = normalizeScopeValues(source.businessUnitApis, {
    max: LIMITS.businessUnits,
    pattern: BUSINESS_UNIT_API_PATTERN,
  }).values;
  const allowedPlatformUserIds = normalizeScopeValues(source.allowedPlatformUserIds, {
    max: LIMITS.allowedPlatformUserIds,
  }).values;
  if (businessUnitApis.length === 0 && allowedPlatformUserIds.length === 0) return undefined;
  return { scopeMode: 'RESTRICTED', businessUnitApis, allowedPlatformUserIds };
}

/**
 * 本地场景 → POST/PUT 请求体。
 *
 * @param {object} localScenario 本地场景
 * @param {boolean} [isPartialUpdate] true 表示 PUT（顶层不带 scenarioId）
 * @param {{scope?: object}} [options] `scope` 只在调用方明确要写可见范围时传入
 */
export function toRemoteWritePayload(localScenario, isPartialUpdate = false, options = {}) {
  const source = asObject(localScenario);
  const nested = asObject(source.scenarioPayload);

  /** 优先取来源：扁平卡片的字段优先，其次兼容已经是远端结构的输入。 */
  const pick = (key) => (source[key] !== undefined ? source[key] : nested[key]);

  // 1.8.0 起业务系统与图标随场景一起同步到 MCP。
  //
  // 它们**必须放在 scenarioPayload 里**，不能放顶层：服务端契约
  // （sfoa-control-plane 的 dshScenarioCreateSchema / dshScenarioUpdateSchema）用 zod
  // `.strict()` 校验顶层，多一个字段就 400；而 scenarioPayload 是 `.passthrough()`，
  // 明确写了「server is a store, not a schema owner for the client UI」，插件自有字段
  // 原样保存与返回。fromRemoteScenario 的 `pick` 又是先读 payload 再读顶层，
  // 所以放进去就能完整往返，且不需要服务端先改契约。
  const businessSystem = truncateText(normalizeBusinessSystem(pick('businessSystem')), LIMITS.businessSystem);
  const scenarioPayload = {
    pinnedSkills: Array.isArray(pick('pinnedSkills')) ? [...pick('pinnedSkills')] : [],
    // 1.13.0：场景介绍与开场引导语合并成一个字段，写入时只抛顶层 `description`，
    // 不再往 scenarioPayload 里放 welcomeMessage（服务端只是存储，不校验这两个键，
    // 少一份重复文本就少一处两处不一致的机会）。
    inputDraft: typeof pick('inputDraft') === 'string' ? pick('inputDraft') : '',
    prePinnedContext: normalizePrePinnedContext(pick('prePinnedContext')),
    sourceType: SCENARIO_SOURCE_TYPES.COMPANY,
    readonlyForNormalUser: true,
    // 本地必填项，且决定进入场景时落在哪个工作区：只在本地存一份，
    // 同一张标准场景换台机器拉下来就会退回 CRM。
    ...(businessSystem === '' ? {} : { businessSystem }),
    // 图标同理：fromRemoteScenario 一直在读 icon，写回时少了它，
    // 「推到服务端再拉回来」图标会被重置成默认值。
    icon: text(pick('icon')) || DEFAULT_ICON,
  };

  const payload = {};
  if (isPartialUpdate !== true) {
    payload.scenarioId = text(source.scenarioId ?? nested.scenarioId);
  }
  payload.title = typeof pick('title') === 'string' ? pick('title') : '';
  // 服务端 zod 契约要求 category 至少 1 个字符（本地是选填）：留空直接 400
  // （DSH_SCENARIO_INPUT_INVALID / "String must contain at least 1 character(s)"），
  // 所以发远端时兜一个占位分类，本地仍按用户的空值保存。
  const category = text(pick('category'));
  payload.category = category === '' ? REMOTE_DEFAULT_CATEGORY : category;
  // description 同样是服务端必填且要求至少 1 个字符，本地允许留空（介绍是选填），
  // 空字符串一律回退成标题，避免整张卡片发不上去。
  const description = typeof pick('description') === 'string' ? pick('description') : '';
  payload.description = description === '' ? payload.title || '（暂无说明）' : description;
  const status = text(pick('status')).toUpperCase();
  // 服务端只接受 PUBLISHED | ARCHIVED（没有 DRAFT）：本地草稿发布成标准场景时
  // 直接发 DRAFT 会被 400 拒掉，所以除显式 ARCHIVED 外一律按已发布处理。
  payload.status = status === 'ARCHIVED' ? 'ARCHIVED' : 'PUBLISHED';
  payload.scenarioPayload = scenarioPayload;

  // 可见范围只能放顶层（见 toRemoteScopePayload 的说明）。
  // 调用方没让我们写就整块省略 = 服务端保持原值，新建即全员可见。
  const scope = toRemoteScopePayload(asObject(options).scope);
  if (scope !== undefined) payload.scope = scope;

  // 红线兜底：不论调用方传了什么，一律剔除服务端禁止字段。
  for (const key of FORBIDDEN_WRITE_FIELDS) {
    delete payload[key];
    delete scenarioPayload[key];
  }
  delete payload.scenarioPayload.version;
  delete payload.scenarioPayload.revision;

  return payload;
}

/* ── HTTP 客户端 ───────────────────────────────────────────────── */

function failResult({ status, message, code, correlationId, body } = {}) {
  return {
    ok: false,
    status: status ?? 0,
    message: String(message ?? '请求失败'),
    code: code ?? undefined,
    correlationId: correlationId ?? undefined,
    body,
  };
}

/**
 * 服务端 zod 校验失败时只回一句「The request did not match the strict DSH scenario
 * contract.」，真正能定位问题的字段说明在 `error.issues` 里。把 issues 拼回消息，
 * 界面上的 toast 才能直接看出是哪个字段不合规，而不是一句无从下手的套话。
 */
function formatIssues(issues) {
  if (!Array.isArray(issues)) return '';
  return issues
    .map((item) => {
      const path = text(item?.path) || '（根）';
      const message = text(item?.message);
      return message === '' ? '' : `${path}：${message}`;
    })
    .filter((item) => item !== '')
    .join('；');
}

function extractFailure(payload, status, headers) {
  const body = asObject(payload);
  const error = asObject(body.error);
  const baseMessage =
    text(body.message) ||
    text(error.message) ||
    (typeof body.error === 'string' ? text(body.error) : '') ||
    `MCP 服务返回 HTTP ${status}`;
  const details = formatIssues(error.issues) || formatIssues(body.issues);
  const message = details === '' ? baseMessage : `${baseMessage}（${details}）`;
  const code = text(body.code) || text(error.code);
  const correlationId =
    text(body.correlationId) ||
    text(body.requestId) ||
    text(error.correlationId) ||
    text(headers?.get?.('x-correlation-id')) ||
    text(headers?.get?.('x-request-id'));
  return failResult({ status, message, code, correlationId, body });
}

/**
 * @param {object} [options]
 * @param {string} [options.apiBaseUrl]
 * @param {'buntu'|'internal_bearer'|'auto'} [options.authMode]
 * @param {string} [options.mcpClientToken]
 * @param {string} [options.platformUserId]
 * @param {string} [options.platformUserHeader] 平台身份头名字（默认 x-platform-user-id）
 * @param {() => {mcpClientToken?: string, platformUserId?: string} | null | Promise<object | null>} [options.getInternalCredential]
 *   `internal_bearer` / `auto` 模式下按需解析的凭据（客户端 Token + 平台用户标识）
 * @param {() => string | Promise<string>} [options.getToken] 用户 Buntu Token 解析器
 */
export function createRegistry({
  apiBaseUrl = DEFAULT_MCP_API_BASE_URL,
  fetchImpl,
  timeoutMs,
  logger,
  getToken,
  authMode = 'auto',
  mcpClientToken = '',
  platformUserId = '',
  platformUserHeader = DEFAULT_PLATFORM_USER_HEADER,
  getInternalCredential,
} = {}) {
  const doFetch = typeof fetchImpl === 'function' ? fetchImpl : globalThis.fetch;
  const baseUrl = resolveApiBaseUrl(apiBaseUrl);
  const timeout = Number.isFinite(timeoutMs) ? Math.max(1000, Number(timeoutMs)) : DEFAULT_TIMEOUT_MS;
  // HTTP 头名大小写不敏感，这里统一小写，便于断言与日志比对。
  const identityHeader = (text(platformUserHeader) || DEFAULT_PLATFORM_USER_HEADER).toLowerCase();
  const mode = authMode === 'internal_bearer' || authMode === 'auto' ? authMode : 'buntu';

  let lastAuth = normalizeAuth(undefined);
  let lastIdentitySource = '';

  const configured = () => /^https?:\/\//i.test(baseUrl);

  async function resolveUserToken() {
    try {
      const value = typeof getToken === 'function' ? await getToken() : '';
      return text(value);
    } catch (error) {
      logger?.warn?.(`[${PLUGIN_ID}] 读取 Buntu Token 失败：${error?.message ?? error}`);
      return '';
    }
  }

  /**
   * `internal_bearer` 凭据：静态配置优先，其次交给宿主注入的解析器。
   * 解析器为空表示「这台机器上没有该部署的共享客户端 Token」，直接落回 Buntu 模式。
   */
  async function resolveInternalCredential() {
    if (mode === 'buntu') return null;
    if (text(mcpClientToken) !== '' && text(platformUserId) !== '') {
      return { mcpClientToken: text(mcpClientToken), platformUserId: text(platformUserId), source: 'config' };
    }
    if (typeof getInternalCredential !== 'function') return null;
    try {
      const resolved = await getInternalCredential();
      const token = text(resolved?.mcpClientToken);
      const user = text(resolved?.platformUserId);
      if (token === '' || user === '') return null;
      return { mcpClientToken: token, platformUserId: user, source: text(resolved?.source) || 'auto' };
    } catch (error) {
      logger?.warn?.(`[${PLUGIN_ID}] 解析 internal_bearer 凭据失败：${error?.message ?? error}`);
      return null;
    }
  }

  async function buildHeaders(extra = {}) {
    const headers = { accept: 'application/json', ...extra };
    const internal = await resolveInternalCredential();
    if (internal !== null) {
      headers.authorization = `Bearer ${internal.mcpClientToken}`;
      headers[identityHeader] = internal.platformUserId;
      // 老部署只认别名；名字相同时不重复写同一条头。
      if (identityHeader !== LEGACY_PLATFORM_USER_HEADER) {
        headers[LEGACY_PLATFORM_USER_HEADER] = internal.platformUserId;
      }
      lastIdentitySource = `internal_bearer:${internal.source}`;
      return headers;
    }
    const token = await resolveUserToken();
    if (token !== '') {
      headers.authorization = `Bearer ${token}`;
      headers['x-buntu-token'] = token;
      lastIdentitySource = 'buntu_token';
    }
    return headers;
  }

  async function request(pathOrUrl, { method = 'GET', body, json = true, extraHeaders = {} } = {}) {
    if (typeof doFetch !== 'function') {
      return failResult({ message: '当前运行时没有可用的 fetch' });
    }
    const url = /^https?:\/\//i.test(pathOrUrl)
      ? pathOrUrl
      : `${baseUrl}${pathOrUrl.startsWith('/') ? '' : '/'}${pathOrUrl}`;
    const headers = await buildHeaders(
      json && body !== undefined ? { ...extraHeaders, 'content-type': 'application/json' } : extraHeaders,
    );
    const signal = typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(timeout) : undefined;

    let response;
    try {
      response = await doFetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
    } catch (error) {
      const message =
        error?.name === 'TimeoutError'
          ? `请求 MCP 服务超时（>${timeout}ms）`
          : `请求 MCP 服务失败：${error?.message ?? String(error)}`;
      logger?.warn?.(`[${PLUGIN_ID}] ${message}`);
      return failResult({ message });
    }

    let payload;
    if (json) {
      const raw = await response.text().catch(() => '');
      if (raw !== '') {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = { message: raw.slice(0, 300) };
        }
      } else {
        payload = {};
      }
    }

    if (response.ok !== true) {
      const failure = extractFailure(payload, response.status, response.headers);
      logger?.warn?.(
        `[${PLUGIN_ID}] ${method} ${url} → HTTP ${response.status}${failure.code ? ` ${failure.code}` : ''}${failure.correlationId ? `（correlationId: ${failure.correlationId}）` : ''}：${failure.message}`,
      );
      return failure;
    }

    const bodyObject = asObject(payload);
    if (bodyObject.auth !== undefined) lastAuth = normalizeAuth(bodyObject.auth);

    return {
      ok: true,
      status: response.status,
      body: json ? bodyObject : undefined,
      response: json ? undefined : response,
      headers: response.headers,
      correlationId:
        text(bodyObject.correlationId) || text(bodyObject.requestId) || text(response.headers?.get?.('x-correlation-id')),
    };
  }

  async function requestJson(path, init) {
    return request(path, { ...init, json: true });
  }

  return {
    apiBaseUrl: baseUrl,
    /** 兼容旧代码的字段名。 */
    endpoint: baseUrl,
    configured,
    getAuth: () => ({ ...lastAuth }),
    /** 最近一次请求实际使用的身份来源（`internal_bearer:*` / `buntu_token` / 空）。 */
    getIdentitySource: () => lastIdentitySource,
    resolveAttachmentUrl: (url) => resolveAttachmentUrl(url, baseUrl),

    /** GET /api/dsh/scenarios?includeDeleted=true */
    async listScenarios({ includeDeleted = true } = {}) {
      const query = includeDeleted === true ? '?includeDeleted=true' : '';
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios${query}`, { method: 'GET' });
      if (result.ok !== true) {
        return { ...result, scenarios: [], deletedScenarioIds: [], auth: { ...lastAuth } };
      }
      const body = result.body ?? {};
      lastAuth = normalizeAuth(body.auth);
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        scenarios: Array.isArray(body.scenarios) ? body.scenarios : [],
        deletedScenarioIds: Array.isArray(body.deletedScenarioIds)
          ? uniqueStrings(body.deletedScenarioIds)
          : [],
        correlationId: result.correlationId,
      };
    },

    /** GET /api/dsh/scenarios/permission */
    async getPermission() {
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios/permission`, { method: 'GET' });
      if (result.ok !== true) {
        return { ...result, auth: { ...lastAuth } };
      }
      lastAuth = normalizeAuth(result.body?.auth ?? result.body);
      return { ok: true, status: result.status, auth: { ...lastAuth }, correlationId: result.correlationId };
    },

    /**
     * GET /api/dsh/business-units（DSH-02）
     *
     * 事业体词表：任何已认证调用者都能读，未认证时服务端返回 `200` + 空数组
     * （它是个下拉选择器，为它整体报错会让本来正常的界面报错）。
     */
    async listBusinessUnits() {
      const result = await requestJson(`${MCP_API_PREFIX}/business-units`, { method: 'GET' });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth }, businessUnits: [] };
      const rows = Array.isArray(result.body?.businessUnits) ? result.body.businessUnits : [];
      const businessUnits = [];
      const seen = new Set();
      for (const row of rows) {
        const api = text(asObject(row).api);
        if (api === '' || seen.has(api)) continue;
        seen.add(api);
        businessUnits.push({ api, label: text(row.label) || api });
      }
      return { ok: true, status: result.status, auth: { ...lastAuth }, businessUnits, correlationId: result.correlationId };
    },

    /**
     * GET /api/dsh/platform-users?q=（DSH-02.1）
     *
     * **仅管理者可读**（服务端对其他人回 403 DSH_SCENARIO_PERMISSION_DENIED）。
     * 空关键词不发请求：契约里空 `q` 只返回 `[]`，这是有界检索，不是名册导出。
     */
    async listPlatformUsers({ query = '' } = {}) {
      const keyword = text(query).slice(0, LIMITS.platformUserQuery);
      if (keyword === '') {
        return { ok: true, status: 200, auth: { ...lastAuth }, platformUsers: [] };
      }
      const result = await requestJson(
        `${MCP_API_PREFIX}/platform-users?q=${encodeURIComponent(keyword)}`,
        { method: 'GET' },
      );
      if (result.ok !== true) return { ...result, auth: { ...lastAuth }, platformUsers: [] };
      const rows = Array.isArray(result.body?.platformUsers) ? result.body.platformUsers : [];
      const platformUsers = [];
      const seen = new Set();
      for (const row of rows) {
        const platformUserId = text(asObject(row).platformUserId);
        if (platformUserId === '' || seen.has(platformUserId)) continue;
        seen.add(platformUserId);
        platformUsers.push({
          platformUserId,
          userName: text(row.userName),
          businessUnitApi: text(row.businessUnitApi) || null,
          businessUnitLabel: text(row.businessUnitLabel) || null,
        });
      }
      return { ok: true, status: result.status, auth: { ...lastAuth }, platformUsers, correlationId: result.correlationId };
    },

    /**
     * POST /api/dsh/platform-users/register（DSH-02.2）
     *
     * 首次进入标准场景时由插件自动调用：服务端用本次凭据解析出的平台用户编号建档，
     * `businessUnitApi` 固定留空（RunAI 与 MCP 的事业体口径不同，无法自动匹配）。
     * 只上报展示名 —— 编号永远来自凭据，body 里带 `platformUserId` 只会被服务端剥掉。
     *
     * 201 新建、200 已存在（此时 `platformUser` 可能是 `null`：调用者由启用的身份路由
     * 认证，但名册里仍然没有档案，这不影响他看标准场景）。
     */
    async registerCurrentUser({ userName = '' } = {}) {
      const name = text(userName).slice(0, 128);
      const result = await requestJson(`${MCP_API_PREFIX}/platform-users/register`, {
        method: 'POST',
        body: name === '' ? {} : { userName: name },
      });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth } };
      const row = asObject(result.body?.platformUser);
      const platformUserId = text(row.platformUserId);
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        created: result.body?.created === true,
        authenticated: result.body?.authenticated === true,
        platformUser:
          platformUserId === ''
            ? null
            : {
                platformUserId,
                userName: text(row.userName),
                businessUnitApi: text(row.businessUnitApi) || null,
                enabled: row.enabled !== false,
                source: text(row.source),
              },
        correlationId: result.correlationId,
      };
    },

    /** POST /api/dsh/scenarios */
    async createScenario(payload) {
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios`, { method: 'POST', body: payload });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth } };
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        scenario: result.body?.scenario,
        correlationId: result.correlationId,
      };
    },

    /** PUT /api/dsh/scenarios/{scenarioId} */
    async updateScenario(scenarioId, payload) {
      const id = encodeURIComponent(text(scenarioId));
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios/${id}`, { method: 'PUT', body: payload });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth } };
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        scenario: result.body?.scenario,
        revision: result.body?.revision,
        correlationId: result.correlationId,
      };
    },

    /** DELETE /api/dsh/scenarios/{scenarioId}（服务端软删除） */
    async deleteScenario(scenarioId) {
      const id = encodeURIComponent(text(scenarioId));
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios/${id}`, { method: 'DELETE' });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth } };
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        deleted: result.body?.deleted === true,
        scenarioId: text(result.body?.scenarioId) || text(scenarioId),
        revision: result.body?.revision,
        deletedScenarioIds: Array.isArray(result.body?.deletedScenarioIds)
          ? result.body.deletedScenarioIds
          : [],
        correlationId: result.correlationId,
      };
    },

    /** POST /api/dsh/scenarios/{scenarioId}/attachments（JSON Base64） */
    async uploadAttachment(scenarioId, { fileName, mimeType, contentBase64, sha256 } = {}) {
      const id = encodeURIComponent(text(scenarioId));
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios/${id}/attachments`, {
        method: 'POST',
        body: { fileName, mimeType, contentBase64, sha256 },
      });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth } };
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        scenario: result.body?.scenario,
        attachment: result.body?.attachment,
        correlationId: result.correlationId,
      };
    },

    /** DELETE /api/dsh/scenarios/{scenarioId}/attachments/{attachmentId} */
    async deleteAttachment(scenarioId, attachmentId) {
      const id = encodeURIComponent(text(scenarioId));
      const attId = encodeURIComponent(text(attachmentId));
      const result = await requestJson(`${MCP_API_PREFIX}/scenarios/${id}/attachments/${attId}`, {
        method: 'DELETE',
      });
      if (result.ok !== true) return { ...result, auth: { ...lastAuth } };
      return {
        ok: true,
        status: result.status,
        auth: { ...lastAuth },
        scenario: result.body?.scenario,
        correlationId: result.correlationId,
      };
    },

    /** GET /api/dsh/scenarios/{scenarioId}/attachments/{attachmentId}（二进制流） */
    async downloadAttachment(downloadUrl) {
      const url = resolveAttachmentUrl(downloadUrl, baseUrl);
      if (url === '') return { ok: false, error: '附件地址不合法' };

      const result = await request(url, { method: 'GET', json: false, extraHeaders: { accept: '*/*' } });
      if (result.ok !== true) {
        return { ok: false, error: result.message, status: result.status, correlationId: result.correlationId };
      }

      const response = result.response;
      const declared = Number(response.headers?.get?.('content-length') ?? 0);
      if (Number.isFinite(declared) && declared > MAX_DOWNLOAD_BYTES) {
        return { ok: false, error: '附件超过单附件上限（10 MiB）' };
      }
      let buffer;
      try {
        buffer = Buffer.from(await response.arrayBuffer());
      } catch (error) {
        return { ok: false, error: `读取附件内容失败：${error?.message ?? error}` };
      }
      if (buffer.byteLength > MAX_DOWNLOAD_BYTES) {
        return { ok: false, error: '附件超过单附件上限（10 MiB）' };
      }

      const headerSha = normalizeSha256(response.headers?.get?.('x-sfoa-content-sha256'));
      const computedSha = sha256Hex(buffer);
      if (headerSha !== '' && headerSha !== computedSha) {
        logger?.warn?.(
          `[${PLUGIN_ID}] 附件下载 sha256 与响应头不一致：header=${headerSha.slice(0, 12)}… actual=${computedSha.slice(0, 12)}…`,
        );
        return { ok: false, error: '附件 sha256 校验失败：响应头与下载内容不一致' };
      }
      let fileName = '';
      try {
        fileName = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
      } catch {
        fileName = '';
      }
      return {
        ok: true,
        buffer,
        mimeType: text(response.headers?.get?.('content-type')) || mimeForFileName(fileName),
        fileName,
        sha256: computedSha,
        headerSha256: headerSha,
      };
    },
  };
}

/** 场景包文件名：`<scenarioId>.crm-scenario.json`。 */
export function packageFileName(scenarioId) {
  return `${scenarioId}.crm-scenario.json`;
}

export function isPresetAttachmentName(fileName) {
  return isAllowedPresetFile(String(fileName ?? ''));
}

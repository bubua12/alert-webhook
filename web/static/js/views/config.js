import {
  api,
  escapeHtml,
  clientMeta,
  copyToClipboard,
  formatBytes,
  formatTimestamp,
  statusMeta,
  severityMeta,
} from '../api.js';

const BYTE_UNITS = [
  { label: 'B', mult: 1 },
  { label: 'KB', mult: 1024 },
  { label: 'MB', mult: 1024 * 1024 },
  { label: 'GB', mult: 1024 * 1024 * 1024 },
];

const SEVERITY_PRESETS = [
  { value: 'emergency', label: 'emergency (P0)' },
  { value: 'critical', label: 'critical (P1)' },
  { value: 'warning', label: 'warning (P2)' },
  { value: 'info', label: 'info (P3)' },
  { value: 'none', label: 'none' },
];

const FILTER_FIELDS = [
  { value: 'any', label: '任意文本 (推荐)' },
  { value: 'alert_name', label: '告警名称 (alertname)' },
  { value: 'severity', label: '告警级别 (severity)' },
  { value: 'instance', label: '监控实例 (instance)' },
  { value: 'summary', label: '告警摘要 (summary)' },
  { value: 'description', label: '详细描述 (description)' },
  { value: 'source', label: '告警来源 (source)' },
  { value: 'label', label: '指定标签 (label)' },
  { value: 'annotation', label: '指定注解 (annotation)' },
];

const FILTER_OPERATORS = [
  { value: 'contains', label: '包含' },
  { value: 'not_contains', label: '不包含' },
  { value: 'equals', label: '等于' },
  { value: 'not_equals', label: '不等于' },
  { value: 'wildcard', label: '通配符 (*)' },
  { value: 'regex', label: '正则表达式' },
];

const FILTER_STRATEGIES = [
  { value: 'drop:all', label: '全部屏蔽（告警和恢复都不发）', action: 'drop', status: 'all' },
  { value: 'drop:firing', label: '仅屏蔽告警中（恢复照常发）', action: 'drop', status: 'firing' },
  { value: 'drop:resolved', label: '仅屏蔽已恢复（只发告警）', action: 'drop', status: 'resolved' },
  { value: 'allow:all', label: '全部放行（白名单，均发送）', action: 'allow', status: 'all' },
  { value: 'allow:firing', label: '仅放行告警中（白名单）', action: 'allow', status: 'firing' },
  { value: 'allow:resolved', label: '仅放行已恢复（恢复必发）', action: 'allow', status: 'resolved' },
];

const AUTO_STRATEGY_NAMES = new Set([
  ...FILTER_STRATEGIES.map((s) => s.label),
  '屏蔽指定 Pod/关键字（全部状态）',
  '屏蔽指定关键字（告警和恢复都不发）',
  '放行所有恢复通知',
  '全局放行恢复通知',
  '屏蔽所有恢复通知',
  '全局不发恢复通知',
]);

const CLIENT_ENV_MAP = {
  wechat: ['ALERT_WEBHOOK_WECHAT_URL', 'ALERT_WEBHOOK_WECHAT_URLS'],
  dingtalk: ['ALERT_WEBHOOK_DINGTALK_URL', 'ALERT_WEBHOOK_DINGTALK_URLS'],
  feishu: ['ALERT_WEBHOOK_FEISHU_URL', 'ALERT_WEBHOOK_FEISHU_URLS'],
};

function detectBestUnit(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return 1024 * 1024;
  if (n % (1024 * 1024 * 1024) === 0) return 1024 * 1024 * 1024;
  if (n % (1024 * 1024) === 0) return 1024 * 1024;
  if (n % 1024 === 0) return 1024;
  return 1;
}

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function parseRowKey(raw) {
  const str = String(raw || '');
  const sep = str.lastIndexOf(':');
  if (sep <= 0) return null;
  const key = str.slice(0, sep);
  const idx = Number(str.slice(sep + 1));
  if (!Number.isInteger(idx) || idx < 0) return null;
  return { key, idx };
}

function shiftIndexedState(stateMap, key, removeIdx) {
  const prefix = `${key}:`;
  const entries = [];
  Object.keys(stateMap).forEach((k) => {
    if (!k.startsWith(prefix)) return;
    const idx = Number(k.slice(prefix.length));
    const val = stateMap[k];
    delete stateMap[k];
    if (Number.isInteger(idx) && idx >= 0 && idx !== removeIdx) {
      entries.push([idx > removeIdx ? idx - 1 : idx, val]);
    }
  });
  entries.forEach(([newIdx, val]) => {
    stateMap[`${prefix}${newIdx}`] = val;
  });
}

function normalizeWebhookEntry(w) {
  if (typeof w === 'string') {
    return {
      name: '',
      url: w,
      enabled: true,
    };
  }
  return {
    name: String(w?.name || ''),
    url: String(w?.url || ''),
    enabled: w?.enabled !== false,
  };
}

function normalizeNotifier(rawNotifier) {
  if (Array.isArray(rawNotifier?.webhooks) && rawNotifier.webhooks.length > 0) {
    return {
      webhooks: rawNotifier.webhooks.map(normalizeWebhookEntry),
    };
  }
  const legacyUrl = String(rawNotifier?.webhook_url || '').trim();
  if (legacyUrl) {
    return {
      webhooks: [{ name: '', url: legacyUrl, enabled: true }],
    };
  }
  return { webhooks: [] };
}

function normalizeFilterCondition(c = {}) {
  return {
    field: String(c?.field || 'any').trim().toLowerCase() || 'any',
    key: String(c?.key || '').trim(),
    operator: String(c?.operator || 'contains').trim().toLowerCase() || 'contains',
    value: String(c?.value || '').trim(),
    case_sensitive: Boolean(c?.case_sensitive),
  };
}

function normalizeFilterRule(r = {}) {
  return {
    id: String(r?.id || '').trim(),
    name: String(r?.name || '').trim(),
    enabled: r?.enabled !== false,
    action: String(r?.action || 'drop').trim().toLowerCase() || 'drop',
    status: String(r?.status || 'all').trim().toLowerCase() || 'all',
    match_mode: String(r?.match_mode || 'all').trim().toLowerCase() || 'all',
    conditions: Array.isArray(r?.conditions) ? r.conditions.map(normalizeFilterCondition) : [],
  };
}

function normalizeConfig(raw = {}) {
  const c = raw || {};
  const notifiers = c.notifiers && typeof c.notifiers === 'object' ? c.notifiers : {};
  const normNotifiers = {};
  ['wechat', 'dingtalk', 'feishu'].forEach((k) => {
    normNotifiers[k] = normalizeNotifier(notifiers[k]);
  });
  Object.keys(notifiers).forEach((k) => {
    if (!normNotifiers[k]) {
      normNotifiers[k] = normalizeNotifier(notifiers[k]);
    }
  });

  const server = c.server || {};
  const filter = c.filter || {};
  const ch = c.clickhouse || {};
  const ta = c.traffic_alert || {};
  const km = c.kafka_monitor || {};

  return {
    client: Array.isArray(c.client) ? c.client.slice() : [],
    notifiers: normNotifiers,
    server: {
      port: String(server.port || '0.0.0.0:18082'),
      ui_enabled: server.ui_enabled !== false,
      auth_token: String(server.auth_token || ''),
      data_dir: String(server.data_dir || './data'),
      log_dir: String(server.log_dir || './logs'),
    },
    filter: {
      rules: Array.isArray(filter.rules) ? filter.rules.map(normalizeFilterRule) : [],
      alert_name: {
        include: Array.isArray(filter.alert_name?.include) ? filter.alert_name.include.slice() : [],
        exclude: Array.isArray(filter.alert_name?.exclude) ? filter.alert_name.exclude.slice() : [],
      },
      severity: {
        include: Array.isArray(filter.severity?.include) ? filter.severity.include.slice() : [],
        exclude: Array.isArray(filter.severity?.exclude) ? filter.severity.exclude.slice() : [],
      },
    },
    clickhouse: {
      host: String(ch.host || 'localhost'),
      port: Number.isFinite(Number(ch.port)) && Number(ch.port) > 0 ? Number(ch.port) : 9000,
      database: String(ch.database || 'nginxlogs'),
      username: String(ch.username || 'default'),
      password: String(ch.password || ''),
    },
    traffic_alert: {
      enabled: Boolean(ta.enabled),
      check_interval: Number.isFinite(Number(ta.check_interval)) ? Number(ta.check_interval) : 300,
      request_size_threshold: Number.isFinite(Number(ta.request_size_threshold)) ? Number(ta.request_size_threshold) : 1048576,
      response_size_threshold: Number.isFinite(Number(ta.response_size_threshold)) ? Number(ta.response_size_threshold) : 5242880,
      time_window: Number.isFinite(Number(ta.time_window)) ? Number(ta.time_window) : 10,
      count_threshold: Number.isFinite(Number(ta.count_threshold)) ? Number(ta.count_threshold) : 5,
    },
    kafka_monitor: {
      enabled: Boolean(km.enabled),
      kafka_ui_url: String(km.kafka_ui_url || 'http://localhost:8090'),
      cluster_name: String(km.cluster_name || 'local-kafka'),
      check_interval: Number.isFinite(Number(km.check_interval)) ? Number(km.check_interval) : 60,
      consumer_lag_threshold: Number.isFinite(Number(km.consumer_lag_threshold)) ? Number(km.consumer_lag_threshold) : 100000,
      monitored_groups: Array.isArray(km.monitored_groups) ? km.monitored_groups.slice() : [],
      ignored_groups: Array.isArray(km.ignored_groups) ? km.ignored_groups.slice() : [],
    },
  };
}

function stripK8sPodSuffix(raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  const rsMatch = val.match(/^(.+-)([a-z0-9]{7,10})-([a-z0-9]{5})$/);
  if (rsMatch && /\d/.test(rsMatch[2]) && /\d/.test(rsMatch[3])) {
    return rsMatch[1];
  }
  const singleMatch = val.match(/^(.+-)([a-z0-9]{5})$/);
  if (singleMatch && /\d/.test(singleMatch[2])) {
    return singleMatch[1];
  }
  return val;
}

function extractNsPodFromText(text) {
  const str = String(text || '');
  const re = /(^|[\s(（\[【=])([a-z0-9](?:[a-z0-9-]*[a-z0-9])?\/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)(?=$|[\s,.;:)\]）】])/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    const startIdx = m.index + m[1].length;
    const before = str.slice(Math.max(0, startIdx - 12), startIdx);
    if (before.endsWith('//') || /https?:\/\/$/i.test(before)) {
      continue;
    }
    return m[2];
  }
  return '';
}

function buildRuleFromAlert(record) {
  const labels = record?.labels && typeof record.labels === 'object' ? record.labels : {};
  const annotations = record?.annotations && typeof record.annotations === 'object' ? record.annotations : {};
  const alertName = String(record?.alert_name || labels.alertname || '').trim();
  const desc = String(record?.description || annotations.description || '').trim();
  const summary = String(record?.summary || annotations.summary || '').trim();
  const instance = String(record?.instance || labels.instance || '').trim();

  const conditions = [];
  let targetDisplay = '';

  if (alertName) {
    conditions.push({
      field: 'alert_name',
      key: '',
      operator: 'equals',
      value: alertName,
      case_sensitive: false,
    });
  }

  const nsPodInText = extractNsPodFromText(desc) || extractNsPodFromText(summary);
  if (nsPodInText) {
    const prefix = stripK8sPodSuffix(nsPodInText);
    targetDisplay = prefix;
    conditions.push({
      field: 'any',
      key: '',
      operator: 'contains',
      value: prefix,
      case_sensitive: false,
    });
  } else if (labels.namespace && labels.pod) {
    const prefix = stripK8sPodSuffix(`${String(labels.namespace).trim()}/${String(labels.pod).trim()}`);
    targetDisplay = prefix;
    conditions.push({
      field: 'any',
      key: '',
      operator: 'contains',
      value: prefix,
      case_sensitive: false,
    });
  } else if (labels.pod) {
    const prefix = stripK8sPodSuffix(String(labels.pod).trim());
    targetDisplay = prefix;
    conditions.push({
      field: 'any',
      key: '',
      operator: 'contains',
      value: prefix,
      case_sensitive: false,
    });
  } else if (instance) {
    const prefix = stripK8sPodSuffix(instance);
    targetDisplay = prefix;
    conditions.push({
      field: 'instance',
      key: '',
      operator: 'contains',
      value: prefix,
      case_sensitive: false,
    });
  } else if (summary) {
    targetDisplay = summary.length > 48 ? `${summary.slice(0, 48)}...` : summary;
    conditions.push({
      field: 'summary',
      key: '',
      operator: 'contains',
      value: summary,
      case_sensitive: false,
    });
  }

  if (conditions.length === 0) {
    conditions.push({
      field: 'any',
      key: '',
      operator: 'contains',
      value: '',
      case_sensitive: false,
    });
  }

  const nameParts = ['屏蔽'];
  if (alertName) nameParts.push(alertName);
  if (targetDisplay) nameParts.push(targetDisplay);
  const ruleStatus = String(record?.status || '').toLowerCase() === 'resolved' ? 'all' : 'firing';

  return {
    id: '',
    name: nameParts.join(' '),
    enabled: true,
    action: 'drop',
    status: ruleStatus,
    match_mode: 'all',
    conditions,
  };
}

function parseLabelsText(raw) {
  const out = {};
  String(raw || '')
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .forEach((pair) => {
      const eq = pair.indexOf('=');
      if (eq > 0) {
        const k = pair.slice(0, eq).trim();
        const v = pair.slice(eq + 1).trim();
        if (k) out[k] = v;
      }
    });
  return out;
}

function formatLabelsMapToText(labels) {
  if (!labels || typeof labels !== 'object') return '';
  return Object.entries(labels)
    .filter(([k]) => k !== 'alertname' && k !== 'severity' && k !== 'instance')
    .map(([k, v]) => `${k}=${v}`)
    .join(', ');
}

function fieldDisplayLabel(field, key) {
  switch (field) {
    case 'any':
      return '任意文本';
    case 'alert_name':
      return '告警名称';
    case 'severity':
      return '告警级别';
    case 'instance':
      return '监控实例';
    case 'summary':
      return '告警摘要';
    case 'description':
      return '详细描述';
    case 'source':
      return '告警来源';
    case 'label':
      return `label[${key || '?'}]`;
    case 'annotation':
      return `annotation[${key || '?'}]`;
    default:
      return field || '任意文本';
  }
}

function operatorDisplayLabel(op) {
  const found = FILTER_OPERATORS.find((item) => item.value === op);
  return found ? found.label : op || '包含';
}

function conditionValuePlaceholder(field, op) {
  if (op === 'regex') return '正则表达式，如 syncplant-business-sis-[a-z0-9]+';
  if (op === 'wildcard') return '通配符，如 *syncplant-business-sis-*';
  switch (field) {
    case 'alert_name':
      return '如 KubePodNotReady';
    case 'severity':
      return '如 warning 或 P2';
    case 'instance':
      return '如 10.0.0.1:9100';
    case 'summary':
      return '如 Pod has been in a non-ready state';
    case 'description':
      return '如 syncplant-backend/syncplant-business-sis-';
    case 'source':
      return 'alertmanager / traffic / kafka';
    case 'label':
      return '标签值，如 syncplant-backend';
    case 'annotation':
      return '注解文本片段';
    default:
      return '如 syncplant-backend/syncplant-business-sis-';
  }
}

function renderRuleSummaryHtml(rule) {
  const status = rule?.status || 'all';
  const action = rule?.action || 'drop';
  const matchMode = rule?.match_mode || 'all';
  const conditions = Array.isArray(rule?.conditions) ? rule.conditions : [];

  let statusHtml = '<strong>任意状态</strong>的告警';
  if (status === 'firing') {
    statusHtml = '<strong>告警中 (firing)</strong>的告警';
  } else if (status === 'resolved') {
    statusHtml = '<strong>已恢复 (resolved)</strong>的告警';
  }

  const actionHtml =
    action === 'allow'
      ? '<span class="text-success" style="font-weight:600;">直接放行</span>'
      : '<span class="text-danger" style="font-weight:600;">拦截不发送</span>';

  let condsHtml = '';
  if (conditions.length === 0) {
    condsHtml =
      status === 'all'
        ? '<span class="text-danger">尚未添加条件（全部状态规则至少需要 1 个条件）</span>'
        : '<span class="text-muted">该状态的全部告警</span>';
  } else {
    const joiner = matchMode === 'any' ? ' <strong>或</strong> ' : ' <strong>且</strong> ';
    condsHtml = conditions
      .map((c) => {
        const fLabel = fieldDisplayLabel(c.field, c.key);
        const oLabel = operatorDisplayLabel(c.operator);
        const valText = c.value ? escapeHtml(c.value) : '<span class="text-danger">(空值)</span>';
        const caseTag = c.case_sensitive ? ' <span class="text-xs text-muted">[区分大小写]</span>' : '';
        return `<span>${escapeHtml(fLabel)} ${escapeHtml(oLabel)} <code>${valText}</code>${caseTag}</span>`;
      })
      .join(joiner);
  }

  const strategyKey = `${action}:${status}`;
  let statusNote = '';
  switch (strategyKey) {
    case 'drop:all':
      statusNote = ' <span class="text-muted">（告警中与已恢复通知均不发送）</span>';
      break;
    case 'drop:firing':
      statusNote = ' <span class="text-muted">（仅拦截告警中，恢复通知照常发送）</span>';
      break;
    case 'drop:resolved':
      statusNote = ' <span class="text-muted">（仅拦截恢复通知，告警中照常发送）</span>';
      break;
    case 'allow:all':
      statusNote = ' <span class="text-muted">（优先放行，跳过后续拦截规则与基础过滤）</span>';
      break;
    case 'allow:firing':
      statusNote = ' <span class="text-muted">（优先放行告警中，跳过后续拦截规则）</span>';
      break;
    case 'allow:resolved':
      statusNote = ' <span class="text-muted">（优先放行恢复通知，跳过后续拦截规则）</span>';
      break;
    default:
      break;
  }

  return `当${statusHtml}满足 ${condsHtml} 时 → ${actionHtml}${statusNote}`;
}

export function mountConfig(root, ctx) {
  let destroyed = false;
  let activeTab = 'channels';
  const routeParams = ctx.consumeRouteParams?.();
  if (routeParams?.tab) {
    activeTab = routeParams.tab;
  }
  let pendingSeedAlert = routeParams?.seedAlert || null;
  let highlightedRuleIdx = -1;

  let savedConfig = null;
  let draftConfig = null;
  let configPath = '';
  let rawYaml = '';
  let draftYaml = '';
  let warnings = [];
  let envOverrides = [];
  let lastSaveConflicts = [];
  let saveError = '';
  let saveIssues = [];
  let restartRequired = false;
  let saving = false;

  const revealSecrets = {
    clickhouse_password: false,
    auth_token: false,
  };

  const notifierTestState = {};
  let chTestState = null;
  let kafkaTestState = null;
  let filterTesterMode = 'single'; // 'single' | 'batch'
  let filterTestState = null;
  let filterCompareState = null;
  let filterTestInput = {
    status: 'firing',
    alert_name: 'KubePodNotReady',
    severity: 'warning',
    instance: '',
    summary: 'Pod has been in a non-ready state for more than 15 minutes.',
    description: 'Pod syncplant-backend/syncplant-business-sis-cb84bc8d4-44qct has been in a non-ready state for longer than 15 minutes.',
    labelsText: 'namespace=syncplant-backend, pod=syncplant-business-sis-cb84bc8d4-44qct',
  };
  let filterPreviewLimit = 50;
  let filterPreviewFilter = 'all';
  let filterPreviewState = null;

  const byteUnits = {
    request_size_threshold: 1024 * 1024,
    response_size_threshold: 1024 * 1024,
  };

  function hasPendingChipInput() {
    const inputs = root.querySelectorAll('[data-chip-input]');
    for (const inp of inputs) {
      if (inp.value.trim().replace(/[,，]+$/, '')) {
        return true;
      }
    }
    return false;
  }

  function isDirty() {
    if (!savedConfig || !draftConfig) return false;
    return hasPendingChipInput() || JSON.stringify(savedConfig) !== JSON.stringify(draftConfig);
  }

  function updateDirtyBar() {
    const bar = root.querySelector('#cfg-save-bar');
    if (bar) {
      bar.classList.toggle('hidden', !isDirty());
    }
  }

  function syncDirtyControls() {
    updateDirtyBar();
    const topSave = root.querySelector('#cfg-save-top');
    if (topSave) topSave.disabled = !isDirty();
  }

  function getChipTargetArray(id) {
    switch (id) {
      case 'filter.alert_name.include':
        return draftConfig.filter.alert_name.include;
      case 'filter.alert_name.exclude':
        return draftConfig.filter.alert_name.exclude;
      case 'filter.severity.include':
        return draftConfig.filter.severity.include;
      case 'filter.severity.exclude':
        return draftConfig.filter.severity.exclude;
      case 'kafka_monitor.monitored_groups':
        return draftConfig.kafka_monitor.monitored_groups;
      case 'kafka_monitor.ignored_groups':
        return draftConfig.kafka_monitor.ignored_groups;
      default:
        return null;
    }
  }

  function flushPendingInputs() {
    if (!draftConfig) return;

    root.querySelectorAll('[data-chip-input]').forEach((inp) => {
      const id = inp.dataset.chipInput;
      const raw = inp.value.trim().replace(/[,，]+$/, '');
      if (!raw) return;
      const arr = getChipTargetArray(id);
      if (!arr) return;
      const isExclude = id.endsWith('.exclude') || id.endsWith('ignored_groups');
      const box = inp.closest('[data-chip-box]');
      raw
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((part) => {
          if (!arr.includes(part)) {
            arr.push(part);
            if (box) {
              const idx = arr.length - 1;
              const chip = document.createElement('span');
              chip.className = `tag-chip ${isExclude ? 'is-exclude' : ''}`;
              chip.innerHTML = `<span>${escapeHtml(part)}</span><button type="button" class="tag-chip-remove" data-chip-remove="${escapeHtml(id)}" data-idx="${idx}" aria-label="移除 ${escapeHtml(part)}">×</button>`;
              box.insertBefore(chip, inp);
            }
          }
        });
      inp.value = '';
    });

    root.querySelectorAll('[data-webhook-name]').forEach((inp) => {
      const parsed = parseRowKey(inp.dataset.webhookName);
      const item = parsed && draftConfig.notifiers[parsed.key]?.webhooks?.[parsed.idx];
      if (item) item.name = inp.value;
    });
    root.querySelectorAll('[data-webhook-url]').forEach((inp) => {
      const parsed = parseRowKey(inp.dataset.webhookUrl);
      const item = parsed && draftConfig.notifiers[parsed.key]?.webhooks?.[parsed.idx];
      if (item) item.url = inp.value.trim();
    });
    root.querySelectorAll('[data-rule-name]').forEach((inp) => {
      const idx = Number(inp.dataset.ruleName);
      const rule = draftConfig.filter.rules[idx];
      if (rule) rule.name = inp.value;
    });
    root.querySelectorAll('[data-cond-key]').forEach((inp) => {
      const parsed = parseRowKey(inp.dataset.condKey);
      const cond = parsed && draftConfig.filter.rules[Number(parsed.key)]?.conditions?.[parsed.idx];
      if (cond) cond.key = inp.value;
    });
    root.querySelectorAll('[data-cond-value]').forEach((inp) => {
      const parsed = parseRowKey(inp.dataset.condValue);
      const cond = parsed && draftConfig.filter.rules[Number(parsed.key)]?.conditions?.[parsed.idx];
      if (cond) cond.value = inp.value;
    });

    const yamlEditor = root.querySelector('#yaml-editor');
    if (yamlEditor) {
      draftYaml = yamlEditor.value;
    }
  }

  function applySeedAlert(record) {
    if (!draftConfig || !record) return;
    activeTab = 'filter';
    const newRule = buildRuleFromAlert(record);
    draftConfig.filter.rules.unshift(newRule);
    highlightedRuleIdx = 0;

    const labels = record.labels && typeof record.labels === 'object' ? record.labels : {};
    const annotations = record.annotations && typeof record.annotations === 'object' ? record.annotations : {};
    filterTesterMode = 'single';
    filterTestInput = {
      status: String(record.status || 'firing').toLowerCase() === 'resolved' ? 'resolved' : 'firing',
      alert_name: String(record.alert_name || labels.alertname || ''),
      severity: String(record.severity || labels.severity || 'warning'),
      instance: String(record.instance || labels.instance || ''),
      summary: String(record.summary || annotations.summary || ''),
      description: String(record.description || annotations.description || ''),
      labelsText: formatLabelsMapToText(labels),
    };
    filterTestState = null;
    filterCompareState = null;
    render();
    setTimeout(() => {
      root.querySelector('[data-rule-card="0"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 30);
    ctx.toast('已基于选中告警生成过滤规则草稿，请确认条件后点击「保存并热生效」', 'info', 4500);
  }

  function renderChipEditor({ id, items, placeholder, isExclude = false, presets = [] }) {
    const chipsHtml = items
      .map(
        (val, idx) => `
        <span class="tag-chip ${isExclude ? 'is-exclude' : ''}">
          <span>${escapeHtml(val)}</span>
          <button type="button" class="tag-chip-remove" data-chip-remove="${escapeHtml(id)}" data-idx="${idx}" aria-label="移除 ${escapeHtml(val)}">×</button>
        </span>
      `
      )
      .join('');

    const presetsHtml = presets.length
      ? `
        <div class="preset-chips">
          <span class="text-xs text-muted">快捷选择:</span>
          ${presets
            .map((p) => {
              const val = typeof p === 'string' ? p : p.value;
              const label = typeof p === 'string' ? p : p.label;
              const selected = items.includes(val);
              return `<button type="button" class="preset-chip-btn ${selected ? 'is-selected' : ''}" data-chip-preset="${escapeHtml(id)}" data-val="${escapeHtml(val)}">${selected ? '✓ ' : '+ '}${escapeHtml(label)}</button>`;
            })
            .join('')}
        </div>
      `
      : '';

    return `
      <div>
        <div class="chip-editor" data-chip-box="${escapeHtml(id)}">
          ${chipsHtml}
          <input class="chip-input" data-chip-input="${escapeHtml(id)}" type="text" placeholder="${escapeHtml(placeholder)}">
          <button type="button" class="btn btn-ghost btn-xs chip-add-btn" data-chip-add="${escapeHtml(id)}">+ 添加</button>
        </div>
        <div class="form-hint mt-2">输入内容后按 Enter、逗号或点击「+ 添加」，保存时也会自动提交输入框内容</div>
        ${presetsHtml}
      </div>
    `;
  }

  function renderBanners() {
    const blocks = [];

    if (restartRequired) {
      blocks.push(`
        <div class="banner banner-warning">
          <div class="banner-content">
            <div>
              <div class="banner-title">服务端口或目录配置已修改，需重启进程后生效</div>
              <div class="banner-desc">其余通知渠道、过滤规则及后台监控参数已通过热加载即时生效；监听端口 (${escapeHtml(draftConfig?.server?.port || '')}) 与目录变更将在下次重启服务时应用。</div>
            </div>
          </div>
          <button id="cfg-dismiss-restart" class="btn btn-ghost btn-xs" type="button">知道了</button>
        </div>
      `);
    }

    if (lastSaveConflicts.length > 0) {
      blocks.push(`
        <div class="banner banner-warning">
          <div class="banner-content">
            <div>
              <div class="banner-title">已写入 config.yaml，但部分字段仍被环境变量覆盖 (${lastSaveConflicts.length})</div>
              <div class="banner-desc">
                配置已保存到磁盘，但以下环境变量在当前进程中处于生效状态，导致对应字段被回写覆盖：<span class="mono">${lastSaveConflicts.map((e) => escapeHtml(e)).join(', ')}</span>。
                通知渠道的<strong>备注名与启停开关</strong>不受影响；如需在控制台直接修改 URL 或其他受管字段，请清空 <code class="mono">.env</code> 中对应项并重启服务。
              </div>
            </div>
          </div>
          <button id="cfg-dismiss-conflicts" class="btn btn-ghost btn-xs" type="button">知道了</button>
        </div>
      `);
    }

    if (envOverrides.length > 0) {
      blocks.push(`
        <div class="banner banner-info">
          <div class="banner-content">
            <div>
              <div class="banner-title">检测到环境变量托管 (${envOverrides.length})</div>
              <div class="banner-desc">
                生效中的环境变量：<span class="mono">${envOverrides.map((e) => escapeHtml(e)).join(', ')}</span>。
                对于 <code class="mono">ALERT_WEBHOOK_*_URL(S)</code> 渠道，您可以直接在控制台修改并热保存<strong>备注名</strong>与<strong>单目标/渠道启停开关</strong>；仅 Webhook URL 列表及上述其他对应字段仍以环境变量为准，如需改由控制台管理请清空 <code class="mono">.env</code> 对应项并重启。
              </div>
            </div>
          </div>
        </div>
      `);
    }

    if (saveError || saveIssues.length > 0) {
      const issuesHtml = saveIssues.length
        ? `<ul style="margin:6px 0 0 18px;padding:0;">${saveIssues.map((it) => `<li><code class="mono">${escapeHtml(it.field)}</code>: ${escapeHtml(it.message)}</li>`).join('')}</ul>`
        : '';
      const errPrefix = saveIssues.length > 0 ? '配置校验未通过' : '保存配置失败';
      blocks.push(`
        <div class="banner banner-danger">
          <div class="banner-content">
            <div>
              <div class="banner-title">${errPrefix}：${escapeHtml(saveError || '请检查输入字段')}</div>
              <div class="banner-desc">${issuesHtml}</div>
            </div>
          </div>
        </div>
      `);
    }

    if (warnings.length > 0) {
      const warnList = warnings
        .map((w) => {
          const badge = w.level === 'error' ? '<span class="pill pill-emergency">ERROR</span>' : '<span class="pill pill-warning">WARN</span>';
          return `<div style="display:flex;align-items:center;gap:6px;margin-top:4px;">${badge} <code class="mono">${escapeHtml(w.field)}</code> <span>${escapeHtml(w.message)}</span></div>`;
        })
        .join('');
      blocks.push(`
        <div class="banner banner-warning">
          <div class="banner-content">
            <div>
              <div class="banner-title">配置校验提示 (${warnings.length})</div>
              <div class="banner-desc">${warnList}</div>
            </div>
          </div>
        </div>
      `);
    }

    return blocks.join('');
  }

  function renderWebhookTestBox(testRes) {
    if (!testRes) return '';
    if (testRes.loading) {
      return '<div class="webhook-test-result text-muted text-xs mt-2"><span class="spinner"></span> 正在发送连通性测试...</div>';
    }
    if (testRes.result) {
      const r = testRes.result;
      const target = String(r.target || '').trim();
      return `
        <div class="delivery-card webhook-test-result mt-2">
          <div class="delivery-card-top">
            <span class="${r.success ? 'text-success' : 'text-danger'}" style="font-weight:600;font-size:12px;">
              ${r.success ? '连通性测试成功' : '连通性测试失败'}
            </span>
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              ${target ? `<span class="pill pill-info">${escapeHtml(target)}</span>` : ''}
              <span class="pill pill-neutral mono">${escapeHtml(r.duration_ms ?? 0)} ms${r.status_code ? ` · HTTP ${escapeHtml(r.status_code)}` : ''}</span>
            </div>
          </div>
          ${r.error ? `<div class="text-danger text-xs mt-2 mono" style="word-break:break-word;">${escapeHtml(r.error)}</div>` : ''}
          ${r.response ? `<pre class="code-block mt-2" style="max-height:84px;">${escapeHtml(r.response)}</pre>` : ''}
        </div>
      `;
    }
    if (testRes.error) {
      return `<div class="webhook-test-result text-danger text-xs mt-2">${escapeHtml(testRes.error)}</div>`;
    }
    return '';
  }

  function renderChannelsTab() {
    const channels = ['wechat', 'dingtalk', 'feishu'];
    const cardsHtml = channels
      .map((key) => {
        const meta = clientMeta(key);
        const enabled = draftConfig.client.includes(key);
        const webhooks = Array.isArray(draftConfig.notifiers[key]?.webhooks)
          ? draftConfig.notifiers[key].webhooks
          : [];
        const totalCount = webhooks.length;
        const enabledCount = webhooks.filter((w) => w.enabled !== false).length;
        const channelTest = notifierTestState[key];
        const isBatchTesting = Boolean(channelTest?.loading);
        const activeChannelEnvs = (CLIENT_ENV_MAP[key] || []).filter((e) => envOverrides.includes(e));

        let countPill = '<span class="pill pill-neutral">0 个目标</span>';
        if (totalCount > 0) {
          if (enabledCount === 0) {
            countPill = `<span class="pill pill-warning">已启用 0/${totalCount}</span>`;
          } else if (enabledCount < totalCount) {
            countPill = `<span class="pill pill-info">已启用 ${enabledCount}/${totalCount}</span>`;
          } else {
            countPill = `<span class="pill pill-info">${totalCount} 个目标</span>`;
          }
        }

        const listBodyHtml =
          totalCount === 0
            ? `
              <div class="webhook-empty">
                <div class="text-sm text-muted">尚未配置 ${escapeHtml(meta.name)} Webhook 地址，点击右侧按钮添加目标群机器人。</div>
                <button type="button" class="btn btn-secondary btn-sm" data-add-webhook="${escapeHtml(key)}">+ 添加第一个 Webhook</button>
              </div>
            `
            : `
              <div class="webhook-list">
                ${webhooks
                  .map((item, idx) => {
                    const rowKey = `${key}:${idx}`;
                    const itemEnabled = item.enabled !== false;
                    const revealed = Boolean(revealSecrets[rowKey]);
                    const rowTest = notifierTestState[rowKey];
                    const rowBusy = Boolean(rowTest?.loading) || isBatchTesting;
                    return `
                      <div class="webhook-item${itemEnabled ? '' : ' is-disabled'}">
                        <div class="webhook-item-row">
                          <span class="webhook-idx mono">#${idx + 1}</span>
                          <input
                            class="form-control webhook-name-input"
                            type="text"
                            value="${escapeHtml(item.name || '')}"
                            data-webhook-name="${escapeHtml(rowKey)}"
                            placeholder="备注名（可选，如运维主群）"
                            autocomplete="off"
                            aria-label="${escapeHtml(meta.name)} 备注名 #${idx + 1}"
                          >
                          <div class="input-with-action webhook-url-wrap">
                            <input
                              id="notifier-url-${escapeHtml(key)}-${idx}"
                              class="form-control mono"
                              type="${revealed ? 'text' : 'password'}"
                              value="${escapeHtml(item.url || '')}"
                              data-webhook-url="${escapeHtml(rowKey)}"
                              placeholder="${escapeHtml(meta.placeholder)}"
                              autocomplete="off"
                              aria-label="${escapeHtml(meta.name)} Webhook URL #${idx + 1}"
                            >
                            <button
                              type="button"
                              class="input-action-btn"
                              data-toggle-reveal="${escapeHtml(rowKey)}"
                              title="${revealed ? '隐藏地址' : '显示地址'}"
                              aria-label="显示或隐藏 Webhook URL"
                            >
                              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                            </button>
                          </div>
                          <div class="webhook-item-actions">
                            <label class="toggle-switch" title="${itemEnabled ? '停用此目标' : '启用此目标'}">
                              <input type="checkbox" data-webhook-toggle="${escapeHtml(rowKey)}" ${itemEnabled ? 'checked' : ''} ${rowBusy ? 'disabled' : ''} aria-label="启用或停用目标 #${idx + 1}">
                              <span class="toggle-track"></span>
                            </label>
                            <button type="button" class="btn btn-secondary btn-xs" data-test-webhook="${escapeHtml(rowKey)}" ${rowBusy ? 'disabled' : ''}>
                              ${rowTest?.loading ? '测试中...' : '测试'}
                            </button>
                            <button type="button" class="btn btn-ghost btn-xs text-danger" data-remove-webhook="${escapeHtml(rowKey)}" ${rowBusy ? 'disabled' : ''} title="移除此 Webhook">
                              删除
                            </button>
                          </div>
                        </div>
                        ${renderWebhookTestBox(rowTest)}
                      </div>
                    `;
                  })
                  .join('')}
              </div>
            `;

        const channelEnvHintHtml =
          activeChannelEnvs.length > 0
            ? `<div class="channel-env-hint">URL 列表当前由环境变量 <code class="mono">${activeChannelEnvs.map(escapeHtml).join(', ')}</code> 托管；下方<strong>备注名</strong>与<strong>启停开关</strong>可直接修改并点击「保存并热生效」。</div>`
            : '';

        const channelErrorHtml = channelTest?.error
          ? `<div class="banner banner-danger mt-3"><div class="banner-desc">${escapeHtml(channelTest.error)}</div></div>`
          : '';

        return `
          <div class="card channel-card">
            <div class="card-header">
              <div class="card-title">
                <span>${escapeHtml(meta.name)}</span>
                <span class="pill pill-neutral mono">${escapeHtml(key)}</span>
                ${countPill}
                ${activeChannelEnvs.length > 0 ? '<span class="pill pill-info" title="Webhook URL 由环境变量托管">环境变量托管 URL</span>' : ''}
              </div>
              <div class="channel-header-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-add-webhook="${escapeHtml(key)}">+ 添加 Webhook</button>
                <button type="button" class="btn btn-secondary btn-sm" data-test-notifier="${escapeHtml(key)}" ${enabledCount === 0 || isBatchTesting ? 'disabled' : ''}>
                  ${isBatchTesting ? '<span class="spinner"></span> 测试中...' : '测试全部'}
                </button>
                <label class="toggle-switch" title="启用或停用该通知渠道">
                  <input type="checkbox" data-client-toggle="${escapeHtml(key)}" ${enabled ? 'checked' : ''}>
                  <span class="toggle-track"></span>
                  <span class="text-xs text-muted">${enabled ? '已启用' : '未启用'}</span>
                </label>
              </div>
            </div>
            <div class="card-body channel-card-body">
              ${channelEnvHintHtml}
              ${listBodyHtml}
              ${channelErrorHtml}
              <div class="text-xs text-muted mt-3" style="line-height:1.55;">
                <strong>接入指引：</strong>${escapeHtml(meta.guide)}
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    return `
      <div class="channel-stack">${cardsHtml}</div>
    `;
  }

  function renderFilterRuleCard(rule, idx, total) {
    const enabled = rule.enabled !== false;
    const action = rule.action || 'drop';
    const status = rule.status || 'all';
    const matchMode = rule.match_mode || 'all';
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];
    const clsList = [
      'filter-rule-card',
      action === 'allow' ? 'is-allow' : 'is-drop',
      enabled ? '' : 'is-disabled',
      idx === highlightedRuleIdx ? 'is-highlight' : '',
    ]
      .filter(Boolean)
      .join(' ');

    const condsBodyHtml =
      conditions.length === 0
        ? `<div class="filter-rule-empty-hint ${status === 'all' ? 'text-danger' : 'text-muted'}">${
            status === 'all'
              ? '全部状态规则必须至少添加 1 个匹配条件，否则保存校验将阻止提交（避免误拦或误放所有告警）。'
              : `当前规则未附加字段条件，将匹配所有「${status === 'firing' ? '告警中 (firing)' : '已恢复 (resolved)'}」告警。`
          }</div>`
        : `
          <div class="filter-cond-list">
            ${conditions
              .map((cond, cIdx) => {
                const cKey = `${idx}:${cIdx}`;
                const field = cond.field || 'any';
                const op = cond.operator || 'contains';
                const needsKey = field === 'label' || field === 'annotation';
                const fieldOpts = FILTER_FIELDS.map(
                  (f) => `<option value="${escapeHtml(f.value)}" ${field === f.value ? 'selected' : ''}>${escapeHtml(f.label)}</option>`
                ).join('');
                const opOpts = FILTER_OPERATORS.map(
                  (o) => `<option value="${escapeHtml(o.value)}" ${op === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`
                ).join('');
                let listAttr = '';
                if (field === 'severity') listAttr = 'list="filter-sev-datalist"';
                else if (field === 'source') listAttr = 'list="filter-source-datalist"';

                return `
                  <div class="filter-cond-row">
                    <select class="form-control filter-cond-field" data-cond-field="${escapeHtml(cKey)}" aria-label="匹配字段">${fieldOpts}</select>
                    ${
                      needsKey
                        ? `<input class="form-control mono filter-cond-key" type="text" value="${escapeHtml(cond.key || '')}" data-cond-key="${escapeHtml(cKey)}" placeholder="${field === 'label' ? 'label 名，如 namespace' : 'annotation 名'}" autocomplete="off">`
                        : ''
                    }
                    <select class="form-control filter-cond-op" data-cond-op="${escapeHtml(cKey)}" aria-label="匹配方式">${opOpts}</select>
                    <input class="form-control mono filter-cond-val" type="text" value="${escapeHtml(cond.value || '')}" data-cond-value="${escapeHtml(cKey)}" placeholder="${escapeHtml(conditionValuePlaceholder(field, op))}" ${listAttr} autocomplete="off">
                    <button type="button" class="filter-case-btn ${cond.case_sensitive ? 'is-active' : ''}" data-cond-case="${escapeHtml(cKey)}" title="${cond.case_sensitive ? '当前区分大小写，点击改为忽略大小写' : '当前忽略大小写，点击改为区分大小写'}">Aa</button>
                    <button type="button" class="btn btn-ghost btn-xs text-danger" data-cond-del="${escapeHtml(cKey)}" title="删除此条件">×</button>
                  </div>
                `;
              })
              .join('')}
          </div>
        `;

    const strategyVal = `${action}:${status}`;
    const hasKnownStrategy = FILTER_STRATEGIES.some((s) => s.value === strategyVal);
    const strategyOpts = [
      ...FILTER_STRATEGIES,
      ...(hasKnownStrategy
        ? []
        : [{ value: strategyVal, label: `${action === 'allow' ? '放行' : '屏蔽'} (${status})` }]),
    ]
      .map(
        (s) =>
          `<option value="${escapeHtml(s.value)}" ${strategyVal === s.value ? 'selected' : ''}>${escapeHtml(s.label)}</option>`
      )
      .join('');

    return `
      <div class="${clsList}" data-rule-card="${idx}">
        <div class="filter-rule-head">
          <div class="filter-rule-order">
            <span class="webhook-idx mono">#${idx + 1}</span>
            <button type="button" class="btn btn-ghost btn-xs" data-rule-move="${idx}:-1" ${idx === 0 ? 'disabled' : ''} title="上移优先级">↑</button>
            <button type="button" class="btn btn-ghost btn-xs" data-rule-move="${idx}:1" ${idx === total - 1 ? 'disabled' : ''} title="下移优先级">↓</button>
          </div>
          <label class="filter-rule-field">
            <span class="filter-inline-label">策略</span>
            <select class="form-control filter-rule-strategy ${action === 'allow' ? 'is-allow' : 'is-drop'}" data-rule-strategy="${idx}" aria-label="执行策略">
              ${strategyOpts}
            </select>
          </label>
          <label class="filter-rule-field">
            <span class="filter-inline-label">关系</span>
            <select class="form-control filter-rule-select" data-rule-match="${idx}" aria-label="条件组合关系">
              <option value="all" ${matchMode === 'all' ? 'selected' : ''}>满足全部 (AND)</option>
              <option value="any" ${matchMode === 'any' ? 'selected' : ''}>满足任一 (OR)</option>
            </select>
          </label>
          <label class="filter-rule-field filter-rule-name-wrap">
            <span class="filter-inline-label">备注</span>
            <input class="form-control filter-rule-name" type="text" value="${escapeHtml(rule.name || '')}" data-rule-name="${idx}" placeholder="可选备注（如：屏蔽 sis 业务 Pod）" autocomplete="off">
          </label>
          <div class="filter-rule-actions">
            <label class="toggle-switch" title="${enabled ? '停用此规则' : '启用此规则'}">
              <input type="checkbox" data-rule-toggle="${idx}" ${enabled ? 'checked' : ''} aria-label="启用或停用规则 #${idx + 1}">
              <span class="toggle-track"></span>
              <span class="text-xs text-muted">${enabled ? '启用' : '停用'}</span>
            </label>
            <button type="button" class="btn btn-ghost btn-xs" data-rule-dup="${idx}" title="复制规则">复制</button>
            <button type="button" class="btn btn-ghost btn-xs text-danger" data-rule-del="${idx}" title="删除规则">删除</button>
          </div>
        </div>

        <div class="filter-rule-summary" data-rule-summary="${idx}">${renderRuleSummaryHtml(rule)}</div>

        ${condsBodyHtml}

        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
          <button type="button" class="btn btn-secondary btn-xs" data-cond-add="${idx}">+ 添加条件</button>
          <span class="text-xs text-muted">提示：K8s Pod 名称前缀如 <code class="mono">syncplant-backend/syncplant-business-sis-</code> 建议选「任意文本 + 包含」</span>
        </div>
      </div>
    `;
  }

  function renderFilterTesterCard() {
    let singleResultHtml = '';
    if (filterTesterMode === 'single') {
      if (filterTestState?.loading) {
        singleResultHtml = '<div class="text-muted text-sm mt-3"><span class="spinner"></span> 检测中...</div>';
      } else if (filterCompareState?.loading) {
        singleResultHtml = '<div class="text-muted text-sm mt-3"><span class="spinner"></span> 正在对比告警中与已恢复状态...</div>';
      } else if (filterCompareState?.firing && filterCompareState?.resolved) {
        const renderHalf = (title, d) => `
          <div class="banner ${d.allowed ? 'banner-success' : 'banner-warning'}">
            <div class="banner-content">
              <div>
                <div class="banner-title">${escapeHtml(title)}：${d.allowed ? '允许转发 (Allowed)' : '被拦截 (Blocked)'}</div>
                <div class="banner-desc">
                  原因：${escapeHtml(d.reason || '--')}
                  ${d.rule ? ` · 命中规则：<code class="mono">${escapeHtml(d.rule)}</code>` : ''}
                </div>
              </div>
            </div>
          </div>
        `;
        singleResultHtml = `
          <div class="grid-2 mt-3">
            ${renderHalf('告警中 (firing)', filterCompareState.firing)}
            ${renderHalf('已恢复 (resolved)', filterCompareState.resolved)}
          </div>
        `;
      } else if (filterTestState?.decision) {
        const d = filterTestState.decision;
        singleResultHtml = `
          <div class="banner ${d.allowed ? 'banner-success' : 'banner-warning'} mt-3">
            <div class="banner-content">
              <div>
                <div class="banner-title">${d.allowed ? '允许转发 (Allowed)' : '被过滤规则拦截 (Blocked)'}</div>
                <div class="banner-desc">
                  原因：${escapeHtml(d.reason || '--')}
                  ${d.rule ? ` · 命中规则：<code class="mono">${escapeHtml(d.rule)}</code>` : ''}
                </div>
              </div>
            </div>
          </div>
        `;
      } else if (filterTestState?.error || filterCompareState?.error) {
        const errObj = filterTestState?.error ? filterTestState : filterCompareState;
        const issuesHtml = Array.isArray(errObj.issues) && errObj.issues.length
          ? `<ul style="margin:6px 0 0 18px;padding:0;">${errObj.issues.map((it) => `<li><code class="mono">${escapeHtml(it.field)}</code>: ${escapeHtml(it.message)}</li>`).join('')}</ul>`
          : '';
        singleResultHtml = `
          <div class="banner banner-danger mt-3">
            <div class="banner-content">
              <div>
                <div class="banner-title">过滤规则校验未通过：${escapeHtml(errObj.error)}</div>
                <div class="banner-desc">${issuesHtml}</div>
              </div>
            </div>
          </div>
        `;
      }
    }

    let batchBodyHtml = '';
    if (filterTesterMode === 'batch') {
      let previewContent = '<div class="empty-state">点击「运行历史回放验证」即可用当前草稿规则对最近历史告警进行无副作用试算，直观确认是否精准拦截目标告警且不误伤其它告警。</div>';
      if (filterPreviewState?.loading) {
        previewContent = '<div class="empty-state"><span class="spinner"></span> 正在基于草稿规则回放最近历史告警...</div>';
      } else if (filterPreviewState?.error) {
        const issuesHtml = Array.isArray(filterPreviewState.issues) && filterPreviewState.issues.length
          ? `<ul style="margin:6px 0 0 18px;padding:0;">${filterPreviewState.issues.map((it) => `<li><code class="mono">${escapeHtml(it.field)}</code>: ${escapeHtml(it.message)}</li>`).join('')}</ul>`
          : '';
        previewContent = `
          <div class="banner banner-danger mt-3">
            <div class="banner-content">
              <div>
                <div class="banner-title">回放验证失败：${escapeHtml(filterPreviewState.error)}</div>
                <div class="banner-desc">${issuesHtml}</div>
              </div>
            </div>
          </div>
        `;
      } else if (filterPreviewState?.result) {
        const r = filterPreviewState.result;
        const allItems = Array.isArray(r.items) ? r.items : [];
        const filteredItems = allItems.filter((it) => {
          if (filterPreviewFilter === 'blocked') return !it.decision?.allowed;
          if (filterPreviewFilter === 'allowed') return Boolean(it.decision?.allowed);
          if (filterPreviewFilter === 'changed') return Boolean(it.changed);
          return true;
        });

        const rowsHtml = filteredItems.length
          ? filteredItems
              .map((it) => {
                const origIdx = allItems.indexOf(it);
                const st = statusMeta(it.status);
                const sev = severityMeta(it.severity, it.severity_code);
                const allowed = Boolean(it.decision?.allowed);
                const detailText = it.instance ? `${it.instance} · ${it.description || it.summary || '--'}` : it.description || it.summary || '--';
                return `
                  <tr>
                    <td class="mono text-xs" style="white-space:nowrap;">${escapeHtml(formatTimestamp(it.timestamp))}</td>
                    <td>
                      <div class="cell-title">${escapeHtml(it.alert_name || '--')}</div>
                      <div class="cell-sub" title="${escapeHtml(detailText)}">${escapeHtml(detailText)}</div>
                    </td>
                    <td>
                      <div style="display:flex;align-items:center;gap:4px;flex-wrap:wrap;">
                        <span class="pill ${st.pillClass}">${escapeHtml(st.label)}</span>
                        <span class="pill ${sev.pillClass}">${escapeHtml(sev.short)}</span>
                      </div>
                    </td>
                    <td>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span class="pill ${allowed ? 'pill-success' : 'pill-warning'}">${allowed ? '将放行' : '将拦截'}</span>
                        ${it.changed ? `<span class="pill pill-info">${allowed ? '原拦截→现放行' : '原放行→现拦截'}</span>` : ''}
                      </div>
                    </td>
                    <td class="text-xs text-secondary" style="max-width:280px;word-break:break-word;">${escapeHtml(it.decision?.reason || '--')}</td>
                    <td style="text-align:right;white-space:nowrap;">
                      <button type="button" class="btn btn-ghost btn-xs" data-preview-seed="${origIdx}">从这条创建规则</button>
                    </td>
                  </tr>
                `;
              })
              .join('')
          : '<tr><td colspan="6"><div class="empty-state">当前筛选条件下无匹配的历史告警记录</div></td></tr>';

        previewContent = `
          <div class="filter-preview-summary mt-3">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <span class="pill pill-neutral">共评估 ${escapeHtml(r.total ?? 0)} 条</span>
              <span class="pill pill-success">将放行 ${escapeHtml(r.allowed_count ?? 0)} 条</span>
              <span class="pill pill-warning">将拦截 ${escapeHtml(r.blocked_count ?? 0)} 条</span>
              ${(r.newly_blocked_count || 0) > 0 ? `<span class="pill pill-emergency">新增拦截 +${escapeHtml(r.newly_blocked_count)}</span>` : ''}
              ${(r.newly_allowed_count || 0) > 0 ? `<span class="pill pill-info">新增放行 +${escapeHtml(r.newly_allowed_count)}</span>` : ''}
            </div>
            <div class="segmented-control" role="group" aria-label="筛选回放结果">
              <button type="button" class="seg-btn ${filterPreviewFilter === 'all' ? 'active' : ''}" data-preview-filter="all">全部 (${allItems.length})</button>
              <button type="button" class="seg-btn ${filterPreviewFilter === 'blocked' ? 'active' : ''}" data-preview-filter="blocked">将拦截 (${escapeHtml(r.blocked_count ?? 0)})</button>
              <button type="button" class="seg-btn ${filterPreviewFilter === 'allowed' ? 'active' : ''}" data-preview-filter="allowed">将放行 (${escapeHtml(r.allowed_count ?? 0)})</button>
              <button type="button" class="seg-btn ${filterPreviewFilter === 'changed' ? 'active' : ''}" data-preview-filter="changed">有变化 (${allItems.filter((x) => x.changed).length})</button>
            </div>
          </div>
          <div class="card mt-3">
            <div class="card-body no-pad">
              <div class="table-wrap" style="max-height:360px;">
                <table class="data-table">
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>告警名称 / 描述</th>
                      <th>状态与级别</th>
                      <th>草稿判定</th>
                      <th>命中原因</th>
                      <th style="text-align:right;">操作</th>
                    </tr>
                  </thead>
                  <tbody>${rowsHtml}</tbody>
                </table>
              </div>
            </div>
          </div>
        `;
      }

      batchBodyHtml = `
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <label class="text-sm text-secondary" for="filter-preview-limit">回放最近记录数</label>
          <select id="filter-preview-limit" class="form-control" style="width:auto;">
            ${[20, 50, 100, 200]
              .map((n) => `<option value="${n}" ${filterPreviewLimit === n ? 'selected' : ''}>最近 ${n} 条</option>`)
              .join('')}
          </select>
          <button id="btn-preview-filter" class="btn btn-primary btn-sm" type="button" ${filterPreviewState?.loading ? 'disabled' : ''}>运行历史回放验证</button>
        </div>
        ${previewContent}
      `;
    }

    return `
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">实时规则验证器 (Live Filter Tester)</h3>
            <span class="text-xs text-muted">直接基于当前未保存的编辑草稿进行实时判定，不会外发任何真实通知</span>
          </div>
          <div class="segmented-control" role="group" aria-label="验证模式">
            <button type="button" class="seg-btn ${filterTesterMode === 'single' ? 'active' : ''}" data-tester-mode="single">单条模拟测试</button>
            <button type="button" class="seg-btn ${filterTesterMode === 'batch' ? 'active' : ''}" data-tester-mode="batch">历史告警批量验证</button>
          </div>
        </div>
        <div class="card-body">
          ${
            filterTesterMode === 'single'
              ? `
            <div style="display:flex;flex-direction:column;gap:12px;">
              <div class="grid-4">
                <div class="form-group">
                  <label class="form-label" for="filter-test-status">告警状态 (status)</label>
                  <select id="filter-test-status" class="form-control">
                    <option value="firing" ${filterTestInput.status === 'firing' ? 'selected' : ''}>告警中 (firing)</option>
                    <option value="resolved" ${filterTestInput.status === 'resolved' ? 'selected' : ''}>已恢复 (resolved)</option>
                  </select>
                </div>
                <div class="form-group">
                  <label class="form-label" for="filter-test-name">告警名称 (alertname)</label>
                  <input id="filter-test-name" class="form-control mono" type="text" value="${escapeHtml(filterTestInput.alert_name)}" placeholder="KubePodNotReady">
                </div>
                <div class="form-group">
                  <label class="form-label" for="filter-test-sev">告警级别 (severity)</label>
                  <input id="filter-test-sev" class="form-control mono" list="filter-sev-datalist" type="text" value="${escapeHtml(filterTestInput.severity)}" placeholder="warning">
                </div>
                <div class="form-group">
                  <label class="form-label" for="filter-test-instance">监控实例 (instance)</label>
                  <input id="filter-test-instance" class="form-control mono" type="text" value="${escapeHtml(filterTestInput.instance)}" placeholder="可选，如 node-1:9100">
                </div>
              </div>
              <div class="grid-2">
                <div class="form-group">
                  <label class="form-label" for="filter-test-summary">告警摘要 (summary)</label>
                  <input id="filter-test-summary" class="form-control" type="text" value="${escapeHtml(filterTestInput.summary)}" placeholder="可选">
                </div>
                <div class="form-group">
                  <label class="form-label" for="filter-test-labels">附加标签 (labels: key=value，逗号或换行分隔)</label>
                  <input id="filter-test-labels" class="form-control mono" type="text" value="${escapeHtml(filterTestInput.labelsText)}" placeholder="namespace=syncplant-backend, pod=syncplant-business-sis-xxx">
                </div>
              </div>
              <div class="form-group">
                <label class="form-label" for="filter-test-desc">详细描述 (description)</label>
                <textarea id="filter-test-desc" class="form-control" rows="2" placeholder="可选，如 Pod syncplant-backend/syncplant-business-sis-cb84bc8d4-44qct has been in a non-ready state...">${escapeHtml(filterTestInput.description)}</textarea>
              </div>
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                <button id="btn-test-filter" class="btn btn-primary btn-sm" type="button">测试匹配结果</button>
                <button id="btn-compare-filter" class="btn btn-secondary btn-sm" type="button">对比告警中 / 已恢复</button>
                <button id="btn-fill-k8s-sample" class="btn btn-ghost btn-sm" type="button">填入 K8s Pod 示例</button>
              </div>
            </div>
            ${singleResultHtml}
          `
              : batchBodyHtml
          }
        </div>
      </div>
    `;
  }

  function renderFilterTab() {
    const f = draftConfig.filter;
    const rules = Array.isArray(f.rules) ? f.rules : [];
    const enabledCount = rules.filter((r) => r.enabled !== false).length;

    const rulesHtml =
      rules.length === 0
        ? `
          <div class="webhook-empty">
            <div>
              <div class="text-sm" style="font-weight:600;color:var(--text-primary);">尚未配置高级条件过滤规则</div>
              <div class="text-xs text-muted mt-2">可点击下方快捷模板或右上角「+ 添加规则」，灵活选择「全部屏蔽（告警和恢复都不发）」「仅屏蔽告警中」「仅屏蔽已恢复」或白名单放行策略。</div>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm" data-rule-tpl="drop-pod-all">+ 全部屏蔽（告警和恢复都不发）</button>
              <button type="button" class="btn btn-secondary btn-sm" data-rule-tpl="drop-firing-keep-resolved">+ 仅屏蔽告警中（恢复照常发）</button>
            </div>
          </div>
        `
        : `<div class="filter-rules-list">${rules.map((r, idx) => renderFilterRuleCard(r, idx, rules.length)).join('')}</div>`;

    return `
      <div style="display:flex;flex-direction:column;gap:16px;">
        <datalist id="filter-sev-datalist">
          <option value="emergency"></option>
          <option value="critical"></option>
          <option value="warning"></option>
          <option value="info"></option>
          <option value="none"></option>
          <option value="P0"></option>
          <option value="P1"></option>
          <option value="P2"></option>
          <option value="P3"></option>
        </datalist>
        <datalist id="filter-source-datalist">
          <option value="alertmanager"></option>
          <option value="traffic"></option>
          <option value="kafka"></option>
          <option value="test"></option>
        </datalist>

        <div class="filter-pipeline">
          <span class="filter-pipeline-step"><strong>① 高级规则</strong>（按顺序命中即停）</span>
          <span class="filter-pipeline-arrow">→</span>
          <span class="filter-pipeline-step"><strong>② 基础快捷过滤</strong>（告警名称 / 级别）</span>
          <span class="filter-pipeline-arrow">→</span>
          <span class="filter-pipeline-step"><strong>③ 默认放行</strong></span>
          <span class="text-xs text-muted" style="margin-left:auto;">注：severity = none 始终作为无效告警拦截</span>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="card-title">
              <span>高级多维过滤规则</span>
              <span class="pill pill-info">已启用 ${enabledCount} / ${rules.length} 条</span>
            </div>
            <button id="btn-add-filter-rule" class="btn btn-primary btn-sm" type="button">+ 添加规则</button>
          </div>
          <div class="card-body" style="display:flex;flex-direction:column;gap:12px;">
            <div class="preset-chips" style="margin-top:0;">
              <span class="text-xs text-muted">快捷模板:</span>
              <button type="button" class="preset-chip-btn" data-rule-tpl="drop-pod-all">+ 全部屏蔽（告警和恢复都不发）</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="drop-firing-keep-resolved">+ 仅屏蔽告警中（恢复照常发）</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="drop-resolved-keep-firing">+ 仅屏蔽已恢复（只发告警）</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="drop-all-resolved">+ 全局不发恢复通知</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="allow-resolved">+ 全局放行恢复通知</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="allow-p0-p1">+ P0/P1 关键告警白名单</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="drop-by-label">+ 按 Label 屏蔽</button>
              <button type="button" class="preset-chip-btn" data-rule-tpl="drop-name-desc">+ 告警名 + 描述组合屏蔽</button>
            </div>
            ${rulesHtml}
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h3 class="card-title">基础快捷过滤：告警名称 (alert_name)</h3>
            </div>
            <div class="card-body" style="display:flex;flex-direction:column;gap:16px;">
              <div class="form-group">
                <label class="form-label">包含规则 (include) — 留空表示允许全部（支持 * 通配符）</label>
                ${renderChipEditor({
                  id: 'filter.alert_name.include',
                  items: f.alert_name.include,
                  placeholder: '例如 HighCPU*, *Memory*',
                })}
              </div>
              <div class="form-group">
                <label class="form-label">排除规则 (exclude) — 优先拦截（支持 * 通配符）</label>
                ${renderChipEditor({
                  id: 'filter.alert_name.exclude',
                  items: f.alert_name.exclude,
                  placeholder: '例如 *Test*, DebugAlert',
                  isExclude: true,
                })}
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-header">
              <h3 class="card-title">基础快捷过滤：告警级别 (severity)</h3>
            </div>
            <div class="card-body" style="display:flex;flex-direction:column;gap:16px;">
              <div class="form-group">
                <label class="form-label">包含级别 (include) — 留空表示不限制</label>
                ${renderChipEditor({
                  id: 'filter.severity.include',
                  items: f.severity.include,
                  placeholder: '输入级别如 critical',
                  presets: SEVERITY_PRESETS,
                })}
              </div>
              <div class="form-group">
                <label class="form-label">排除级别 (exclude) — 优先拦截</label>
                ${renderChipEditor({
                  id: 'filter.severity.exclude',
                  items: f.severity.exclude,
                  placeholder: '输入级别如 info, none',
                  isExclude: true,
                  presets: SEVERITY_PRESETS,
                })}
              </div>
            </div>
          </div>
        </div>

        ${renderFilterTesterCard()}
      </div>
    `;
  }

  function renderByteThresholdField(field, label) {
    const bytes = Number(draftConfig.traffic_alert[field]) || 0;
    const mult = byteUnits[field] || 1048576;
    const displayVal = Number((bytes / mult).toFixed(4));
    const unitOptions = BYTE_UNITS.map(
      (u) => `<option value="${u.mult}" ${mult === u.mult ? 'selected' : ''}>${u.label}</option>`
    ).join('');

    return `
      <div class="form-group">
        <label class="form-label" for="ta-${escapeHtml(field)}">${escapeHtml(label)}</label>
        <div class="input-group">
          <input id="ta-${escapeHtml(field)}" class="form-control mono" type="number" min="0" step="any" value="${displayVal}" data-byte-val="${escapeHtml(field)}">
          <select class="form-control unit-select mono" data-byte-unit="${escapeHtml(field)}">${unitOptions}</select>
        </div>
        <div class="form-hint mono">精确值: ${bytes.toLocaleString()} B (${escapeHtml(formatBytes(bytes))})</div>
      </div>
    `;
  }

  function renderTrafficTab() {
    const ch = draftConfig.clickhouse;
    const ta = draftConfig.traffic_alert;
    const revealed = Boolean(revealSecrets.clickhouse_password);

    let chTestHtml = '';
    if (chTestState?.loading) {
      chTestHtml = '<div class="text-muted text-sm mt-3"><span class="spinner"></span> 正在连接 ClickHouse 执行检测...</div>';
    } else if (chTestState?.result) {
      const r = chTestState.result;
      chTestHtml = `
        <div class="banner ${r.ok ? 'banner-success' : 'banner-danger'} mt-3">
          <div class="banner-content">
            <div>
              <div class="banner-title">${r.ok ? 'ClickHouse 连接与查询正常' : 'ClickHouse 连接失败'}</div>
              <div class="banner-desc">
                延迟: <code class="mono">${escapeHtml(r.latency_ms ?? 0)} ms</code>
                ${r.ok ? ` · 近 1 分钟访问日志行数: <code class="mono">${escapeHtml(r.recent_rows ?? 0)}</code>` : ''}
                ${r.message ? ` · ${escapeHtml(r.message)}` : ''}
                ${r.error ? `<div class="text-danger mono mt-2">${escapeHtml(r.error)}</div>` : ''}
              </div>
            </div>
          </div>
        </div>
      `;
    } else if (chTestState?.error) {
      chTestHtml = `<div class="banner banner-danger mt-3"><div class="banner-desc">${escapeHtml(chTestState.error)}</div></div>`;
    }

    return `
      <div class="grid-2">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">ClickHouse 数据源连接</h3>
            <button id="btn-test-clickhouse" class="btn btn-secondary btn-sm" type="button" ${chTestState?.loading ? 'disabled' : ''}>测试 ClickHouse 连接</button>
          </div>
          <div class="card-body" style="display:flex;flex-direction:column;gap:14px;">
            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="ch-host">Host</label>
                <input id="ch-host" class="form-control mono" type="text" value="${escapeHtml(ch.host)}" data-path="clickhouse.host">
              </div>
              <div class="form-group">
                <label class="form-label" for="ch-port">Port (Native TCP)</label>
                <input id="ch-port" class="form-control mono" type="number" min="1" max="65535" value="${escapeHtml(ch.port)}" data-path="clickhouse.port" data-type="int">
              </div>
            </div>
            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="ch-db">Database</label>
                <input id="ch-db" class="form-control mono" type="text" value="${escapeHtml(ch.database)}" data-path="clickhouse.database">
              </div>
              <div class="form-group">
                <label class="form-label" for="ch-user">Username</label>
                <input id="ch-user" class="form-control mono" type="text" value="${escapeHtml(ch.username)}" data-path="clickhouse.username">
              </div>
            </div>
            <div class="form-group">
              <label class="form-label" for="ch-pass">Password</label>
              <div class="input-with-action">
                <input id="ch-pass" class="form-control mono" type="${revealed ? 'text' : 'password'}" value="${escapeHtml(ch.password)}" data-path="clickhouse.password" autocomplete="off">
                <button type="button" class="input-action-btn" data-toggle-reveal="clickhouse_password" aria-label="显示或隐藏密码">
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                </button>
              </div>
            </div>
            ${chTestHtml}
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Nginx 大流量告警策略</h3>
            <label class="toggle-switch">
              <input type="checkbox" data-path="traffic_alert.enabled" data-type="bool" ${ta.enabled ? 'checked' : ''}>
              <span class="toggle-track"></span>
              <span class="text-xs text-muted">${ta.enabled ? '已启用' : '未启用'}</span>
            </label>
          </div>
          <div class="card-body" style="display:flex;flex-direction:column;gap:14px;">
            ${renderByteThresholdField('request_size_threshold', '单次请求大小阈值 (request_size_threshold)')}
            ${renderByteThresholdField('response_size_threshold', '单次响应大小阈值 (response_size_threshold)')}
            <div class="grid-3">
              <div class="form-group">
                <label class="form-label" for="ta-interval">检查间隔 (秒)</label>
                <input id="ta-interval" class="form-control mono" type="number" min="5" value="${escapeHtml(ta.check_interval)}" data-path="traffic_alert.check_interval" data-type="int">
              </div>
              <div class="form-group">
                <label class="form-label" for="ta-window">时间窗口 (分钟)</label>
                <input id="ta-window" class="form-control mono" type="number" min="1" value="${escapeHtml(ta.time_window)}" data-path="traffic_alert.time_window" data-type="int">
              </div>
              <div class="form-group">
                <label class="form-label" for="ta-count">触发次数阈值</label>
                <input id="ta-count" class="form-control mono" type="number" min="1" value="${escapeHtml(ta.count_threshold)}" data-path="traffic_alert.count_threshold" data-type="int">
              </div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderKafkaTab() {
    const km = draftConfig.kafka_monitor;
    let kafkaTestHtml = '';
    if (kafkaTestState?.loading) {
      kafkaTestHtml = '<div class="text-muted text-sm mt-3"><span class="spinner"></span> 正在查询 Kafka UI 消费组状态...</div>';
    } else if (kafkaTestState?.result) {
      const r = kafkaTestState.result;
      const groups = Array.isArray(r.groups) ? r.groups : [];
      const rowsHtml = groups.length
        ? groups
            .map((g) => {
              const isMonitored = km.monitored_groups.includes(g.groupId);
              const isIgnored = km.ignored_groups.includes(g.groupId);
              const lagNum = Number(g.consumerLag) || 0;
              const overThreshold = lagNum >= (Number(km.consumer_lag_threshold) || 0);
              return `
                <tr>
                  <td class="mono">${escapeHtml(g.groupId)}</td>
                  <td class="mono">${escapeHtml(g.members ?? 0)}</td>
                  <td class="mono">${escapeHtml(g.topics ?? 0)}</td>
                  <td><span class="pill pill-neutral mono">${escapeHtml(g.state || '--')}</span></td>
                  <td class="mono ${overThreshold ? 'text-danger' : ''}" style="font-weight:600;">${lagNum.toLocaleString()}</td>
                  <td style="text-align:right;white-space:nowrap;">
                    <button type="button" class="btn btn-xs ${isMonitored ? 'btn-primary' : 'btn-secondary'}" data-kafka-add="monitored" data-group="${escapeHtml(g.groupId)}">
                      ${isMonitored ? '✓ 已监控' : '+ 监控'}
                    </button>
                    <button type="button" class="btn btn-xs ${isIgnored ? 'btn-danger' : 'btn-ghost'}" data-kafka-add="ignored" data-group="${escapeHtml(g.groupId)}">
                      ${isIgnored ? '✓ 已忽略' : '+ 忽略'}
                    </button>
                  </td>
                </tr>
              `;
            })
            .join('')
        : '<tr><td colspan="6"><div class="empty-state">未返回消费组列表</div></td></tr>';

      kafkaTestHtml = `
        <div class="mt-4">
          <div class="banner ${r.ok ? 'banner-success' : 'banner-danger'} mb-3">
            <div class="banner-content">
              <div>
                <div class="banner-title">${r.ok ? `Kafka UI 连接成功 · 发现 ${r.group_count ?? groups.length} 个消费组` : 'Kafka UI 连接失败'}</div>
                <div class="banner-desc">
                  延迟: <code class="mono">${escapeHtml(r.latency_ms ?? 0)} ms</code>
                  ${r.error ? `<div class="text-danger mono mt-2">${escapeHtml(r.error)}</div>` : ''}
                </div>
              </div>
            </div>
          </div>
          ${r.ok ? `
            <div class="card">
              <div class="card-body no-pad">
                <div class="table-wrap" style="max-height:280px;">
                  <table class="data-table">
                    <thead>
                      <tr>
                        <th>Consumer Group</th>
                        <th>Members</th>
                        <th>Topics</th>
                        <th>State</th>
                        <th>Lag</th>
                        <th style="text-align:right;">快捷加入规则</th>
                      </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                  </table>
                </div>
              </div>
            </div>
          ` : ''}
        </div>
      `;
    } else if (kafkaTestState?.error) {
      kafkaTestHtml = `<div class="banner banner-danger mt-3"><div class="banner-desc">${escapeHtml(kafkaTestState.error)}</div></div>`;
    }

    return `
      <div style="display:flex;flex-direction:column;gap:16px;">
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">Kafka UI 消费积压监控设置</h3>
            <div style="display:flex;align-items:center;gap:12px;">
              <button id="btn-test-kafka" class="btn btn-secondary btn-sm" type="button" ${kafkaTestState?.loading ? 'disabled' : ''}>测试 Kafka UI 连接</button>
              <label class="toggle-switch">
                <input type="checkbox" data-path="kafka_monitor.enabled" data-type="bool" ${km.enabled ? 'checked' : ''}>
                <span class="toggle-track"></span>
                <span class="text-xs text-muted">${km.enabled ? '已启用' : '未启用'}</span>
              </label>
            </div>
          </div>
          <div class="card-body">
            <div class="grid-4">
              <div class="form-group">
                <label class="form-label" for="km-url">Kafka UI URL</label>
                <input id="km-url" class="form-control mono" type="text" value="${escapeHtml(km.kafka_ui_url)}" data-path="kafka_monitor.kafka_ui_url" placeholder="http://localhost:8090">
              </div>
              <div class="form-group">
                <label class="form-label" for="km-cluster">集群名称 (cluster_name)</label>
                <input id="km-cluster" class="form-control mono" type="text" value="${escapeHtml(km.cluster_name)}" data-path="kafka_monitor.cluster_name" placeholder="local-kafka">
              </div>
              <div class="form-group">
                <label class="form-label" for="km-lag">积压阈值 (consumer_lag_threshold)</label>
                <input id="km-lag" class="form-control mono" type="number" min="1" value="${escapeHtml(km.consumer_lag_threshold)}" data-path="kafka_monitor.consumer_lag_threshold" data-type="int">
              </div>
              <div class="form-group">
                <label class="form-label" for="km-interval">检查间隔 (秒)</label>
                <input id="km-interval" class="form-control mono" type="number" min="5" value="${escapeHtml(km.check_interval)}" data-path="kafka_monitor.check_interval" data-type="int">
              </div>
            </div>
            ${kafkaTestHtml}
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h3 class="card-title">指定监控消费组 (monitored_groups)</h3>
            </div>
            <div class="card-body">
              <div class="form-hint mb-3" style="margin-bottom:8px;">留空表示监控集群内所有未忽略的消费组。</div>
              ${renderChipEditor({
                id: 'kafka_monitor.monitored_groups',
                items: km.monitored_groups,
                placeholder: '输入消费组 ID',
              })}
            </div>
          </div>

          <div class="card">
            <div class="card-header">
              <h3 class="card-title">忽略消费组 (ignored_groups)</h3>
            </div>
            <div class="card-body">
              <div class="form-hint mb-3" style="margin-bottom:8px;">匹配以下消费组 ID 的积压将不产生告警。</div>
              ${renderChipEditor({
                id: 'kafka_monitor.ignored_groups',
                items: km.ignored_groups,
                placeholder: '输入需忽略的消费组 ID',
                isExclude: true,
              })}
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderServerYamlTab() {
    const sv = draftConfig.server;
    const revealed = Boolean(revealSecrets.auth_token);
    const webhookTarget = `${window.location.origin}/webhook-alert`;
    const amSnippet = [
      'route:',
      '  group_by: ["alertname", "cluster"]',
      '  group_wait: 15s',
      '  group_interval: 2m',
      '  repeat_interval: 1h',
      '  receiver: "alert-webhook"',
      '',
      'receivers:',
      '  - name: "alert-webhook"',
      '    webhook_configs:',
      `      - url: "${webhookTarget}"`,
      '        send_resolved: true',
    ].join('\n');

    return `
      <div style="display:flex;flex-direction:column;gap:16px;">
        <div class="grid-2">
          <div class="card">
            <div class="card-header">
              <h3 class="card-title">服务端运行参数</h3>
              <span class="mono text-xs text-muted">${escapeHtml(configPath || './config.yaml')}</span>
            </div>
            <div class="card-body" style="display:flex;flex-direction:column;gap:14px;">
              <div class="form-group">
                <label class="form-label" for="sv-port">监听地址与端口 (server.port)</label>
                <input id="sv-port" class="form-control mono" type="text" value="${escapeHtml(sv.port)}" data-path="server.port" placeholder="0.0.0.0:18082">
                <div class="form-hint">提示：修改监听端口需重启服务进程后才会生效。</div>
              </div>

              <div class="form-group">
                <label class="form-label" for="sv-token">API 访问密钥 (server.auth_token / API_KEY)</label>
                <div class="input-with-action">
                  <input id="sv-token" class="form-control mono" type="${revealed ? 'text' : 'password'}" value="${escapeHtml(sv.auth_token)}" data-path="server.auth_token" placeholder="留空表示不启用登录鉴权" autocomplete="off">
                  <button type="button" class="input-action-btn" data-toggle-reveal="auth_token" aria-label="显示或隐藏密钥">
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
                  </button>
                </div>
                <div class="form-hint">对应 <code class="mono">.env</code> 中的 <code class="mono">API_KEY</code>（兼容 <code class="mono">ALERT_WEBHOOK_AUTH_TOKEN</code>）；非空时 Web 控制台将启用独立登录页面鉴权。</div>
              </div>

              <div class="grid-2">
                <div class="form-group">
                  <label class="form-label" for="sv-data-dir">数据目录 (data_dir)</label>
                  <input id="sv-data-dir" class="form-control mono" type="text" value="${escapeHtml(sv.data_dir)}" data-path="server.data_dir">
                </div>
                <div class="form-group">
                  <label class="form-label" for="sv-log-dir">日志目录 (log_dir)</label>
                  <input id="sv-log-dir" class="form-control mono" type="text" value="${escapeHtml(sv.log_dir)}" data-path="server.log_dir">
                </div>
              </div>

              <div style="display:flex;align-items:center;justify-content:space-between;padding-top:4px;">
                <div>
                  <div class="form-label">启用内嵌 Web 控制台 (ui_enabled)</div>
                  <div class="form-hint">关闭后重启服务将仅保留 API 与 Webhook 接收接口。</div>
                </div>
                <label class="toggle-switch">
                  <input type="checkbox" data-path="server.ui_enabled" data-type="bool" ${sv.ui_enabled ? 'checked' : ''}>
                  <span class="toggle-track"></span>
                </label>
              </div>
            </div>
          </div>

          <div class="card">
            <div class="card-header">
              <h3 class="card-title">Alertmanager 集成配置片段</h3>
              <button id="btn-copy-am" class="btn btn-secondary btn-sm" type="button">复制片段</button>
            </div>
            <div class="card-body">
              <div class="text-xs text-muted mb-3" style="margin-bottom:8px;">将以下 receiver 配置添加到 Prometheus Alertmanager 的 <code class="mono">alertmanager.yml</code> 中即可接入：</div>
              <pre class="code-block">${escapeHtml(amSnippet)}</pre>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <div class="card-title">
              <span>原始 YAML 配置编辑器</span>
              <span id="yaml-dirty-pill" class="pill pill-warning ${draftYaml !== rawYaml ? '' : 'hidden'}">YAML 未应用</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
              <label class="btn btn-secondary btn-sm" style="cursor:pointer;">
                导入 YAML 文件
                <input id="yaml-file-input" type="file" accept=".yaml,.yml,text/yaml" class="hidden">
              </label>
              <button id="btn-download-yaml" class="btn btn-secondary btn-sm" type="button">下载 config.yaml</button>
              <button id="btn-apply-yaml" class="btn btn-primary btn-sm" type="button">应用 YAML</button>
            </div>
          </div>
          <div class="card-body">
            <textarea id="yaml-editor" class="form-control yaml-textarea" spellcheck="false">${escapeHtml(draftYaml)}</textarea>
            <div class="form-hint mt-2">点击「应用 YAML」将直接解析、校验并覆盖磁盘配置且立即热生效。</div>
          </div>
        </div>
      </div>
    `;
  }

  function setByPath(obj, path, val) {
    const parts = path.split('.');
    let curr = obj;
    for (let i = 0; i < parts.length - 1; i += 1) {
      if (!curr[parts[i]] || typeof curr[parts[i]] !== 'object') {
        curr[parts[i]] = {};
      }
      curr = curr[parts[i]];
    }
    curr[parts[parts.length - 1]] = val;
  }

  function render() {
    if (destroyed || !draftConfig) return;

    const tabs = [
      { id: 'channels', label: '通知渠道' },
      { id: 'filter', label: '过滤规则' },
      { id: 'traffic', label: '流量监控' },
      { id: 'kafka', label: 'Kafka 监控' },
      { id: 'server', label: '服务与 YAML' },
    ];

    let tabBody = '';
    if (activeTab === 'channels') tabBody = renderChannelsTab();
    else if (activeTab === 'filter') tabBody = renderFilterTab();
    else if (activeTab === 'traffic') tabBody = renderTrafficTab();
    else if (activeTab === 'kafka') tabBody = renderKafkaTab();
    else tabBody = renderServerYamlTab();

    const dirty = isDirty();

    root.innerHTML = `
      <div style="display:flex;flex-direction:column;gap:16px;">
        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:4px 16px 0;flex-wrap:wrap;">
            <div class="tabs-bar" role="tablist">
              ${tabs
                .map(
                  (t) => `<button type="button" class="tab-btn ${activeTab === t.id ? 'active' : ''}" data-tab="${t.id}" role="tab" aria-selected="${activeTab === t.id}">${escapeHtml(t.label)}</button>`
                )
                .join('')}
            </div>
            <div style="display:flex;align-items:center;gap:8px;padding:6px 0;">
              <button id="cfg-reload-top" class="btn btn-ghost btn-sm" type="button">从磁盘重载</button>
              <button id="cfg-save-top" class="btn btn-primary btn-sm" type="button" ${dirty ? '' : 'disabled'}>保存并热生效</button>
            </div>
          </div>
        </div>

        ${renderBanners()}

        <div id="cfg-tab-body">${tabBody}</div>

        <div id="cfg-save-bar" class="sticky-save-bar ${dirty ? '' : 'hidden'}">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="pill pill-warning">未保存修改</span>
            <span class="text-sm text-secondary">配置修改尚未写入磁盘并应用到运行中服务</span>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <button id="cfg-reset" class="btn btn-secondary btn-sm" type="button">重置修改</button>
            <button id="cfg-reload-bar" class="btn btn-ghost btn-sm" type="button">从磁盘重载</button>
            <button id="cfg-save-bar-btn" class="btn btn-primary btn-sm" type="button">保存并热生效</button>
          </div>
        </div>
      </div>
    `;

    bindEvents();
  }

  function createRuleFromTemplate(tplId) {
    switch (tplId) {
      case 'drop-pod-all':
        return {
          id: '',
          name: '全部屏蔽（告警和恢复都不发）',
          enabled: true,
          action: 'drop',
          status: 'all',
          match_mode: 'all',
          conditions: [
            { field: 'any', key: '', operator: 'contains', value: '', case_sensitive: false },
          ],
        };
      case 'drop-firing-keep-resolved':
        return {
          id: '',
          name: '仅屏蔽告警中（恢复照常发）',
          enabled: true,
          action: 'drop',
          status: 'firing',
          match_mode: 'all',
          conditions: [
            { field: 'any', key: '', operator: 'contains', value: '', case_sensitive: false },
          ],
        };
      case 'drop-resolved-keep-firing':
        return {
          id: '',
          name: '仅屏蔽已恢复（只发告警）',
          enabled: true,
          action: 'drop',
          status: 'resolved',
          match_mode: 'all',
          conditions: [
            { field: 'any', key: '', operator: 'contains', value: '', case_sensitive: false },
          ],
        };
      case 'drop-all-resolved':
        return {
          id: '',
          name: '全局不发恢复通知',
          enabled: true,
          action: 'drop',
          status: 'resolved',
          match_mode: 'all',
          conditions: [],
        };
      case 'allow-resolved':
        return {
          id: '',
          name: '全局放行恢复通知',
          enabled: true,
          action: 'allow',
          status: 'resolved',
          match_mode: 'all',
          conditions: [],
        };
      case 'allow-p0-p1':
        return {
          id: '',
          name: 'P0/P1 关键告警白名单',
          enabled: true,
          action: 'allow',
          status: 'all',
          match_mode: 'any',
          conditions: [
            { field: 'severity', key: '', operator: 'equals', value: 'P0', case_sensitive: false },
            { field: 'severity', key: '', operator: 'equals', value: 'P1', case_sensitive: false },
          ],
        };
      case 'drop-by-label':
        return {
          id: '',
          name: '按指定 Label 屏蔽',
          enabled: true,
          action: 'drop',
          status: 'all',
          match_mode: 'all',
          conditions: [
            { field: 'label', key: 'namespace', operator: 'equals', value: '', case_sensitive: false },
          ],
        };
      case 'drop-name-desc':
        return {
          id: '',
          name: '按告警名 + 描述组合屏蔽',
          enabled: true,
          action: 'drop',
          status: 'all',
          match_mode: 'all',
          conditions: [
            { field: 'alert_name', key: '', operator: 'equals', value: '', case_sensitive: false },
            { field: 'description', key: '', operator: 'contains', value: '', case_sensitive: false },
          ],
        };
      default:
        return {
          id: '',
          name: '',
          enabled: true,
          action: 'drop',
          status: 'all',
          match_mode: 'all',
          conditions: [
            { field: 'any', key: '', operator: 'contains', value: '', case_sensitive: false },
          ],
        };
    }
  }

  function buildFilterTestPayload(statusOverride = '') {
    return {
      status: statusOverride || filterTestInput.status || 'firing',
      alert_name: filterTestInput.alert_name,
      severity: filterTestInput.severity,
      instance: filterTestInput.instance,
      summary: filterTestInput.summary,
      description: filterTestInput.description,
      labels: parseLabelsText(filterTestInput.labelsText),
      filter: draftConfig.filter,
    };
  }

  function bindEvents() {
    root.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        flushPendingInputs();
        activeTab = btn.dataset.tab;
        render();
      });
    });

    root.querySelector('#cfg-dismiss-restart')?.addEventListener('click', () => {
      restartRequired = false;
      render();
    });

    root.querySelector('#cfg-dismiss-conflicts')?.addEventListener('click', () => {
      lastSaveConflicts = [];
      render();
    });

    root.querySelector('#cfg-reset')?.addEventListener('click', () => {
      draftConfig = deepClone(savedConfig);
      draftYaml = rawYaml;
      saveError = '';
      saveIssues = [];
      highlightedRuleIdx = -1;
      Object.keys(notifierTestState).forEach((k) => delete notifierTestState[k]);
      render();
      ctx.toast('已还原为当前生效配置', 'info', 2000);
    });

    root.querySelector('#cfg-reload-top')?.addEventListener('click', handleReload);
    root.querySelector('#cfg-reload-bar')?.addEventListener('click', handleReload);
    root.querySelector('#cfg-save-top')?.addEventListener('click', handleSaveConfig);
    root.querySelector('#cfg-save-bar-btn')?.addEventListener('click', handleSaveConfig);

    // Notifier channel toggles & multi-webhook rows
    root.querySelectorAll('[data-client-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.dataset.clientToggle;
        const idx = draftConfig.client.indexOf(key);
        if (chk.checked && idx === -1) {
          draftConfig.client.push(key);
        } else if (!chk.checked && idx !== -1) {
          draftConfig.client.splice(idx, 1);
        }
        render();
      });
    });

    root.querySelectorAll('[data-add-webhook]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.addWebhook;
        if (!key) return;
        if (!draftConfig.notifiers[key]) draftConfig.notifiers[key] = { webhooks: [] };
        if (!Array.isArray(draftConfig.notifiers[key].webhooks)) {
          draftConfig.notifiers[key].webhooks = [];
        }
        const nextIdx = draftConfig.notifiers[key].webhooks.length;
        draftConfig.notifiers[key].webhooks.push({ name: '', url: '', enabled: true });
        delete notifierTestState[key];
        render();
        setTimeout(() => {
          root.querySelector(`[data-webhook-url="${key}:${nextIdx}"]`)?.focus();
        }, 0);
      });
    });

    root.querySelectorAll('[data-webhook-name]').forEach((inp) => {
      const updateName = () => {
        const parsed = parseRowKey(inp.dataset.webhookName);
        const item = parsed && draftConfig.notifiers[parsed.key]?.webhooks?.[parsed.idx];
        if (!item) return;
        item.name = inp.value;
        syncDirtyControls();
      };
      inp.addEventListener('input', updateName);
      inp.addEventListener('compositionend', updateName);
    });

    root.querySelectorAll('[data-webhook-url]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const parsed = parseRowKey(inp.dataset.webhookUrl);
        const item = parsed && draftConfig.notifiers[parsed.key]?.webhooks?.[parsed.idx];
        if (!item) return;
        item.url = inp.value.trim();
        syncDirtyControls();
      });
    });

    root.querySelectorAll('[data-toggle-reveal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.dataset.toggleReveal;
        revealSecrets[key] = !revealSecrets[key];
        render();
      });
    });

    root.querySelectorAll('[data-webhook-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const parsed = parseRowKey(chk.dataset.webhookToggle);
        const item = parsed && draftConfig.notifiers[parsed.key]?.webhooks?.[parsed.idx];
        if (!item) return;
        item.enabled = Boolean(chk.checked);
        delete notifierTestState[parsed.key];
        render();
      });
    });

    root.querySelectorAll('[data-remove-webhook]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const parsed = parseRowKey(btn.dataset.removeWebhook);
        const list = parsed && draftConfig.notifiers[parsed.key]?.webhooks;
        if (!Array.isArray(list) || parsed.idx >= list.length) return;
        list.splice(parsed.idx, 1);
        shiftIndexedState(revealSecrets, parsed.key, parsed.idx);
        shiftIndexedState(notifierTestState, parsed.key, parsed.idx);
        delete notifierTestState[parsed.key];
        render();
      });
    });

    root.querySelectorAll('[data-test-webhook]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const parsed = parseRowKey(btn.dataset.testWebhook);
        if (!parsed) return;
        const { key, idx } = parsed;
        const webhooks = draftConfig.notifiers[key]?.webhooks || [];
        const item = webhooks[idx];
        if (!item) return;
        const rowKey = `${key}:${idx}`;
        const url = String(item.url || '').trim();
        if (!url) {
          notifierTestState[rowKey] = { loading: false, error: '请先填写 Webhook URL' };
          render();
          return;
        }
        const target = String(item.name || '').trim() || (webhooks.length > 1 ? `#${idx + 1}` : '');
        notifierTestState[rowKey] = { loading: true };
        render();
        try {
          const res = await api.testNotifier({
            client: key,
            webhook_url: item.url,
            target,
          });
          const first = Array.isArray(res?.results) && res.results[0];
          notifierTestState[rowKey] = {
            loading: false,
            result: first || { client: key, target, success: Boolean(res?.ok), duration_ms: 0 },
          };
        } catch (err) {
          notifierTestState[rowKey] = { loading: false, error: err.message };
        }
        if (!destroyed) render();
      });
    });

    root.querySelectorAll('[data-test-notifier]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const key = btn.dataset.testNotifier;
        const meta = clientMeta(key);
        const webhooks = Array.isArray(draftConfig.notifiers[key]?.webhooks)
          ? draftConfig.notifiers[key].webhooks
          : [];
        const enabledEntries = webhooks
          .map((item, idx) => ({ item, idx }))
          .filter(({ item }) => item.enabled !== false);

        if (enabledEntries.length === 0) {
          ctx.toast(`${meta.name} 没有已启用的 Webhook 目标`, 'warning');
          return;
        }

        notifierTestState[key] = { loading: true };
        enabledEntries.forEach(({ idx }) => {
          notifierTestState[`${key}:${idx}`] = { loading: true };
        });
        render();

        try {
          const payloadWebhooks = webhooks.map((w) => ({
            name: String(w?.name || '').trim(),
            url: String(w?.url || '').trim(),
            enabled: w?.enabled !== false,
          }));
          const res = await api.testNotifier({ client: key, webhooks: payloadWebhooks });
          const results = Array.isArray(res?.results) ? res.results : [];

          notifierTestState[key] = { loading: false };
          enabledEntries.forEach(({ idx }) => {
            delete notifierTestState[`${key}:${idx}`];
          });

          if (results.length === 0) {
            const msg = '未返回测试结果，请确认已启用目标填写了有效的 Webhook URL';
            notifierTestState[key] = { loading: false, error: msg };
            ctx.toast(`${meta.name}：${msg}`, 'warning');
          } else {
            if (results.length === enabledEntries.length) {
              results.forEach((r, i) => {
                const targetIdx = enabledEntries[i].idx;
                notifierTestState[`${key}:${targetIdx}`] = { loading: false, result: r };
              });
            } else {
              const unmatched = enabledEntries.slice();
              results.forEach((r) => {
                const rTarget = String(r.target || '').trim();
                let matchPos = -1;
                if (rTarget) {
                  matchPos = unmatched.findIndex((entry) => {
                    const entryName = String(entry.item.name || '').trim();
                    return (
                      entryName === rTarget ||
                      (`#${entry.idx + 1}` === rTarget && Boolean(String(entry.item.url || '').trim()))
                    );
                  });
                }
                if (matchPos === -1) {
                  matchPos = unmatched.findIndex((entry) => Boolean(String(entry.item.url || '').trim()));
                }
                if (matchPos === -1) {
                  matchPos = unmatched.length > 0 ? 0 : -1;
                }
                if (matchPos !== -1) {
                  const [matched] = unmatched.splice(matchPos, 1);
                  notifierTestState[`${key}:${matched.idx}`] = { loading: false, result: r };
                }
              });
            }

            const okCount = results.filter((r) => r.success).length;
            if (okCount === results.length) {
              ctx.toast(`${meta.name} 全部 ${okCount} 个目标连通性测试成功`, 'success');
            } else if (okCount > 0) {
              ctx.toast(`${meta.name} 测试完成：${okCount}/${results.length} 个目标成功`, 'warning');
            } else {
              ctx.toast(`${meta.name} 全部 ${results.length} 个目标测试失败`, 'error');
            }
          }
        } catch (err) {
          enabledEntries.forEach(({ idx }) => {
            const rowKey = `${key}:${idx}`;
            if (notifierTestState[rowKey]?.loading) {
              delete notifierTestState[rowKey];
            }
          });
          notifierTestState[key] = { loading: false, error: err.message };
          ctx.toast(`${meta.name} 测试失败: ${err.message}`, 'error');
        }
        if (!destroyed) render();
      });
    });

    // Generic bound fields via data-path
    root.querySelectorAll('[data-path]').forEach((el) => {
      const evt = el.type === 'checkbox' ? 'change' : 'input';
      el.addEventListener(evt, () => {
        const path = el.dataset.path;
        const dtype = el.dataset.type || 'string';
        let val = el.value;
        if (dtype === 'bool') val = Boolean(el.checked);
        else if (dtype === 'int') val = parseInt(el.value, 10) || 0;
        setByPath(draftConfig, path, val);
        if (dtype === 'bool') {
          render();
        } else {
          syncDirtyControls();
        }
      });
    });

    // Byte unit threshold fields
    root.querySelectorAll('[data-byte-val]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const field = inp.dataset.byteVal;
        const num = Number(inp.value);
        const mult = byteUnits[field] || 1;
        const bytes = Number.isFinite(num) && num >= 0 ? Math.round(num * mult) : 0;
        draftConfig.traffic_alert[field] = bytes;
        const hint = inp.closest('.form-group')?.querySelector('.form-hint');
        if (hint) {
          hint.textContent = `精确值: ${bytes.toLocaleString()} B (${formatBytes(bytes)})`;
        }
        syncDirtyControls();
      });
    });

    root.querySelectorAll('[data-byte-unit]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const field = sel.dataset.byteUnit;
        const mult = Number(sel.value) || 1;
        byteUnits[field] = mult;
        const inp = root.querySelector(`[data-byte-val="${field}"]`);
        const num = Number(inp?.value);
        if (Number.isFinite(num) && num >= 0) {
          draftConfig.traffic_alert[field] = Math.round(num * mult);
        }
        render();
      });
    });

    // Advanced Filter Rules bindings
    root.querySelector('#btn-add-filter-rule')?.addEventListener('click', () => {
      const nextIdx = draftConfig.filter.rules.length;
      draftConfig.filter.rules.push(createRuleFromTemplate('default'));
      highlightedRuleIdx = nextIdx;
      render();
      setTimeout(() => {
        root.querySelector(`[data-cond-value="${nextIdx}:0"]`)?.focus();
      }, 0);
    });

    root.querySelectorAll('[data-rule-tpl]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tpl = createRuleFromTemplate(btn.dataset.ruleTpl);
        const nextIdx = draftConfig.filter.rules.length;
        draftConfig.filter.rules.push(tpl);
        highlightedRuleIdx = nextIdx;
        render();
        setTimeout(() => {
          const focusEl =
            root.querySelector(`[data-cond-value="${nextIdx}:0"]`) ||
            root.querySelector(`[data-rule-name="${nextIdx}"]`);
          focusEl?.focus();
        }, 0);
      });
    });

    root.querySelectorAll('[data-rule-move]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const [idxStr, deltaStr] = String(btn.dataset.ruleMove || '').split(':');
        const idx = Number(idxStr);
        const delta = Number(deltaStr);
        const rules = draftConfig.filter.rules;
        const targetIdx = idx + delta;
        if (!Number.isInteger(idx) || targetIdx < 0 || targetIdx >= rules.length) return;
        const [moved] = rules.splice(idx, 1);
        rules.splice(targetIdx, 0, moved);
        highlightedRuleIdx = targetIdx;
        render();
      });
    });

    root.querySelectorAll('[data-rule-name]').forEach((inp) => {
      const updateRuleName = () => {
        const idx = Number(inp.dataset.ruleName);
        const rule = draftConfig.filter.rules[idx];
        if (!rule) return;
        rule.name = inp.value;
        syncDirtyControls();
      };
      inp.addEventListener('input', updateRuleName);
      inp.addEventListener('compositionend', updateRuleName);
    });

    root.querySelectorAll('[data-rule-strategy]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.ruleStrategy);
        const rule = draftConfig.filter.rules[idx];
        if (!rule) return;
        const [action, status] = String(sel.value || 'drop:all').split(':');
        if (action === 'allow' || action === 'drop') {
          rule.action = action;
        }
        if (status === 'all' || status === 'firing' || status === 'resolved') {
          rule.status = status;
        }
        const trimmedName = String(rule.name || '').trim();
        if (trimmedName && AUTO_STRATEGY_NAMES.has(trimmedName)) {
          const matched = FILTER_STRATEGIES.find((s) => s.value === `${rule.action}:${rule.status}`);
          if (matched) {
            rule.name = matched.label;
          }
        }
        render();
      });
    });

    root.querySelectorAll('[data-rule-match]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const idx = Number(sel.dataset.ruleMatch);
        const rule = draftConfig.filter.rules[idx];
        if (!rule) return;
        rule.match_mode = sel.value;
        render();
      });
    });

    root.querySelectorAll('[data-rule-toggle]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const idx = Number(chk.dataset.ruleToggle);
        const rule = draftConfig.filter.rules[idx];
        if (!rule) return;
        rule.enabled = Boolean(chk.checked);
        render();
      });
    });

    root.querySelectorAll('[data-rule-dup]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.ruleDup);
        const rule = draftConfig.filter.rules[idx];
        if (!rule) return;
        const copyRule = deepClone(rule);
        copyRule.id = '';
        copyRule.name = rule.name ? `${rule.name} (副本)` : '';
        draftConfig.filter.rules.splice(idx + 1, 0, copyRule);
        highlightedRuleIdx = idx + 1;
        render();
      });
    });

    root.querySelectorAll('[data-rule-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.ruleDel);
        if (!Number.isInteger(idx) || idx < 0 || idx >= draftConfig.filter.rules.length) return;
        draftConfig.filter.rules.splice(idx, 1);
        highlightedRuleIdx = -1;
        render();
      });
    });

    root.querySelectorAll('[data-cond-add]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.condAdd);
        const rule = draftConfig.filter.rules[idx];
        if (!rule) return;
        if (!Array.isArray(rule.conditions)) rule.conditions = [];
        const cIdx = rule.conditions.length;
        rule.conditions.push({
          field: 'any',
          key: '',
          operator: 'contains',
          value: '',
          case_sensitive: false,
        });
        render();
        setTimeout(() => {
          root.querySelector(`[data-cond-value="${idx}:${cIdx}"]`)?.focus();
        }, 0);
      });
    });

    root.querySelectorAll('[data-cond-field]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const parsed = parseRowKey(sel.dataset.condField);
        const cond = parsed && draftConfig.filter.rules[Number(parsed.key)]?.conditions?.[parsed.idx];
        if (!cond) return;
        cond.field = sel.value;
        if (cond.field !== 'label' && cond.field !== 'annotation') {
          cond.key = '';
        }
        render();
      });
    });

    root.querySelectorAll('[data-cond-op]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const parsed = parseRowKey(sel.dataset.condOp);
        const cond = parsed && draftConfig.filter.rules[Number(parsed.key)]?.conditions?.[parsed.idx];
        if (!cond) return;
        cond.operator = sel.value;
        render();
      });
    });

    const updateCondSummaryInPlace = (ruleIdx) => {
      const rule = draftConfig.filter.rules[ruleIdx];
      const summaryEl = root.querySelector(`[data-rule-summary="${ruleIdx}"]`);
      if (rule && summaryEl) {
        summaryEl.innerHTML = renderRuleSummaryHtml(rule);
      }
      syncDirtyControls();
    };

    root.querySelectorAll('[data-cond-key]').forEach((inp) => {
      const onKeyChange = () => {
        const parsed = parseRowKey(inp.dataset.condKey);
        const rIdx = parsed && Number(parsed.key);
        const cond = parsed && draftConfig.filter.rules[rIdx]?.conditions?.[parsed.idx];
        if (!cond) return;
        cond.key = inp.value;
        updateCondSummaryInPlace(rIdx);
      };
      inp.addEventListener('input', onKeyChange);
      inp.addEventListener('compositionend', onKeyChange);
    });

    root.querySelectorAll('[data-cond-value]').forEach((inp) => {
      const onValueChange = () => {
        const parsed = parseRowKey(inp.dataset.condValue);
        const rIdx = parsed && Number(parsed.key);
        const cond = parsed && draftConfig.filter.rules[rIdx]?.conditions?.[parsed.idx];
        if (!cond) return;
        cond.value = inp.value;
        updateCondSummaryInPlace(rIdx);
      };
      inp.addEventListener('input', onValueChange);
      inp.addEventListener('compositionend', onValueChange);
    });

    root.querySelectorAll('[data-cond-case]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const parsed = parseRowKey(btn.dataset.condCase);
        const cond = parsed && draftConfig.filter.rules[Number(parsed.key)]?.conditions?.[parsed.idx];
        if (!cond) return;
        cond.case_sensitive = !cond.case_sensitive;
        render();
      });
    });

    root.querySelectorAll('[data-cond-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const parsed = parseRowKey(btn.dataset.condDel);
        const conds = parsed && draftConfig.filter.rules[Number(parsed.key)]?.conditions;
        if (!Array.isArray(conds) || parsed.idx >= conds.length) return;
        conds.splice(parsed.idx, 1);
        render();
      });
    });

    // Chip Editors
    root.querySelectorAll('[data-chip-remove]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const arr = getChipTargetArray(btn.dataset.chipRemove);
        const idx = Number(btn.dataset.idx);
        if (arr && idx >= 0 && idx < arr.length) {
          arr.splice(idx, 1);
          render();
        }
      });
    });

    root.querySelectorAll('[data-chip-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const arr = getChipTargetArray(btn.dataset.chipPreset);
        const val = btn.dataset.val;
        if (!arr || !val) return;
        const idx = arr.indexOf(val);
        if (idx === -1) arr.push(val);
        else arr.splice(idx, 1);
        render();
      });
    });

    const commitInputElement = (inp, { rerenderAll = true } = {}) => {
      const id = inp.dataset.chipInput;
      const isExclude = id.endsWith('.exclude') || id.endsWith('ignored_groups');
      const raw = inp.value.trim().replace(/[,，]+$/, '');
      if (!raw) return false;
      const arr = getChipTargetArray(id);
      if (!arr) return false;
      const added = [];
      raw
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean)
        .forEach((part) => {
          if (!arr.includes(part)) {
            arr.push(part);
            added.push(part);
          }
        });
      inp.value = '';
      if (rerenderAll) {
        render();
        setTimeout(() => {
          root.querySelector(`[data-chip-input="${id}"]`)?.focus();
        }, 0);
      } else if (added.length > 0) {
        const box = inp.closest('[data-chip-box]');
        added.forEach((val) => {
          const idx = arr.indexOf(val);
          const chip = document.createElement('span');
          chip.className = `tag-chip ${isExclude ? 'is-exclude' : ''}`;
          chip.innerHTML = `<span>${escapeHtml(val)}</span><button type="button" class="tag-chip-remove" data-chip-remove="${escapeHtml(id)}" data-idx="${idx}" aria-label="移除 ${escapeHtml(val)}">×</button>`;
          chip.querySelector('.tag-chip-remove')?.addEventListener('click', () => {
            const curIdx = arr.indexOf(val);
            if (curIdx !== -1) {
              arr.splice(curIdx, 1);
              render();
            }
          });
          box?.insertBefore(chip, inp);
        });
        syncDirtyControls();
      }
      return true;
    };

    root.querySelectorAll('[data-chip-input]').forEach((inp) => {
      const id = inp.dataset.chipInput;
      inp.addEventListener('input', syncDirtyControls);
      inp.addEventListener('compositionend', syncDirtyControls);

      inp.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
          e.preventDefault();
          commitInputElement(inp, { rerenderAll: true });
        } else if (e.key === 'Backspace' && inp.value === '') {
          const arr = getChipTargetArray(id);
          if (arr && arr.length > 0) {
            arr.pop();
            render();
            setTimeout(() => {
              root.querySelector(`[data-chip-input="${id}"]`)?.focus();
            }, 0);
          }
        }
      });

      inp.addEventListener('blur', () => {
        if (inp.value.trim()) commitInputElement(inp, { rerenderAll: false });
      });
    });

    root.querySelectorAll('[data-chip-add]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = btn.dataset.chipAdd;
        const inp = root.querySelector(`[data-chip-input="${id}"]`);
        if (inp && inp.value.trim()) {
          commitInputElement(inp, { rerenderAll: true });
        } else {
          inp?.focus();
        }
      });
    });

    // Filter live tester & batch preview
    root.querySelectorAll('[data-tester-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        filterTesterMode = btn.dataset.testerMode || 'single';
        render();
      });
    });

    root.querySelector('#filter-test-status')?.addEventListener('change', (e) => {
      filterTestInput.status = e.target.value;
    });
    root.querySelector('#filter-test-name')?.addEventListener('input', (e) => {
      filterTestInput.alert_name = e.target.value;
    });
    root.querySelector('#filter-test-sev')?.addEventListener('input', (e) => {
      filterTestInput.severity = e.target.value;
    });
    root.querySelector('#filter-test-instance')?.addEventListener('input', (e) => {
      filterTestInput.instance = e.target.value;
    });
    root.querySelector('#filter-test-summary')?.addEventListener('input', (e) => {
      filterTestInput.summary = e.target.value;
    });
    root.querySelector('#filter-test-labels')?.addEventListener('input', (e) => {
      filterTestInput.labelsText = e.target.value;
    });
    root.querySelector('#filter-test-desc')?.addEventListener('input', (e) => {
      filterTestInput.description = e.target.value;
    });

    root.querySelector('#btn-fill-k8s-sample')?.addEventListener('click', () => {
      filterTestInput = {
        status: 'firing',
        alert_name: 'KubePodNotReady',
        severity: 'warning',
        instance: '',
        summary: 'Pod has been in a non-ready state for more than 15 minutes.',
        description: 'Pod syncplant-backend/syncplant-business-sis-cb84bc8d4-44qct has been in a non-ready state for longer than 15 minutes.',
        labelsText: 'namespace=syncplant-backend, pod=syncplant-business-sis-cb84bc8d4-44qct',
      };
      filterTestState = null;
      filterCompareState = null;
      render();
    });

    root.querySelector('#btn-test-filter')?.addEventListener('click', async () => {
      flushPendingInputs();
      filterCompareState = null;
      filterTestState = { loading: true };
      render();
      try {
        const decision = await api.testFilter(buildFilterTestPayload());
        filterTestState = { loading: false, decision };
      } catch (err) {
        filterTestState = { loading: false, error: err.message, issues: err.issues || [] };
      }
      if (!destroyed) render();
    });

    root.querySelector('#btn-compare-filter')?.addEventListener('click', async () => {
      flushPendingInputs();
      filterTestState = null;
      filterCompareState = { loading: true };
      render();
      try {
        const [firing, resolved] = await Promise.all([
          api.testFilter(buildFilterTestPayload('firing')),
          api.testFilter(buildFilterTestPayload('resolved')),
        ]);
        filterCompareState = { loading: false, firing, resolved };
      } catch (err) {
        filterCompareState = { loading: false, error: err.message, issues: err.issues || [] };
      }
      if (!destroyed) render();
    });

    root.querySelector('#filter-preview-limit')?.addEventListener('change', (e) => {
      filterPreviewLimit = Number(e.target.value) || 50;
    });

    root.querySelector('#btn-preview-filter')?.addEventListener('click', async () => {
      flushPendingInputs();
      filterPreviewState = { loading: true };
      render();
      try {
        const result = await api.previewFilter({
          filter: draftConfig.filter,
          limit: filterPreviewLimit,
        });
        filterPreviewState = { loading: false, result };
      } catch (err) {
        filterPreviewState = { loading: false, error: err.message, issues: err.issues || [] };
      }
      if (!destroyed) render();
    });

    root.querySelectorAll('[data-preview-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        filterPreviewFilter = btn.dataset.previewFilter || 'all';
        render();
      });
    });

    root.querySelectorAll('[data-preview-seed]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.previewSeed);
        const rec = filterPreviewState?.result?.items?.[idx];
        if (rec) applySeedAlert(rec);
      });
    });

    // ClickHouse tester
    root.querySelector('#btn-test-clickhouse')?.addEventListener('click', async () => {
      chTestState = { loading: true };
      render();
      try {
        const result = await api.testClickHouse(draftConfig.clickhouse);
        chTestState = { loading: false, result };
      } catch (err) {
        chTestState = { loading: false, error: err.message };
      }
      if (!destroyed) render();
    });

    // Kafka tester & group quick buttons
    root.querySelector('#btn-test-kafka')?.addEventListener('click', async () => {
      kafkaTestState = { loading: true };
      render();
      try {
        const result = await api.testKafka(draftConfig.kafka_monitor);
        kafkaTestState = { loading: false, result };
      } catch (err) {
        kafkaTestState = { loading: false, error: err.message };
      }
      if (!destroyed) render();
    });

    root.querySelectorAll('[data-kafka-add]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.kafkaAdd;
        const grp = btn.dataset.group;
        if (!grp) return;
        const mon = draftConfig.kafka_monitor.monitored_groups;
        const ign = draftConfig.kafka_monitor.ignored_groups;
        if (target === 'monitored') {
          const iIdx = ign.indexOf(grp);
          if (iIdx !== -1) ign.splice(iIdx, 1);
          const mIdx = mon.indexOf(grp);
          if (mIdx === -1) mon.push(grp);
          else mon.splice(mIdx, 1);
        } else {
          const mIdx = mon.indexOf(grp);
          if (mIdx !== -1) mon.splice(mIdx, 1);
          const iIdx = ign.indexOf(grp);
          if (iIdx === -1) ign.push(grp);
          else ign.splice(iIdx, 1);
        }
        render();
      });
    });

    // Server & YAML tab bindings
    root.querySelector('#btn-copy-am')?.addEventListener('click', async () => {
      const code = root.querySelector('.code-block')?.textContent || '';
      const ok = await copyToClipboard(code);
      ctx.toast(ok ? '已复制 Alertmanager 配置片段' : '复制失败', ok ? 'success' : 'error');
    });

    const yamlEditor = root.querySelector('#yaml-editor');
    yamlEditor?.addEventListener('input', () => {
      draftYaml = yamlEditor.value;
      const dirtyPill = root.querySelector('#yaml-dirty-pill');
      if (dirtyPill) {
        dirtyPill.classList.toggle('hidden', draftYaml === rawYaml);
      }
    });

    root.querySelector('#btn-download-yaml')?.addEventListener('click', () => {
      const content = yamlEditor ? yamlEditor.value : draftYaml;
      const blob = new Blob([content], { type: 'text/yaml;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'config.yaml';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      ctx.toast('已导出 config.yaml', 'success');
    });

    root.querySelector('#yaml-file-input')?.addEventListener('change', async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        draftYaml = text;
        if (yamlEditor) yamlEditor.value = text;
        const dirtyPill = root.querySelector('#yaml-dirty-pill');
        if (dirtyPill) {
          dirtyPill.classList.toggle('hidden', draftYaml === rawYaml);
        }
        ctx.toast(`已加载文件 ${file.name}，请核对后点击“应用 YAML”`, 'info');
      } catch (err) {
        ctx.toast(`读取文件失败: ${err.message}`, 'error');
      }
    });

    root.querySelector('#btn-apply-yaml')?.addEventListener('click', async () => {
      const yamlText = yamlEditor ? yamlEditor.value : draftYaml;
      const ok = await ctx.confirm({
        title: '应用原始 YAML 配置',
        message: '将直接校验并保存当前 YAML 到磁盘配置文件并热生效，确定继续吗？',
        confirmText: '确认应用',
      });
      if (!ok) return;
      saveError = '';
      saveIssues = [];
      try {
        const res = await api.saveConfigYaml(yamlText);
        if (destroyed) return;
        const conflicts = Array.isArray(res.overridden_env_vars) ? res.overridden_env_vars : [];
        lastSaveConflicts = conflicts;
        highlightedRuleIdx = -1;
        applyServerResponse(res);
        if (conflicts.length > 0) {
          ctx.toast(`YAML 已写入磁盘，但环境变量 ${conflicts.join(', ')} 覆盖了部分字段`, 'warning', 5500);
        } else {
          ctx.toast('YAML 配置已保存并热生效', 'success');
        }
        api.getOverview().then((ov) => ctx.onOverviewUpdated?.(ov)).catch(() => {});
      } catch (err) {
        if (destroyed) return;
        saveError = err.message;
        saveIssues = err.issues || [];
        render();
        ctx.toast(`应用 YAML 失败: ${err.message}`, 'error');
      }
    });
  }

  function applyServerResponse(res) {
    const norm = normalizeConfig(res.config || {});
    savedConfig = deepClone(norm);
    draftConfig = deepClone(norm);
    Object.keys(norm.notifiers).forEach((k) => {
      const len = norm.notifiers[k]?.webhooks?.length || 0;
      const prefix = `${k}:`;
      [notifierTestState, revealSecrets].forEach((mapObj) => {
        Object.keys(mapObj).forEach((rk) => {
          if (!rk.startsWith(prefix)) return;
          const idx = Number(rk.slice(prefix.length));
          if (!Number.isInteger(idx) || idx < 0 || idx >= len) {
            delete mapObj[rk];
          }
        });
      });
    });
    if (res.config_path) configPath = res.config_path;
    if (typeof res.yaml === 'string') {
      rawYaml = res.yaml;
      draftYaml = res.yaml;
    }
    warnings = Array.isArray(res.warnings) ? res.warnings : [];
    if (Array.isArray(res.env_overrides)) envOverrides = res.env_overrides;
    if (typeof res.restart_required === 'boolean') {
      restartRequired = res.restart_required;
    }
    byteUnits.request_size_threshold = detectBestUnit(norm.traffic_alert.request_size_threshold);
    byteUnits.response_size_threshold = detectBestUnit(norm.traffic_alert.response_size_threshold);
    render();
  }

  async function handleSaveConfig() {
    if (saving) return;
    flushPendingInputs();
    saving = true;
    saveError = '';
    saveIssues = [];
    const btns = [root.querySelector('#cfg-save-top'), root.querySelector('#cfg-save-bar-btn')].filter(Boolean);
    btns.forEach((b) => {
      b.disabled = true;
      b.textContent = '保存中...';
    });

    try {
      const res = await api.saveConfig(draftConfig);
      if (destroyed) return;
      const conflicts = Array.isArray(res.overridden_env_vars) ? res.overridden_env_vars : [];
      lastSaveConflicts = conflicts;
      highlightedRuleIdx = -1;
      applyServerResponse(res);
      if (conflicts.length > 0) {
        ctx.toast(`已写入 config.yaml，但环境变量 ${conflicts.join(', ')} 覆盖了部分字段（备注名/开关除外）`, 'warning', 5500);
      } else {
        ctx.toast('配置已保存并热生效', 'success');
      }
      api.getOverview().then((ov) => ctx.onOverviewUpdated?.(ov)).catch(() => {});
    } catch (err) {
      if (destroyed) return;
      saveError = err.message;
      saveIssues = err.issues || [];
      render();
      ctx.toast(`保存失败: ${err.message}`, 'error');
    } finally {
      saving = false;
      if (!destroyed) {
        const topBtn = root.querySelector('#cfg-save-top');
        const barBtn = root.querySelector('#cfg-save-bar-btn');
        if (topBtn && topBtn.textContent === '保存中...') {
          topBtn.textContent = '保存并热生效';
          topBtn.disabled = !isDirty();
        }
        if (barBtn && barBtn.textContent === '保存中...') {
          barBtn.textContent = '保存并热生效';
          barBtn.disabled = false;
        }
      }
    }
  }

  async function handleReload() {
    if (isDirty()) {
      const ok = await ctx.confirm({
        title: '从磁盘重载配置',
        message: '当前存在未保存的界面修改，从磁盘重载将丢弃这些未保存更改。确定继续吗？',
        confirmText: '确认重载',
        danger: true,
      });
      if (!ok) return;
    }
    saveError = '';
    saveIssues = [];
    lastSaveConflicts = [];
    highlightedRuleIdx = -1;
    try {
      const res = await api.reloadConfig();
      if (destroyed) return;
      Object.keys(notifierTestState).forEach((k) => delete notifierTestState[k]);
      applyServerResponse(res);
      const conflicts = Array.isArray(res.overridden_env_vars) ? res.overridden_env_vars : [];
      if (conflicts.length > 0) {
        lastSaveConflicts = conflicts;
        render();
        ctx.toast(`已从磁盘重载，但环境变量 ${conflicts.join(', ')} 仍在覆盖部分字段`, 'warning', 5000);
      } else {
        ctx.toast('已从磁盘重载配置文件并热生效', 'success');
      }
      api.getOverview().then((ov) => ctx.onOverviewUpdated?.(ov)).catch(() => {});
    } catch (err) {
      ctx.toast(`重载失败: ${err.message}`, 'error');
    }
  }

  async function load() {
    try {
      const res = await api.getConfig();
      if (destroyed) return;
      applyServerResponse(res);
      if (pendingSeedAlert) {
        const seed = pendingSeedAlert;
        pendingSeedAlert = null;
        applySeedAlert(seed);
      }
    } catch (err) {
      if (destroyed) return;
      root.innerHTML = `
        <div class="banner banner-danger">
          <div class="banner-content">
            <div>
              <div class="banner-title">加载配置中心失败</div>
              <div class="banner-desc">${escapeHtml(err.message)}</div>
            </div>
          </div>
          <button id="cfg-retry" class="btn btn-secondary btn-sm" type="button">重试</button>
        </div>
      `;
      root.querySelector('#cfg-retry')?.addEventListener('click', load);
    }
  }

  load();

  return {
    isPaused: () => true,
    refresh: () => {},
    destroy: () => {
      destroyed = true;
    },
  };
}

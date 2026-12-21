import {
  api,
  escapeHtml,
  clientMeta,
  copyToClipboard,
} from '../api.js';

const PRESETS = [
  {
    id: 'p1-cpu',
    label: 'P1 CPU 告警',
    data: {
      status: 'firing',
      alert_name: 'HighCPUUsage',
      severity: 'critical',
      instance: 'prod-web-01:9100',
      summary: 'CPU 使用率持续超过 90%',
      description: '节点 prod-web-01 最近 5 分钟 CPU 平均负载达到 94.6%，请及时排查热点进程。',
      labels: [
        { k: 'cluster', v: 'prod-cn-east' },
        { k: 'service', v: 'api-gateway' },
      ],
    },
  },
  {
    id: 'p2-disk',
    label: 'P2 磁盘预警',
    data: {
      status: 'firing',
      alert_name: 'DiskSpaceWarning',
      severity: 'warning',
      instance: 'prod-db-02:9100',
      summary: '/data 分区可用空间低于 15%',
      description: '当前磁盘使用率 86.2%，预计 48 小时内写满，请清理历史归档或扩容。',
      labels: [
        { k: 'mountpoint', v: '/data' },
        { k: 'fstype', v: 'ext4' },
      ],
    },
  },
  {
    id: 'resolved',
    label: '告警恢复 Resolved',
    data: {
      status: 'resolved',
      alert_name: 'HighCPUUsage',
      severity: 'critical',
      instance: 'prod-web-01:9100',
      summary: 'CPU 使用率已恢复至正常水位',
      description: '节点 prod-web-01 CPU 负载已回落至 32%，告警自动恢复。',
      labels: [
        { k: 'cluster', v: 'prod-cn-east' },
        { k: 'service', v: 'api-gateway' },
      ],
    },
  },
  {
    id: 'k8s-pod-not-ready',
    label: 'K8s Pod 异常',
    data: {
      status: 'firing',
      alert_name: 'KubePodNotReady',
      severity: 'warning',
      instance: '',
      summary: 'Pod has been in a non-ready state for more than 15 minutes.',
      description: 'Pod syncplant-backend/syncplant-business-sis-cb84bc8d4-44qct has been in a non-ready state for longer than 15 minutes.',
      labels: [
        { k: 'namespace', v: 'syncplant-backend' },
        { k: 'pod', v: 'syncplant-business-sis-cb84bc8d4-44qct' },
      ],
    },
  },
  {
    id: 'filtered-test',
    label: '测试告警(被拦截)',
    data: {
      status: 'firing',
      alert_name: 'TestDebugAlert',
      severity: 'info',
      instance: 'staging-node-01:9100',
      summary: '测试环境信息级别验证告警',
      description: '用于验证默认 filter.severity.exclude (info) 或名称排除规则是否正常拦截。',
      labels: [
        { k: 'env', v: 'staging' },
      ],
    },
  },
];

function mapFontColorClass(rawColor) {
  const c = String(rawColor || '').trim().toLowerCase();
  if (c === 'red' || c === '#ff0000' || c === '#ff7f0e') return 'sim-c-red';
  if (c === 'warning' || c === '#ffd700') return 'sim-c-warn';
  if (c === 'green' || c === 'info') return 'sim-c-green';
  if (c === 'comment') return 'sim-c-muted';
  return 'sim-c-ink';
}

function renderFormattedLine(escapedLine) {
  // Replace escaped <font ...>...</font> tags emitted by Go formatter safely after escapeHtml
  let out = escapedLine.replace(
    /&lt;font(?:\s+size=\d+)?\s+color=&quot;([^&"]+)&quot;&gt;([\s\S]*?)&lt;\/font&gt;/gi,
    (_m, color, inner) => `<span class="${mapFontColorClass(color)}">${inner}</span>`
  );
  // Bold markdown **...**
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Inline code `...`
  out = out.replace(/`([^`]+)`/g, '<code class="sim-inline-code">$1</code>');
  return out;
}

function renderChatPreviewHtml(rawText) {
  const escaped = escapeHtml(rawText || '').replace(/\r\n?/g, '\n');
  const lines = escaped.split('\n');
  const html = [];
  let quoteItems = [];
  let inCodeBlock = false;
  let codeInQuote = false;
  let codeLines = [];

  function flushQuote() {
    if (quoteItems.length > 0) {
      html.push(`<div class="sim-quote-block">${quoteItems.join('')}</div>`);
      quoteItems = [];
    }
  }

  function flushCodeBlock() {
    const codeHtml = `<pre class="sim-code-block">${codeLines.join('\n')}</pre>`;
    if (codeInQuote) {
      quoteItems.push(codeHtml);
    } else {
      flushQuote();
      html.push(codeHtml);
    }
    inCodeBlock = false;
    codeInQuote = false;
    codeLines = [];
  }

  for (const line of lines) {
    const trimmed = line.trim();
    if (inCodeBlock) {
      const inner = codeInQuote ? line.replace(/^&gt;\s?/, '') : line;
      if (/^```\s*$/.test(inner.trim())) {
        flushCodeBlock();
      } else {
        codeLines.push(inner);
      }
      continue;
    }

    if (trimmed === '&gt; ---' || trimmed === '&gt;---' || trimmed === '---') {
      flushQuote();
      html.push('<div class="sim-divider"></div>');
      continue;
    }

    if (line.startsWith('### ')) {
      flushQuote();
      html.push(`<div class="sim-heading">${renderFormattedLine(line.slice(4))}</div>`);
      continue;
    }

    if (line.startsWith('&gt;')) {
      const inner = line.replace(/^&gt;\s?/, '');
      if (/^```[^`]*$/.test(inner.trim())) {
        inCodeBlock = true;
        codeInQuote = true;
        codeLines = [];
        continue;
      }
      quoteItems.push(`<div class="sim-quote-line">${renderFormattedLine(inner)}</div>`);
      continue;
    }

    if (/^```[^`]*$/.test(trimmed)) {
      flushQuote();
      inCodeBlock = true;
      codeInQuote = false;
      codeLines = [];
      continue;
    }

    if (!trimmed) {
      flushQuote();
      html.push('<div style="height:6px;"></div>');
      continue;
    }

    flushQuote();
    html.push(`<div class="sim-line">${renderFormattedLine(line)}</div>`);
  }

  if (inCodeBlock) {
    flushCodeBlock();
  }
  flushQuote();

  return html.join('');
}

function isConfiguredWebhookUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  if (lower.includes('xxxxxx')) return false;
  if (lower.endsWith('key=') || lower.endsWith('access_token=') || lower.endsWith('/hook/')) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && Boolean(parsed.host);
  } catch {
    return false;
  }
}

export function mountSimulator(root, ctx) {
  let destroyed = false;
  let activePreviewTab = 'wechat';
  let previewMode = 'rendered'; // 'rendered' | 'raw'
  let result = null;
  let running = false;
  const channelTargetCounts = {};

  const form = {
    status: 'firing',
    alert_name: 'HighCPUUsage',
    severity: 'critical',
    instance: 'prod-web-01:9100',
    summary: 'CPU 使用率持续超过 90%',
    description: '节点 prod-web-01 最近 5 分钟 CPU 平均负载达到 94.6%，请及时排查热点进程。',
    labels: [
      { k: 'cluster', v: 'prod-cn-east' },
      { k: 'service', v: 'api-gateway' },
    ],
    clients: ['wechat', 'dingtalk', 'feishu'],
  };

  function buildLabelsMap() {
    const map = {};
    form.labels.forEach((row) => {
      const k = row.k.trim();
      if (k) map[k] = row.v;
    });
    return map;
  }

  function renderResultPanel() {
    if (running) {
      return `
        <div class="card card-body">
          <div class="empty-state"><span class="spinner"></span> 正在执行过滤评估与消息渲染...</div>
        </div>
      `;
    }
    if (!result) {
      return `
        <div class="card card-body">
          <div class="empty-state">填写左侧告警负载并点击「预览渲染 (Dry Run)」或「真实发送测试」查看过滤判定、各渠道排版预览及投递回执。</div>
        </div>
      `;
    }

    const f = result.filter || { allowed: true, reason: '' };
    const previews = result.previews || {};
    const deliveries = Array.isArray(result.deliveries) ? result.deliveries : [];

    const previewTabs = [
      { id: 'wechat', label: '企业微信' },
      { id: 'dingtalk', label: '钉钉' },
      { id: 'feishu', label: '飞书' },
      { id: 'payload', label: 'JSON' },
    ];

    let previewText = '';
    if (activePreviewTab === 'payload') {
      previewText = JSON.stringify(previews.payload || {}, null, 2);
    } else {
      previewText = previews[activePreviewTab] || '（该渠道暂无预览输出）';
    }

    const showRendered = previewMode === 'rendered' && activePreviewTab !== 'payload';
    const previewBodyHtml = showRendered
      ? `<div class="sim-chat-preview">${renderChatPreviewHtml(previewText)}</div>`
      : `<pre class="code-block" style="max-height:340px;">${escapeHtml(previewText)}</pre>`;

    const filterIcon = f.allowed
      ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="4.93" y1="4.93" x2="19.07" y2="19.07"/></svg>';

    const deliveriesHtml = deliveries.length
      ? deliveries
          .map((d) => {
            const cm = clientMeta(d.client);
            const target = String(d.target || '').trim();
            return `
              <div class="delivery-card">
                <div class="delivery-card-top">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <strong>${escapeHtml(cm.name)}</strong>
                    ${target ? `<span class="pill pill-info">${escapeHtml(target)}</span>` : ''}
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    ${d.status_code ? `<span class="pill pill-neutral mono">HTTP ${escapeHtml(d.status_code)}</span>` : ''}
                    ${d.batches ? `<span class="pill pill-info mono">${escapeHtml(d.batches)} 批</span>` : ''}
                    <span class="pill pill-neutral mono">${escapeHtml(d.duration_ms ?? 0)} ms</span>
                    ${d.success ? '<span class="pill pill-success">发送成功</span>' : '<span class="pill pill-emergency">发送失败</span>'}
                  </div>
                </div>
                ${d.error ? `<div class="text-danger text-xs mt-2 mono">${escapeHtml(d.error)}</div>` : ''}
                ${d.response ? `<pre class="code-block mt-2" style="max-height:96px;">${escapeHtml(d.response)}</pre>` : ''}
              </div>
            `;
          })
          .join('')
      : '<div class="text-muted text-sm">本次为 Dry Run 演练或未触发外发推送</div>';

    return `
      <div style="display:flex;flex-direction:column;gap:14px;">
        <div class="banner ${f.allowed ? 'banner-success' : 'banner-warning'}">
          <div class="banner-content">
            <span class="banner-icon" aria-hidden="true">${filterIcon}</span>
            <div>
              <div class="banner-title">${f.allowed ? '过滤规则判定：允许发送' : '过滤规则判定：已拦截'}</div>
              <div class="banner-desc">
                ${escapeHtml(f.reason || '通过当前配置的过滤规则')}
                ${f.rule ? ` · 规则：<code class="mono">${escapeHtml(f.rule)}</code>` : ''}
              </div>
            </div>
          </div>
        </div>

        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;padding:0 14px;gap:8px;flex-wrap:wrap;border-bottom:1px solid var(--border-color);">
            <div class="tabs-bar" style="border-bottom:none;">
              ${previewTabs
                .map(
                  (t) => `<button type="button" class="tab-btn ${activePreviewTab === t.id ? 'active' : ''}" style="padding:9px 8px;" data-preview-tab="${t.id}">${escapeHtml(t.label)}</button>`
                )
                .join('')}
            </div>
            <div style="display:flex;align-items:center;gap:6px;padding:4px 0;">
              ${activePreviewTab !== 'payload' ? `
                <div class="segmented-control" role="group" aria-label="预览模式">
                  <button type="button" class="seg-btn ${previewMode === 'rendered' ? 'active' : ''}" data-preview-mode="rendered">渲染</button>
                  <button type="button" class="seg-btn ${previewMode === 'raw' ? 'active' : ''}" data-preview-mode="raw">源码</button>
                </div>
              ` : ''}
              <button id="sim-copy-preview" class="btn btn-secondary btn-xs" type="button">复制</button>
            </div>
          </div>
          <div class="card-body">
            ${previewBodyHtml}
            <pre id="sim-preview-raw-store" class="hidden">${escapeHtml(previewText)}</pre>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <h3 class="card-title">渠道投递回执 (${deliveries.length})</h3>
            ${result.record ? `<span class="pill pill-info mono">已记录: ${escapeHtml(result.record.id || '')}</span>` : ''}
          </div>
          <div class="card-body">${deliveriesHtml}</div>
        </div>
      </div>
    `;
  }

  function render() {
    if (destroyed) return;

    const presetsHtml = PRESETS.map(
      (p) => `<button type="button" class="preset-chip-btn" data-sim-preset="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>`
    ).join('');

    const labelsHtml = form.labels
      .map(
        (row, idx) => `
        <div style="display:flex;gap:8px;align-items:center;">
          <input class="form-control mono" type="text" value="${escapeHtml(row.k)}" placeholder="label key" data-label-k="${idx}">
          <input class="form-control mono" type="text" value="${escapeHtml(row.v)}" placeholder="label value" data-label-v="${idx}">
          <button type="button" class="icon-btn sm" data-label-del="${idx}" aria-label="删除标签">×</button>
        </div>
      `
      )
      .join('');

    const clientCheckboxes = ['wechat', 'dingtalk', 'feishu']
      .map((c) => {
        const meta = clientMeta(c);
        const checked = form.clients.includes(c);
        const count = Number(channelTargetCounts[c]) || 0;
        const labelText = count > 1 ? `${meta.name} (${count})` : meta.name;
        return `
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;padding:6px 10px;border:1px solid var(--border-color);border-radius:var(--radius-sm);background:var(--bg-subtle);">
            <input type="checkbox" value="${escapeHtml(c)}" data-sim-client="${escapeHtml(c)}" ${checked ? 'checked' : ''}>
            <span class="text-sm">${escapeHtml(labelText)}</span>
          </label>
        `;
      })
      .join('');

    root.innerHTML = `
      <div class="grid-2" style="align-items:start;">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">告警负载编辑器</h2>
            <span class="text-xs text-muted">支持 Dry Run 渲染与真实发送测试</span>
          </div>
          <div class="card-body" style="display:flex;flex-direction:column;gap:14px;">
            <div>
              <div class="form-label mb-3" style="margin-bottom:6px;">快捷场景模板</div>
              <div class="preset-chips" style="margin-top:0;">${presetsHtml}</div>
            </div>

            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="sim-status">告警状态 (status)</label>
                <select id="sim-status" class="form-control">
                  <option value="firing" ${form.status === 'firing' ? 'selected' : ''}>告警中 (firing)</option>
                  <option value="resolved" ${form.status === 'resolved' ? 'selected' : ''}>已恢复 (resolved)</option>
                </select>
              </div>
              <div class="form-group">
                <label class="form-label" for="sim-severity">严重级别 (severity)</label>
                <select id="sim-severity" class="form-control">
                  <option value="emergency" ${form.severity === 'emergency' ? 'selected' : ''}>emergency (P0)</option>
                  <option value="critical" ${form.severity === 'critical' ? 'selected' : ''}>critical (P1)</option>
                  <option value="warning" ${form.severity === 'warning' ? 'selected' : ''}>warning (P2)</option>
                  <option value="info" ${form.severity === 'info' ? 'selected' : ''}>info (P3)</option>
                  <option value="none" ${form.severity === 'none' ? 'selected' : ''}>none</option>
                </select>
              </div>
            </div>

            <div class="grid-2">
              <div class="form-group">
                <label class="form-label" for="sim-alertname">告警名称 (alertname)</label>
                <input id="sim-alertname" class="form-control mono" type="text" value="${escapeHtml(form.alert_name)}">
              </div>
              <div class="form-group">
                <label class="form-label" for="sim-instance">监控实例 (instance)</label>
                <input id="sim-instance" class="form-control mono" type="text" value="${escapeHtml(form.instance)}">
              </div>
            </div>

            <div class="form-group">
              <label class="form-label" for="sim-summary">告警摘要 (summary)</label>
              <input id="sim-summary" class="form-control" type="text" value="${escapeHtml(form.summary)}">
            </div>

            <div class="form-group">
              <label class="form-label" for="sim-desc">详细描述 (description)</label>
              <textarea id="sim-desc" class="form-control" rows="3">${escapeHtml(form.description)}</textarea>
            </div>

            <div class="form-group">
              <div class="form-label">
                <span>自定义标签 (labels)</span>
                <button id="sim-add-label" class="btn btn-ghost btn-xs" type="button">+ 添加标签</button>
              </div>
              <div style="display:flex;flex-direction:column;gap:8px;">
                ${labelsHtml || '<div class="text-xs text-muted">暂无额外标签</div>'}
              </div>
            </div>

            <div class="form-group">
              <div class="form-label">目标推送渠道 (仅真实发送时生效)</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">${clientCheckboxes}</div>
            </div>

            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding-top:4px;">
              <button id="sim-dry-run" class="btn btn-secondary" type="button" ${running ? 'disabled' : ''}>预览渲染 (Dry Run)</button>
              <button id="sim-real-send" class="btn btn-primary" type="button" ${running ? 'disabled' : ''}>真实发送测试</button>
            </div>
          </div>
        </div>

        <div id="sim-result-wrap">${renderResultPanel()}</div>
      </div>
    `;

    bindEvents();
  }

  function bindEvents() {
    root.querySelectorAll('[data-sim-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = PRESETS.find((p) => p.id === btn.dataset.simPreset);
        if (!preset) return;
        form.status = preset.data.status;
        form.alert_name = preset.data.alert_name;
        form.severity = preset.data.severity;
        form.instance = preset.data.instance;
        form.summary = preset.data.summary;
        form.description = preset.data.description;
        form.labels = preset.data.labels.map((x) => ({ ...x }));
        render();
        runSimulate(false);
      });
    });

    root.querySelector('#sim-status')?.addEventListener('change', (e) => {
      form.status = e.target.value;
    });
    root.querySelector('#sim-severity')?.addEventListener('change', (e) => {
      form.severity = e.target.value;
    });
    root.querySelector('#sim-alertname')?.addEventListener('input', (e) => {
      form.alert_name = e.target.value;
    });
    root.querySelector('#sim-instance')?.addEventListener('input', (e) => {
      form.instance = e.target.value;
    });
    root.querySelector('#sim-summary')?.addEventListener('input', (e) => {
      form.summary = e.target.value;
    });
    root.querySelector('#sim-desc')?.addEventListener('input', (e) => {
      form.description = e.target.value;
    });

    root.querySelectorAll('[data-label-k]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.dataset.labelK);
        if (form.labels[idx]) form.labels[idx].k = inp.value;
      });
    });
    root.querySelectorAll('[data-label-v]').forEach((inp) => {
      inp.addEventListener('input', () => {
        const idx = Number(inp.dataset.labelV);
        if (form.labels[idx]) form.labels[idx].v = inp.value;
      });
    });
    root.querySelectorAll('[data-label-del]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const idx = Number(btn.dataset.labelDel);
        form.labels.splice(idx, 1);
        render();
      });
    });
    root.querySelector('#sim-add-label')?.addEventListener('click', () => {
      form.labels.push({ k: '', v: '' });
      render();
    });

    root.querySelectorAll('[data-sim-client]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const c = chk.dataset.simClient;
        const idx = form.clients.indexOf(c);
        if (chk.checked && idx === -1) form.clients.push(c);
        else if (!chk.checked && idx !== -1) form.clients.splice(idx, 1);
      });
    });

    root.querySelector('#sim-dry-run')?.addEventListener('click', () => runSimulate(false));
    root.querySelector('#sim-real-send')?.addEventListener('click', async () => {
      const ok = await ctx.confirm({
        title: '确认真实发送测试告警',
        message: '该操作将实际调用所选渠道的机器人 Webhook 发送测试告警，并在告警记录中生成一条 source=test 记录。确定发送吗？',
        confirmText: '确认发送',
      });
      if (ok) runSimulate(true);
    });

    bindResultEvents();
  }

  function bindResultEvents() {
    root.querySelectorAll('[data-preview-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activePreviewTab = btn.dataset.previewTab;
        const wrap = root.querySelector('#sim-result-wrap');
        if (wrap) {
          wrap.innerHTML = renderResultPanel();
          bindResultEvents();
        }
      });
    });

    root.querySelectorAll('[data-preview-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        previewMode = btn.dataset.previewMode || 'rendered';
        const wrap = root.querySelector('#sim-result-wrap');
        if (wrap) {
          wrap.innerHTML = renderResultPanel();
          bindResultEvents();
        }
      });
    });

    root.querySelector('#sim-copy-preview')?.addEventListener('click', async () => {
      const content = root.querySelector('#sim-preview-raw-store')?.textContent || '';
      const ok = await copyToClipboard(content);
      ctx.toast(ok ? '已复制渲染内容' : '复制失败', ok ? 'success' : 'error');
    });
  }

  async function runSimulate(send) {
    if (!form.alert_name.trim()) {
      ctx.toast('请填写告警名称 (alertname)', 'warning');
      return;
    }
    running = true;
    render();
    try {
      const res = await api.simulate({
        status: form.status,
        alert_name: form.alert_name.trim(),
        severity: form.severity,
        instance: form.instance.trim(),
        summary: form.summary,
        description: form.description,
        labels: buildLabelsMap(),
        send,
        clients: form.clients.slice(),
      });
      if (destroyed) return;
      result = res;
      if (send) {
        const allOk = Array.isArray(res.deliveries) && res.deliveries.length > 0 && res.deliveries.every((d) => d.success);
        ctx.toast(
          res.filter && !res.filter.allowed
            ? '告警已被过滤规则拦截，未外发'
            : allOk
              ? '模拟告警已真实发送并记录'
              : '模拟执行完成，请查看投递回执',
          allOk ? 'success' : 'info'
        );
      }
    } catch (err) {
      if (!destroyed) ctx.toast(`模拟失败: ${err.message}`, 'error');
    } finally {
      running = false;
      if (!destroyed) render();
    }
  }

  // Pre-sync enabled clients & per-channel target counts if available
  api
    .getConfig()
    .then((res) => {
      if (destroyed) return;
      const cfg = res?.config || {};
      const notifiers = cfg.notifiers && typeof cfg.notifiers === 'object' ? cfg.notifiers : {};
      let changed = false;

      ['wechat', 'dingtalk', 'feishu'].forEach((ch) => {
        const entry = notifiers[ch];
        let count = 0;
        if (Array.isArray(entry?.webhooks) && entry.webhooks.length > 0) {
          count = entry.webhooks.filter((w) => {
            if (typeof w === 'string') return isConfiguredWebhookUrl(w);
            return w?.enabled !== false && isConfiguredWebhookUrl(w?.url);
          }).length;
        } else if (isConfiguredWebhookUrl(entry?.webhook_url)) {
          count = 1;
        }
        if (channelTargetCounts[ch] !== count) {
          channelTargetCounts[ch] = count;
          changed = true;
        }
      });

      const enabled = cfg.client;
      if (Array.isArray(enabled) && enabled.length > 0) {
        form.clients = enabled.slice();
        changed = true;
      }
      if (changed) {
        render();
      }
    })
    .catch(() => {});

  render();

  return {
    refresh: () => {},
    destroy: () => {
      destroyed = true;
    },
  };
}

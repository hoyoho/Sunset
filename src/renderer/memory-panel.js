(() => {
  'use strict';

  const TYPE_META = {
    constraint: { label: '红线', full: '红线与约束', cls: 'type-constraint' },
    pitfall: { label: '踩坑', full: '踩坑与避雷', cls: 'type-pitfall' },
    decision: { label: '决策', full: '关键决策', cls: 'type-decision' },
    fact: { label: '事实', full: '环境与事实', cls: 'type-fact' },
    workflow: { label: '流程', full: '流程与经验', cls: 'type-workflow' },
  };

  const TYPE_FILTERS = [
    { id: '', label: '全部类型' },
    { id: 'constraint', label: '红线' },
    { id: 'pitfall', label: '踩坑' },
    { id: 'decision', label: '决策' },
    { id: 'fact', label: '事实' },
    { id: 'workflow', label: '流程' },
  ];

  const STATUS_OPTIONS = [
    { value: 'active', label: '生效中' },
    { value: 'superseded', label: '已取代' },
    { value: 'archived', label: '已归档' },
    { value: 'all', label: '全部状态' },
  ];

  function roleDisplay(role) {
    return !role || role === 'shared' ? '共享' : role;
  }

  function typeBadgeInfo(type) {
    return TYPE_META[type] || { label: type || '其他', full: type || '其他', cls: 'type-other' };
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    return node;
  }

  function init(deps) {
    const container = deps.panelEl;
    if (!container) return;

    const state = {
      query: '',
      role: '',
      type: '',
      status: 'active',
      mode: 'list', // 'list' | 'audit'
      checkpointsOpen: true,
      rolesAvailable: ['shared'],
      entries: [],
      total: 0,
      checkpoints: [],
      audit: null,
      searchTimer: null,
      requestSeq: 0,
    };

    // Build static skeleton once
    container.textContent = '';

    const header = el('div', 'memory-header');
    const searchRow = el('div', 'memory-search-row');
    const searchWrap = el('div', 'memory-search-wrap');
    const searchInput = document.createElement('input');
    searchInput.className = 'memory-search-input';
    searchInput.type = 'text';
    searchInput.placeholder = '检索记忆（多词/中英）…';
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;

    const searchClearBtn = el('button', 'memory-search-clear', '×');
    searchClearBtn.type = 'button';
    searchClearBtn.title = '清空搜索';
    searchClearBtn.hidden = true;
    searchWrap.append(searchInput, searchClearBtn);

    const refreshBtn = el('button', 'memory-icon-btn', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.title = '刷新记忆视图';

    const auditBtn = el('button', 'memory-icon-btn', '体检');
    auditBtn.type = 'button';
    auditBtn.title = '查看重复/陈旧/缺失元数据体检报告';

    searchRow.append(searchWrap, refreshBtn, auditBtn);

    const filterGrid = el('div', 'memory-filter-grid');

    const roleSelect = document.createElement('select');
    roleSelect.className = 'memory-filter-select';
    roleSelect.title = '按角色筛选';
    roleSelect.setAttribute('aria-label', '角色筛选');

    const typeSelect = document.createElement('select');
    typeSelect.className = 'memory-filter-select';
    typeSelect.title = '按类型筛选';
    typeSelect.setAttribute('aria-label', '类型筛选');
    for (const item of TYPE_FILTERS) {
      const option = document.createElement('option');
      option.value = item.id;
      option.textContent = item.label;
      typeSelect.append(option);
    }

    const statusSelect = document.createElement('select');
    statusSelect.className = 'memory-filter-select';
    statusSelect.title = '按状态筛选';
    statusSelect.setAttribute('aria-label', '状态筛选');
    for (const opt of STATUS_OPTIONS) {
      const option = document.createElement('option');
      option.value = opt.value;
      option.textContent = opt.label;
      statusSelect.append(option);
    }

    filterGrid.append(roleSelect, typeSelect, statusSelect);

    const activeFiltersBar = el('div', 'memory-active-filters');
    activeFiltersBar.hidden = true;
    const activeFiltersText = el('span', 'memory-active-filters-text');
    const resetFiltersBtn = el('button', 'memory-reset-btn', '重置');
    resetFiltersBtn.type = 'button';
    resetFiltersBtn.title = '恢复默认筛选条件';
    activeFiltersBar.append(activeFiltersText, resetFiltersBtn);

    header.append(searchRow, filterGrid, activeFiltersBar);

    const body = el('div', 'memory-body');
    container.append(header, body);

    function renderRoleSelect() {
      const roles = [''].concat(state.rolesAvailable || []);
      roleSelect.replaceChildren();
      for (const r of roles) {
        const option = document.createElement('option');
        option.value = r;
        option.textContent = r === '' ? '全部角色' : roleDisplay(r);
        roleSelect.append(option);
      }
      if (!roles.includes(state.role)) {
        state.role = '';
      }
      roleSelect.value = state.role;
      roleSelect.classList.toggle('is-filtered', Boolean(state.role));
    }

    function syncFilterControls() {
      renderRoleSelect();
      typeSelect.value = state.type;
      typeSelect.classList.toggle('is-filtered', Boolean(state.type));
      statusSelect.value = state.status;
      statusSelect.classList.toggle('is-filtered', state.status !== 'active');
      searchClearBtn.hidden = !state.query;

      const activeParts = [];
      if (state.role) activeParts.push(`角色:${roleDisplay(state.role)}`);
      if (state.type) {
        const found = TYPE_FILTERS.find((item) => item.id === state.type);
        activeParts.push(`类型:${found ? found.label : state.type}`);
      }
      if (state.status !== 'active') {
        const found = STATUS_OPTIONS.find((item) => item.value === state.status);
        activeParts.push(`状态:${found ? found.label : state.status}`);
      }

      activeFiltersBar.hidden = activeParts.length === 0;
      activeFiltersText.textContent =
        activeParts.length > 0 ? `筛选：${activeParts.join(' · ')}` : '';
    }

    function updateAuditButton() {
      const summary = state.audit?.summary;
      const issues = summary
        ? (summary.duplicatePairCount || 0) +
          (summary.incompleteCount || 0) +
          (summary.sourceMissingCount || 0)
        : 0;
      auditBtn.classList.toggle('active', state.mode === 'audit');
      auditBtn.textContent = issues > 0 ? `体检(${issues})` : '体检';
    }

    function renderEmpty(text) {
      body.textContent = '';
      body.append(el('div', 'memory-empty', text));
    }

    function openEntryDocument(category, documentName) {
      if (!category || !documentName) return;
      deps.openMemoryDocument?.(category, documentName);
    }

    function renderCheckpointsSection() {
      const section = el('div', 'memory-section');
      const secHeader = el('button', 'memory-section-toggle');
      secHeader.type = 'button';
      const filteredCps = state.role
        ? state.checkpoints.filter((cp) => cp.role === state.role)
        : state.checkpoints;
      secHeader.textContent = `${state.checkpointsOpen ? '▾' : '▸'} 工作现场 Checkpoint (${filteredCps.length})`;
      secHeader.addEventListener('click', () => {
        state.checkpointsOpen = !state.checkpointsOpen;
        renderBody();
      });
      section.append(secHeader);

      if (!state.checkpointsOpen) return section;

      if (filteredCps.length === 0) {
        section.append(el('div', 'memory-muted-note', '暂无活跃工作现场'));
        return section;
      }

      const list = el('div', 'memory-checkpoint-list');
      for (const cp of filteredCps) {
        const card = el('div', 'memory-checkpoint-card');
        const top = el('div', 'memory-card-top');
        const left = el('div', 'memory-badges');
        left.append(el('span', 'memory-badge role-badge', roleDisplay(cp.role)));
        left.append(el('span', 'memory-badge task-badge', cp.taskKey || 'default'));

        const clearBtn = el('button', 'memory-mini-btn danger', '清除');
        clearBtn.type = 'button';
        clearBtn.title = '清除该工作现场';
        clearBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          const roleLabel = `${roleDisplay(cp.role)} / ${cp.taskKey || 'default'}`;
          const confirmed = window.SunsetConfirmModal?.confirm
            ? await window.SunsetConfirmModal.confirm({
                title: '清除工作现场',
                message: `确定要清除「${roleLabel}」的 Checkpoint 吗？`,
                detail: cp.goal ? `目标：${cp.goal}` : '',
              })
            : window.confirm(`确定要清除「${roleLabel}」的 Checkpoint 吗？`);
          if (!confirmed) return;
          try {
            await window.sunset.memorySaveCheckpoint({
              role: cp.role,
              taskKey: cp.taskKey,
              clear: true,
            });
            deps.showToast?.(`已清除 ${roleLabel} 的工作现场`);
            refresh();
          } catch (error) {
            deps.showToast?.(`清除失败：${deps.errorText?.(error) || error.message}`);
          }
        });

        top.append(left, clearBtn);
        card.append(top);

        if (cp.goal) card.append(el('div', 'memory-cp-line', `目标：${cp.goal}`));
        if (cp.completed) card.append(el('div', 'memory-cp-line', `已完成：${cp.completed}`));
        if (cp.currentState) card.append(el('div', 'memory-cp-line', `状态：${cp.currentState}`));
        if (cp.nextSteps) card.append(el('div', 'memory-cp-line', `下一步：${cp.nextSteps}`));
        if (cp.blockers) card.append(el('div', 'memory-cp-line blocker', `阻塞：${cp.blockers}`));
        if (cp.openFiles) card.append(el('div', 'memory-cp-line', `关注文件：${cp.openFiles}`));
        if (cp.archiveRef) {
          const archiveRow = el('div', 'memory-cp-archive-row');
          const archiveBtn = el(
            'button',
            'memory-cp-archive-link',
            `会话归档：${cp.archiveRef}`
          );
          archiveBtn.type = 'button';
          archiveBtn.title = `点击打开：${cp.archiveRef}`;
          archiveBtn.addEventListener('click', (event) => {
            event.stopPropagation();
            const normalized = String(cp.archiveRef)
              .replace(/\\/g, '/')
              .replace(/^\/+|\/+$/g, '');
            const splitIdx = normalized.lastIndexOf('/');
            if (splitIdx <= 0) return;
            openEntryDocument(
              normalized.slice(0, splitIdx),
              normalized.slice(splitIdx + 1)
            );
          });
          archiveRow.append(archiveBtn);
          card.append(archiveRow);
        }
        if (cp.updatedAt) card.append(el('div', 'memory-card-foot', cp.updatedAt));
        list.append(card);
      }

      section.append(list);
      return section;
    }

    function renderEntriesSection() {
      const section = el('div', 'memory-section');
      section.append(
        el(
          'div',
          'memory-section-label',
          `记忆条目 (${state.entries.length}${state.total > state.entries.length ? `/${state.total}` : ''})`
        )
      );

      if (state.entries.length === 0) {
        section.append(el('div', 'memory-muted-note', '当前筛选条件下没有记忆条目'));
        return section;
      }

      const list = el('div', 'memory-entry-list');
      for (const entry of state.entries) {
        const card = el(
          'div',
          `memory-entry-card${entry.status !== 'active' ? ' is-inactive' : ''}`
        );
        card.title = `点击打开：${entry.category}/${entry.document}`;
        card.addEventListener('click', () => {
          openEntryDocument(entry.category, entry.document);
        });

        const top = el('div', 'memory-card-top');
        const badges = el('div', 'memory-badges');
        const typeInfo = typeBadgeInfo(entry.type);
        badges.append(el('span', `memory-badge ${typeInfo.cls}`, typeInfo.label));
        badges.append(el('span', 'memory-badge role-badge', roleDisplay(entry.role)));
        if (entry.matchMode === 'semantic') {
          badges.append(el('span', 'memory-badge type-decision', '语义召回'));
        }
        if (entry.status && entry.status !== 'active') {
          const statusCls =
            entry.status === 'superseded' ? 'status-superseded' : 'status-archived';
          badges.append(
            el(
              'span',
              `memory-badge status-badge ${statusCls}`,
              entry.status === 'superseded' ? '已取代' : '已归档'
            )
          );
        }

        const actions = el('div', 'memory-card-actions');
        if (entry.hitCount > 0) {
          actions.append(el('span', 'memory-hit-count', `×${entry.hitCount}`));
        }
        const pinBtn = el(
          'button',
          `memory-pin-btn${entry.pinned ? ' pinned' : ''}`,
          entry.pinned ? '★' : '☆'
        );
        pinBtn.type = 'button';
        pinBtn.title = entry.pinned ? '取消置顶' : '置顶为核心红线';
        pinBtn.addEventListener('click', async (event) => {
          event.stopPropagation();
          try {
            await window.sunset.memorySave({
              category: entry.category,
              document: entry.document,
              entryId: entry.id,
              expectHash: entry.hash,
              pinned: !entry.pinned,
            });
            deps.showToast?.(entry.pinned ? '已取消置顶' : '已置顶为常驻红线');
            refresh();
          } catch (error) {
            deps.showToast?.(`更新失败：${deps.errorText?.(error) || error.message}`);
          }
        });
        actions.append(pinBtn);

        top.append(badges, actions);
        card.append(top);
        card.append(el('div', 'memory-entry-title', entry.title));

        if (entry.preview) {
          card.append(el('div', 'memory-entry-preview', entry.preview));
        }

        const foot = el('div', 'memory-card-foot');
        const parts = [];
        if (entry.scope) parts.push(`@${entry.scope}`);
        if (entry.source) parts.push(`来源:${entry.source}`);
        if (entry.supersededBy) parts.push(`被 ${entry.supersededBy} 取代`);
        parts.push(entry.document);
        if (Array.isArray(entry.tags) && entry.tags.length > 0) {
          parts.push(`#${entry.tags.slice(0, 3).join(' #')}`);
        }
        foot.textContent = parts.join(' · ');
        card.append(foot);

        list.append(card);
      }

      section.append(list);
      return section;
    }

    function renderAuditView() {
      body.textContent = '';
      if (!state.audit) {
        body.append(el('div', 'memory-empty', '暂无体检数据'));
        return;
      }

      const {
        summary,
        possibleDuplicates,
        staleEntries,
        incompleteMetadata,
        sourceMissing = [],
        supersededEntries,
      } = state.audit;

      const statsGrid = el('div', 'memory-audit-grid');
      const cards = [
        { label: '总条目', value: summary.total },
        { label: '置顶', value: summary.pinned },
        { label: '疑似重复', value: summary.duplicatePairCount, warn: summary.duplicatePairCount > 0 },
        { label: '证据失效', value: summary.sourceMissingCount || 0, warn: (summary.sourceMissingCount || 0) > 0 },
        { label: '未命中', value: summary.staleCount },
        { label: '缺元数据', value: summary.incompleteCount, warn: summary.incompleteCount > 0 },
      ];
      for (const c of cards) {
        const box = el('div', `memory-stat-box${c.warn ? ' warn' : ''}`);
        box.append(el('div', 'memory-stat-num', c.value));
        box.append(el('div', 'memory-stat-label', c.label));
        statsGrid.append(box);
      }
      body.append(statsGrid);

      // Duplicate pairs
      const dupSec = el('div', 'memory-section');
      dupSec.append(el('div', 'memory-section-label', `疑似重复条目 (${possibleDuplicates.length})`));
      if (possibleDuplicates.length === 0) {
        dupSec.append(el('div', 'memory-muted-note', '未发现近似重复条目'));
      } else {
        for (const pair of possibleDuplicates) {
          const card = el('div', 'memory-audit-card');
          card.append(
            el(
              'div',
              'memory-audit-head',
              `相似度 ${Math.round(pair.score * 100)}% · ${pair.sameRole ? '同角色' : '跨角色'}`
            )
          );
          for (const side of [pair.a, pair.b]) {
            const link = el(
              'button',
              'memory-audit-link',
              `[${roleDisplay(side.role)}] ${side.title}`
            );
            link.type = 'button';
            link.addEventListener('click', () => openEntryDocument(side.category, side.document));
            card.append(link);
          }
          dupSec.append(card);
        }
      }
      body.append(dupSec);

      // Source evidence missing
      const srcSec = el('div', 'memory-section');
      srcSec.append(el('div', 'memory-section-label', `证据来源失效 (${sourceMissing.length})`));
      if (sourceMissing.length === 0) {
        srcSec.append(el('div', 'memory-muted-note', '未发现失效的代码/文档证据路径'));
      } else {
        for (const item of sourceMissing.slice(0, 15)) {
          const link = el(
            'button',
            'memory-audit-link',
            `[${roleDisplay(item.role)}] ${item.title}（缺失：${item.missingPaths.join(', ')}）`
          );
          link.type = 'button';
          link.addEventListener('click', () => openEntryDocument(item.category, item.document));
          srcSec.append(link);
        }
      }
      body.append(srcSec);

      // Incomplete metadata
      const incSec = el('div', 'memory-section');
      incSec.append(el('div', 'memory-section-label', `缺少元数据 (${incompleteMetadata.length})`));
      if (incompleteMetadata.length === 0) {
        incSec.append(el('div', 'memory-muted-note', '所有生效条目元数据完整'));
      } else {
        for (const item of incompleteMetadata.slice(0, 15)) {
          const link = el(
            'button',
            'memory-audit-link',
            `[${roleDisplay(item.role)}] ${item.title}（缺 ${item.missing.join('/')}）`
          );
          link.type = 'button';
          link.addEventListener('click', () => openEntryDocument(item.category, item.document));
          incSec.append(link);
        }
      }
      body.append(incSec);

      // Stale entries
      const staleSec = el('div', 'memory-section');
      staleSec.append(el('div', 'memory-section-label', `长期未命中 (${staleEntries.length})`));
      if (staleEntries.length === 0) {
        staleSec.append(el('div', 'memory-muted-note', '无陈旧未命中条目'));
      } else {
        for (const item of staleEntries.slice(0, 15)) {
          const reasonLabel = item.reason === 'never_used' ? '从未命中' : '超期未用';
          const link = el(
            'button',
            'memory-audit-link',
            `[${roleDisplay(item.role)}] ${item.title}（${reasonLabel}）`
          );
          link.type = 'button';
          link.addEventListener('click', () => openEntryDocument(item.category, item.document));
          staleSec.append(link);
        }
      }
      body.append(staleSec);

      if (supersededEntries.length > 0) {
        const supSec = el('div', 'memory-section');
        supSec.append(el('div', 'memory-section-label', `已取代历史 (${supersededEntries.length})`));
        for (const item of supersededEntries.slice(0, 10)) {
          supSec.append(
            el(
              'div',
              'memory-muted-note',
              `[${roleDisplay(item.role)}] ${item.title} → ${item.supersededBy || '未关联'}`
            )
          );
        }
        body.append(supSec);
      }
    }

    function renderBody() {
      syncFilterControls();
      updateAuditButton();

      if (!deps.getRootDirectory?.()) {
        renderEmpty('请先打开工程目录');
        return;
      }

      if (state.mode === 'audit') {
        renderAuditView();
        return;
      }

      body.textContent = '';
      body.append(renderCheckpointsSection());
      body.append(renderEntriesSection());
    }

    async function refresh() {
      const rootDir = deps.getRootDirectory?.();
      if (!rootDir || !window.sunset?.memorySearch) {
        state.entries = [];
        state.checkpoints = [];
        state.audit = null;
        renderBody();
        return;
      }

      const seq = ++state.requestSeq;
      try {
        const searchArgs = {
          query: state.query,
          status: state.status,
          limit: 60,
        };
        if (state.role) {
          searchArgs.roles = [state.role];
        }
        if (state.type) {
          searchArgs.type = state.type;
        }
        const cpArgs = state.role
          ? { all: true, role: state.role, limit: 30 }
          : { all: true, limit: 30 };

        const [searchRes, cpRes, auditRes] = await Promise.all([
          window.sunset.memorySearch(searchArgs),
          window.sunset.memoryCheckpoints(cpArgs),
          state.mode === 'audit'
            ? window.sunset.memoryAudit(state.role ? { role: state.role } : {})
            : Promise.resolve(state.audit),
        ]);

        if (seq !== state.requestSeq) return;

        state.rolesAvailable = searchRes.rolesAvailable || ['shared'];
        if (state.role && !state.rolesAvailable.includes(state.role)) {
          state.role = '';
          await refresh();
          return;
        }
        state.entries = searchRes.entries || [];
        state.total = searchRes.total || 0;
        state.checkpoints = cpRes.checkpoints || [];
        if (state.mode === 'audit') {
          state.audit = auditRes || null;
        } else {
          state.audit = null;
        }
        renderBody();
      } catch (error) {
        if (seq !== state.requestSeq) return;
        renderEmpty(`加载记忆失败：${deps.errorText?.(error) || error.message}`);
      }
    }

    searchInput.addEventListener('input', () => {
      state.query = searchInput.value;
      searchClearBtn.hidden = !state.query;
      if (state.searchTimer) clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        state.searchTimer = null;
        refresh();
      }, 180);
    });

    searchClearBtn.addEventListener('click', () => {
      if (state.searchTimer) {
        clearTimeout(state.searchTimer);
        state.searchTimer = null;
      }
      state.query = '';
      searchInput.value = '';
      searchClearBtn.hidden = true;
      searchInput.focus();
      refresh();
    });

    roleSelect.addEventListener('change', () => {
      state.role = roleSelect.value;
      refresh();
    });

    typeSelect.addEventListener('change', () => {
      state.type = typeSelect.value;
      refresh();
    });

    statusSelect.addEventListener('change', () => {
      state.status = statusSelect.value;
      refresh();
    });

    resetFiltersBtn.addEventListener('click', () => {
      if (state.searchTimer) {
        clearTimeout(state.searchTimer);
        state.searchTimer = null;
      }
      state.query = '';
      searchInput.value = '';
      searchClearBtn.hidden = true;
      state.role = '';
      state.type = '';
      state.status = 'active';
      refresh();
    });

    refreshBtn.addEventListener('click', () => refresh());
    auditBtn.addEventListener('click', () => {
      state.mode = state.mode === 'audit' ? 'list' : 'audit';
      if (state.mode === 'audit') {
        refresh();
      } else {
        renderBody();
      }
    });

    renderBody();

    return {
      refresh,
      reset() {
        if (state.searchTimer) {
          clearTimeout(state.searchTimer);
          state.searchTimer = null;
        }
        state.requestSeq += 1;
        state.query = '';
        state.role = '';
        state.type = '';
        state.status = 'active';
        state.mode = 'list';
        state.rolesAvailable = ['shared'];
        state.entries = [];
        state.total = 0;
        state.checkpoints = [];
        state.audit = null;
        if (searchInput) searchInput.value = '';
        if (auditBtn) auditBtn.textContent = '体检';
        renderBody();
      },
      refreshIfVisible() {
        if (!container.hidden) refresh();
      },
    };
  }

  let instance = null;
  window.SunsetMemoryPanel = {
    init(deps) {
      instance = init(deps);
      return instance;
    },
    refresh() {
      return instance?.refresh();
    },
    reset() {
      return instance?.reset();
    },
    refreshIfVisible() {
      return instance?.refreshIfVisible();
    },
  };
})();

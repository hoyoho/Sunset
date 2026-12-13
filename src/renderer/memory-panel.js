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
    { id: '', label: '全部' },
    { id: 'constraint', label: '红线' },
    { id: 'pitfall', label: '踩坑' },
    { id: 'decision', label: '决策' },
    { id: 'fact', label: '事实' },
    { id: 'workflow', label: '流程' },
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
      loading: false,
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
    const searchInput = document.createElement('input');
    searchInput.className = 'memory-search-input';
    searchInput.type = 'text';
    searchInput.placeholder = '检索记忆（多词/中英）…';
    searchInput.autocomplete = 'off';
    searchInput.spellcheck = false;

    const refreshBtn = el('button', 'memory-icon-btn', '刷新');
    refreshBtn.type = 'button';
    refreshBtn.title = '刷新记忆视图';

    const auditBtn = el('button', 'memory-icon-btn', '体检');
    auditBtn.type = 'button';
    auditBtn.title = '查看重复/陈旧/缺失元数据体检报告';

    searchRow.append(searchInput, refreshBtn, auditBtn);

    const roleBar = el('div', 'memory-pill-bar');
    const filterRow = el('div', 'memory-filter-row');
    const typeBar = el('div', 'memory-pill-bar memory-type-bar');
    const statusSelect = document.createElement('select');
    statusSelect.className = 'memory-status-select';
    for (const opt of [
      { value: 'active', label: '生效中' },
      { value: 'all', label: '全部状态' },
      { value: 'superseded', label: '已取代' },
      { value: 'archived', label: '已归档' },
    ]) {
      const option = document.createElement('option');
      option.value = opt.value;
      option.textContent = opt.label;
      statusSelect.append(option);
    }

    filterRow.append(typeBar, statusSelect);
    header.append(searchRow, roleBar, filterRow);

    const body = el('div', 'memory-body');
    container.append(header, body);

    function renderRolePills() {
      roleBar.textContent = '';
      const roles = [''].concat(state.rolesAvailable || []);
      for (const r of roles) {
        const btn = el(
          'button',
          `memory-pill${state.role === r ? ' active' : ''}`,
          r === '' ? '全部角色' : roleDisplay(r)
        );
        btn.type = 'button';
        btn.addEventListener('click', () => {
          state.role = r;
          refresh();
        });
        roleBar.append(btn);
      }
    }

    function renderTypePills() {
      typeBar.textContent = '';
      for (const item of TYPE_FILTERS) {
        const btn = el(
          'button',
          `memory-pill${state.type === item.id ? ' active' : ''}`,
          item.label
        );
        btn.type = 'button';
        btn.addEventListener('click', () => {
          state.type = item.id;
          refresh();
        });
        typeBar.append(btn);
      }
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
          try {
            await window.sunset.memorySaveCheckpoint({
              role: cp.role,
              taskKey: cp.taskKey,
              clear: true,
            });
            deps.showToast?.(`已清除 ${roleDisplay(cp.role)} / ${cp.taskKey} 的工作现场`);
            refresh();
          } catch (error) {
            deps.showToast?.(`清除失败：${deps.errorText?.(error) || error.message}`);
          }
        });

        top.append(left, clearBtn);
        card.append(top);

        if (cp.goal) card.append(el('div', 'memory-cp-line', `目标：${cp.goal}`));
        if (cp.currentState) card.append(el('div', 'memory-cp-line', `状态：${cp.currentState}`));
        if (cp.nextSteps) card.append(el('div', 'memory-cp-line', `下一步：${cp.nextSteps}`));
        if (cp.blockers) card.append(el('div', 'memory-cp-line blocker', `阻塞：${cp.blockers}`));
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
          badges.append(
            el('span', 'memory-badge status-badge', entry.status === 'superseded' ? '已取代' : '已归档')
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
          const link = el(
            'button',
            'memory-audit-link',
            `[${roleDisplay(item.role)}] ${item.title}`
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
      renderRolePills();
      renderTypePills();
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
      state.loading = true;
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

        const [searchRes, cpRes, auditRes] = await Promise.all([
          window.sunset.memorySearch(searchArgs),
          window.sunset.memoryCheckpoints({ all: true, limit: 30 }),
          window.sunset.memoryAudit(state.role ? { role: state.role } : {}),
        ]);

        if (seq !== state.requestSeq) return;

        state.rolesAvailable = searchRes.rolesAvailable || ['shared'];
        state.entries = searchRes.entries || [];
        state.total = searchRes.total || 0;
        state.checkpoints = cpRes.checkpoints || [];
        state.audit = auditRes || null;
        renderBody();
      } catch (error) {
        if (seq !== state.requestSeq) return;
        renderEmpty(`加载记忆失败：${deps.errorText?.(error) || error.message}`);
      } finally {
        if (seq === state.requestSeq) state.loading = false;
      }
    }

    searchInput.addEventListener('input', () => {
      state.query = searchInput.value;
      if (state.searchTimer) clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        state.searchTimer = null;
        refresh();
      }, 180);
    });

    statusSelect.addEventListener('change', () => {
      state.status = statusSelect.value;
      refresh();
    });

    refreshBtn.addEventListener('click', () => refresh());
    auditBtn.addEventListener('click', () => {
      state.mode = state.mode === 'audit' ? 'list' : 'audit';
      renderBody();
    });

    renderBody();

    return {
      refresh,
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
    refreshIfVisible() {
      return instance?.refreshIfVisible();
    },
  };
})();

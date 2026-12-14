const STRICT_ID_PREFIXES = new Set([
  'SR',
  'AR',
  'TC',
  'BUG',
  'CHANGE',
  'ISSUE',
]);

const REF_PATTERN = /\b(SR|AR|TC|BUG|CHANGE|ISSUE|IR|RR|AC)-\d+\b/gi;

const REF_FIELDS_BY_TYPE = {
  'system-requirement': ['source', 'trace'],
  'allocated-requirement': ['parentSr', 'designTrace', 'dependency'],
  'test-case': ['source'],
  'commit-record': ['requirement', 'bug', 'testCases', 'trace'],
};

const UPSTREAM_REF_FIELDS_BY_TYPE = {
  'system-requirement': ['source'],
  'allocated-requirement': ['parentSr', 'designTrace', 'dependency'],
  'test-case': ['source'],
  'commit-record': ['requirement', 'bug', 'testCases', 'trace'],
};

const DOWNSTREAM_REF_FIELDS_BY_TYPE = {
  'system-requirement': ['trace'],
};

function extractFieldsRefs(record, fieldKeys) {
  const fields = record.fields || {};
  const keys = fieldKeys || Object.keys(fields);
  const selfId = String(record.id || '').trim().toUpperCase();
  const refs = new Set();

  for (const key of keys) {
    const value = fields[key];
    if (typeof value !== 'string' || !value) continue;
    for (const match of value.matchAll(REF_PATTERN)) {
      const target = match[0].toUpperCase();
      if (target !== selfId) refs.add(target);
    }
  }

  return [...refs];
}

function extractReferences(record) {
  return extractFieldsRefs(record, REF_FIELDS_BY_TYPE[record.typeId]);
}

function extractUpstreamReferences(record) {
  return extractFieldsRefs(record, UPSTREAM_REF_FIELDS_BY_TYPE[record.typeId]);
}

function extractDownstreamReferences(record) {
  const keys = DOWNSTREAM_REF_FIELDS_BY_TYPE[record.typeId];
  return keys ? extractFieldsRefs(record, keys) : [];
}

function summarizeRecord(record) {
  return {
    id: record.id,
    typeId: record.typeId,
    category: record.category,
    document: record.document,
    version: record.version,
    title: record.title,
    line: record.line,
  };
}

function prefixOf(id) {
  const index = String(id || '').indexOf('-');
  return index > 0 ? String(id).slice(0, index).toUpperCase() : '';
}

function analyzeTraceability(records, options = {}) {
  const byId = new Map();
  const nodes = [];
  const duplicates = [];
  const byType = {};

  for (const raw of Array.isArray(records) ? records : []) {
    const id = String(raw?.id ?? '').trim().toUpperCase();
    if (!id) continue;
    if (byId.has(id)) {
      duplicates.push(summarizeRecord({ ...raw, id }));
      continue;
    }

    const node = {
      ...raw,
      id,
      refs: extractReferences({ ...raw, id }),
      upstreamRefs: extractUpstreamReferences({ ...raw, id }),
      downstreamRefs: extractDownstreamReferences({ ...raw, id }),
    };
    byId.set(id, node);
    nodes.push(node);
    byType[node.typeId] = (byType[node.typeId] || 0) + 1;
  }

  const referencedBy = new Map();
  const addChildEdge = (parentId, childId) => {
    if (!referencedBy.has(parentId)) referencedBy.set(parentId, []);
    const list = referencedBy.get(parentId);
    if (!list.includes(childId)) list.push(childId);
  };
  for (const node of nodes) {
    for (const targetId of node.upstreamRefs) {
      addChildEdge(targetId, node.id);
    }
    for (const childId of node.downstreamRefs) {
      addChildEdge(node.id, childId);
    }
  }

  if (options.entryId !== undefined && options.entryId !== null) {
    const queryId = String(options.entryId).trim().toUpperCase();
    if (!queryId) {
      throw new Error('entryId 不能为空');
    }
    const root = byId.get(queryId);
    if (!root) {
      throw Object.assign(new Error(`条目不存在：${options.entryId}`), {
        code: 'ENTRY_NOT_FOUND',
        recovery: { tool: 'check_traceability' },
      });
    }

    const upstream = root.refs.map((targetId) => {
      const target = byId.get(targetId);
      return target ? summarizeRecord(target) : { id: targetId, external: true };
    });

    const downstream = [];
    const visited = new Set([root.id]);
    const queue = (referencedBy.get(root.id) || []).map((id) => ({
      id,
      depth: 1,
    }));

    while (queue.length > 0) {
      const { id, depth } = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);

      const node = byId.get(id);
      if (!node) continue;
      downstream.push({ depth, ...summarizeRecord(node) });

      for (const nextId of referencedBy.get(id) || []) {
        if (!visited.has(nextId)) {
          queue.push({ id: nextId, depth: depth + 1 });
        }
      }
    }

    return {
      entry: summarizeRecord(root),
      upstream,
      downstream,
    };
  }

  const brokenReferences = [];
  for (const node of nodes) {
    for (const targetId of [...node.refs, ...node.downstreamRefs]) {
      if (!byId.has(targetId) && STRICT_ID_PREFIXES.has(prefixOf(targetId))) {
        brokenReferences.push({
          sourceId: node.id,
          sourceTypeId: node.typeId,
          category: node.category,
          document: node.document,
          line: node.line,
          targetId,
        });
      }
    }
  }

  const srNodes = nodes.filter(
    (node) => node.typeId === 'system-requirement'
  );
  const arNodes = nodes.filter(
    (node) => node.typeId === 'allocated-requirement'
  );
  const tcNodes = nodes.filter((node) => node.typeId === 'test-case');

  const srWithoutAr = [];
  const srWithoutTc = [];
  let srWithAr = 0;
  let srWithTc = 0;

  for (const sr of srNodes) {
    const childIds = referencedBy.get(sr.id) || [];
    const childArIds = childIds.filter(
      (id) => byId.get(id)?.typeId === 'allocated-requirement'
    );

    if (childArIds.length > 0) {
      srWithAr += 1;
    } else {
      srWithoutAr.push(summarizeRecord(sr));
    }

    const directTc = childIds.some(
      (id) => byId.get(id)?.typeId === 'test-case'
    );
    const indirectTc = childArIds.some((arId) =>
      (referencedBy.get(arId) || []).some(
        (id) => byId.get(id)?.typeId === 'test-case'
      )
    );

    if (directTc || indirectTc) {
      srWithTc += 1;
    } else {
      srWithoutTc.push(summarizeRecord(sr));
    }
  }

  return {
    summary: {
      totalEntries: nodes.length,
      byType,
      srTotal: srNodes.length,
      srWithAr,
      srWithTc,
      arTotal: arNodes.length,
      tcTotal: tcNodes.length,
      brokenReferenceCount: brokenReferences.length,
      duplicateCount: duplicates.length,
    },
    orphans: {
      srWithoutAr,
      srWithoutTc,
    },
    brokenReferences,
    ...(duplicates.length > 0 ? { duplicates } : {}),
  };
}

module.exports = { analyzeTraceability };

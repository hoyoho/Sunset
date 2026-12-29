'use strict';

const core = require('./fts-core');
const memoryFts = require('./memory-fts');
const sessionFts = require('./session-fts');

module.exports = {
  // Core schema, tokenizer & query builders
  FTS_SCHEMA_VERSION: core.FTS_SCHEMA_VERSION,
  ensureFtsSchema: core.ensureFtsSchema,
  expandCodeIdentifiers: core.expandCodeIdentifiers,
  buildFtsQueries: core.buildFtsQueries,
  buildSafeFtsQuery: core.buildSafeFtsQuery,
  optimizeFtsTable: core.optimizeFtsTable,

  // Memory FTS5 index, path-triggered recall & dirty-write counters
  CONSOLIDATION_DIRTY_THRESHOLD: memoryFts.CONSOLIDATION_DIRTY_THRESHOLD,
  reconcileMemoryIndex: memoryFts.reconcileMemoryIndex,
  searchMemoryFts: memoryFts.searchMemoryFts,
  findPathTriggeredMemories: memoryFts.findPathTriggeredMemories,
  incrementMemoryDirty: memoryFts.incrementMemoryDirty,
  getMemoryDirtyStats: memoryFts.getMemoryDirtyStats,
  resetMemoryDirty: memoryFts.resetMemoryDirty,

  // Session summary & cross-session FTS5 index
  SESSION_HISTORY_CATEGORY: sessionFts.SESSION_HISTORY_CATEGORY,
  SESSION_CHUNK_LINES: sessionFts.SESSION_CHUNK_LINES,
  parseSessionTranscriptLines: sessionFts.parseSessionTranscriptLines,
  indexSessionTranscript: sessionFts.indexSessionTranscript,
  appendSessionTranscriptIndex: sessionFts.appendSessionTranscriptIndex,
  reconcileSessionIndex: sessionFts.reconcileSessionIndex,
  buildMatchSnippet: sessionFts.buildMatchSnippet,
  searchSessionsFts: sessionFts.searchSessionsFts,
};

export const ARCHIVED_OUTPUT_MARKER = "SUNSET_ARCHIVED_OUTPUT:";
export const FOLDED_TURN_MARKER = "SUNSET_FOLDED_TURN:";
export const MAX_ARCHIVED_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_ARCHIVED_ASSET_NAMES_CACHE = 2000;

export const MAX_RETAINED_REPLACE_BYTES = 1_400_000;
export const MAX_ARCHIVE_BATCH_BYTES = 1_800_000;
export const MAX_SINGLE_FULL_LINE_BYTES = 1_600_000;
export const COMPACT_CONTENT_MAX_CHARS = 3000;
export const COMPACT_HEAD_CHARS = 1200;
export const COMPACT_TAIL_CHARS = 800;
export const COMPACT_ARG_MAX_CHARS = 1200;
export const COMPACT_THINKING_MAX_CHARS = 800;

export interface ToolCallDescriptor {
  name: string;
  tools?: string[];
}

export interface ToolTextHandle {
  text: string;
  getRaw: () => string;
  setText: (nextText: string) => void;
  label: string;
}

export interface ExtractedToolCall {
  id?: string;
  name: string;
  tools?: string[];
  args?: unknown;
}

export interface ExtractedToolResult {
  tool_call_id?: string;
  name: string;
  tools?: string[];
  content: string;
}

export interface ArchivedTurnEntry {
  role: string;
  baseSig: string;
  lineNo: number;
  compactLine: string;
  fullLine: string;
}

export interface ArchiveAttachmentMeta {
  type: "image";
  mime: string;
  asset?: string;
  url?: string;
  bytes?: number;
  skipped?: "oversized" | "unsupported";
}

export interface ArchivedAssetItem {
  name: string;
  mimeType: string;
  dataBase64: string;
  bytes: number;
}

export interface ArchiveState {
  epoch: number;
  nextStepIndex: number;
  committedEpochs: ArchivedTurnEntry[][];
  committedCount: number;
  currentEpochTurns: ArchivedTurnEntry[];
  toolCallLabels: Map<string, ToolCallDescriptor>;
  archivedAssetNames: Set<string>;
  retainedBytes: number;
  canReplace: boolean;
  diskBaselineSynced: boolean;
}

export interface ArchiveCollectResult {
  compactChunk: string;
  fullChunk: string;
  markdownChunk: string;
  newTurns: number;
  mode: "append" | "replace";
  rewound: boolean;
  rewoundCompactions: number;
  epoch: number;
  messageLines: Map<unknown, number>;
  assetsToSave: ArchivedAssetItem[];
}

export interface PrunedOutputItem {
  docName: string;
  title: string;
  content: string;
}

export interface BriefEntryLike {
  id?: string;
  role?: string;
  type?: string;
  title?: string;
  content?: string;
  scope?: string;
  pinned?: boolean;
}

export interface BriefCheckpointLike {
  role?: string;
  taskKey?: string;
  goal?: string;
  completed?: string;
  currentState?: string;
  nextSteps?: string;
  blockers?: string;
  openFiles?: string;
  archiveRef?: string;
  updatedAt?: string;
}

export interface BriefSpecLike {
  category?: string;
  document?: string;
}

export interface BriefConsolidationLike {
  dirtyWrites?: number;
  threshold?: number;
  recommended?: boolean;
  lastConsolidatedAt?: string;
}

export interface ContextBriefLike {
  role?: string;
  checkpoint?: BriefCheckpointLike | null;
  constraints?: BriefEntryLike[];
  pitfalls?: BriefEntryLike[];
  relevant?: BriefEntryLike[];
  availableSpecs?: BriefSpecLike[];
  consolidation?: BriefConsolidationLike;
}

import fs from 'node:fs';
import path from 'node:path';
import { isUntitledSessionTitle } from '../agy/session-title.mjs';
import { normalizeAgyCommands } from '../agy/event-translator.mjs';

const EXT_MIME_MAP = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
  ['.svg', 'image/svg+xml'],
  ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain'],
  ['.md', 'text/plain'],
  ['.json', 'application/json'],
]);

function inferFileMime(uri, name, explicitMime) {
  if (typeof explicitMime === 'string' && explicitMime.trim()) {
    return explicitMime.split(';')[0].trim();
  }
  if (typeof uri === 'string' && uri.startsWith('data:')) {
    const comma = uri.indexOf(',');
    if (comma > 5) {
      const first = uri.slice(5, comma).split(';')[0].trim();
      if (first.includes('/')) return first;
    }
  }
  const candidate = String(name || uri || '').split('?')[0].split('#')[0];
  const ext = path.extname(candidate).toLowerCase();
  return EXT_MIME_MAP.get(ext) || 'application/octet-stream';
}

/**
 * Normalize prompt/user `files` entries so OpenChamber's message decoder (`bx(file)`)
 * always sees a valid `source` (`{ type: 'uri', uri }` or `{ type: 'inline' }`) and `mime`.
 * @param {any[] | undefined} files
 */
export function normalizePromptFiles(files) {
  if (!Array.isArray(files)) return undefined;
  return files
    .filter((f) => f && typeof f === 'object')
    .map((file) => {
      const uri = typeof file.uri === 'string' && file.uri
        ? file.uri
        : typeof file.url === 'string' && file.url
          ? file.url
          : file.source?.type === 'uri' && typeof file.source.uri === 'string'
            ? file.source.uri
            : undefined;
      const mime = inferFileMime(uri, file.name || file.filename, file.mime || file.mimeType);
      const hasValidSource =
        (file.source?.type === 'uri' && typeof file.source.uri === 'string')
        || (file.source?.type === 'inline' && typeof file.data === 'string');
      const source = hasValidSource
        ? file.source
        : uri
          ? { type: 'uri', uri }
          : { type: 'inline' };
      return {
        ...file,
        ...(uri ? { uri } : {}),
        ...(file.name || file.filename ? { name: file.name || file.filename } : {}),
        mime,
        source,
      };
    });
}

function normalizeStoredMessage(msg) {
  if (!msg || typeof msg !== 'object') return msg;
  if (msg.type === 'user' && Array.isArray(msg.files) && msg.files.length > 0) {
    return { ...msg, files: normalizePromptFiles(msg.files) };
  }
  return msg;
}

export function encodeMessageCursor(id, order, direction) {
  return Buffer.from(JSON.stringify({ id, order, direction }), 'utf8').toString('base64url');
}

export function decodeMessageCursor(rawCursor) {
  if (typeof rawCursor !== 'string' || !rawCursor.trim()) return null;
  try {
    const normalized = rawCursor.trim().replace(/-/g, '+').replace(/_/g, '/');
    const padLen = (4 - (normalized.length % 4)) % 4;
    const json = JSON.parse(Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8'));
    if (!json || typeof json !== 'object') return null;
    if (typeof json.id !== 'string' || !json.id) return null;
    if (json.order !== 'asc' && json.order !== 'desc') return null;
    if (json.direction !== 'next' && json.direction !== 'previous') return null;
    return { id: json.id, order: json.order, direction: json.direction };
  } catch {
    return null;
  }
}

/**
 * Persistent store for `agy-cli` session bindings, model overrides, and messages.
 * One JSON file per session under `<dataDir>/sessions/` with atomic temp-file writes.
 */
export class RouterStore {
  /**
   * @param {string} dataDir
   */
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.sessionsDir = path.join(dataDir, 'sessions');
    this.agyCommandsPath = path.join(dataDir, 'agy-commands.json');
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    /** @type {Map<string, any>} */
    this.cache = new Map();
    /** @type {Set<string>} */
    this.childIds = new Set();
    /** @type {Array<{ name: string, description?: string, input?: any }>} */
    this.agyCommands = this._loadAgyCommands();
    try {
      for (const name of fs.readdirSync(this.sessionsDir)) {
        if (name.startsWith('agy_sub_') && name.endsWith('.json')) {
          this.childIds.add(name.slice(0, -5));
        }
      }
    } catch {
      // Ignore scan errors on fresh directories
    }
  }

  /** @param {string} sessionID */
  _filePath(sessionID) {
    const safe = String(sessionID).replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.sessionsDir, `${safe}.json`);
  }

  /** @param {string} sessionID */
  getSession(sessionID) {
    if (this.cache.has(sessionID)) return this.cache.get(sessionID);
    const file = this._filePath(sessionID);
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      this.cache.set(sessionID, parsed);
      return parsed;
    } catch {
      return null;
    }
  }

  /** @param {string} sessionID */
  _ensureSession(sessionID) {
    const existing = this.getSession(sessionID);
    if (existing) return existing;
    const created = {
      sessionID,
      isChild: false,
      parentID: null,
      projectID: null,
      title: null,
      autoTitleState: null,
      agent: null,
      directory: null,
      activeModel: null,
      agyConversationId: null,
      pendingSynthetic: [],
      pendingHandoverContext: null,
      needsUpstreamSync: false,
      syncedUpstreamMsgIds: [],
      syncedAgyMsgIds: [],
      stagedRevertTarget: null,
      sessionTokens: null,
      lastAgyResultUsage: null,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.cache.set(sessionID, created);
    return created;
  }

  /** @param {string} sessionID */
  _save(sessionID) {
    const state = this.cache.get(sessionID);
    if (!state) return;
    state.updatedAt = Date.now();
    const target = this._filePath(sessionID);
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  }

  /**
   * @param {string} sessionID
   * @param {string | null | undefined} directory
   */
  setSessionDirectory(sessionID, directory) {
    if (!directory) return;
    const s = this._ensureSession(sessionID);
    if (s.directory === directory) return;
    s.directory = directory;
    this._save(sessionID);
  }

  /**
   * @param {string} sessionID
   * @param {{ providerID: string, id: string, variant?: string } | null} model
   */
  setSessionModel(sessionID, model) {
    const s = this._ensureSession(sessionID);
    s.activeModel = model ? { ...model } : null;
    this._save(sessionID);
  }

  /**
   * @param {string} sessionID
   * @param {string | null | undefined} agent
   */
  setSessionAgent(sessionID, agent) {
    const s = this._ensureSession(sessionID);
    const trimmed = typeof agent === 'string' && agent.trim() ? agent.trim() : null;
    if (s.agent === trimmed) return;
    s.agent = trimmed;
    this._save(sessionID);
  }

  /**
   * @param {string} sessionID
   * @param {string} conversationId
   */
  setAgyConversationId(sessionID, conversationId) {
    if (!conversationId) return;
    const s = this._ensureSession(sessionID);
    if (s.agyConversationId === conversationId) return;
    s.agyConversationId = conversationId;
    this._save(sessionID);
  }

  /**
   * @param {string} sessionID
   * @param {any} msg
   */
  upsertMessage(sessionID, msg) {
    const s = this._ensureSession(sessionID);
    const idx = s.messages.findIndex((m) => m.id === msg.id);
    if (idx >= 0) {
      s.messages[idx] = msg;
    } else {
      s.messages.push(msg);
    }
    this._save(sessionID);
  }

  /**
   * @param {string} sessionID
   * @param {string} messageID
   * @param {number} created
   */
  updateMessageTimestamp(sessionID, messageID, created) {
    if (!messageID || typeof created !== 'number' || !Number.isFinite(created)) return false;
    const s = this.getSession(sessionID);
    if (!s || !Array.isArray(s.messages)) return false;
    const target = s.messages.find((m) => m?.id === messageID);
    if (!target) return false;
    target.time = { ...(target.time || {}), created };
    this._save(sessionID);
    return true;
  }

  /**
   * @param {string} sessionID
   * @param {string} messageID
   */
  deleteMessage(sessionID, messageID) {
    const s = this.getSession(sessionID);
    if (!s || !Array.isArray(s.messages)) return false;
    const next = s.messages.filter((m) => m?.id !== messageID);
    if (next.length === s.messages.length) return false;
    s.messages = next;
    this._save(sessionID);
    return true;
  }

  /** @param {string} sessionID */
  getMessages(sessionID) {
    const s = this.getSession(sessionID);
    return s && Array.isArray(s.messages) ? s.messages.map(normalizeStoredMessage) : [];
  }

  /**
   * Queue non-resuming synthetic context (`resume: false`) to prepend to the next `agy-cli` prompt.
   * @param {string} sessionID
   * @param {string} text
   */
  queuePendingSynthetic(sessionID, text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return;
    const s = this._ensureSession(sessionID);
    if (!Array.isArray(s.pendingSynthetic)) s.pendingSynthetic = [];
    s.pendingSynthetic.push(trimmed);
    this._save(sessionID);
  }

  /**
   * Consume and clear any queued non-resuming synthetic context for `sessionID`.
   * @param {string} sessionID
   * @returns {string[]}
   */
  consumePendingSynthetic(sessionID) {
    const s = this.getSession(sessionID);
    if (!s || !Array.isArray(s.pendingSynthetic) || s.pendingSynthetic.length === 0) {
      return [];
    }
    const items = [...s.pendingSynthetic];
    s.pendingSynthetic = [];
    this._save(sessionID);
    return items;
  }

  /** @param {string} sessionID @param {boolean} flag */
  setNeedsUpstreamSync(sessionID, flag) {
    const s = this._ensureSession(sessionID);
    const next = Boolean(flag);
    if (Boolean(s.needsUpstreamSync) === next) return;
    s.needsUpstreamSync = next;
    this._save(sessionID);
  }

  /** @param {string} sessionID */
  getSyncedUpstreamMessageIdSet(sessionID) {
    const s = this.getSession(sessionID);
    return new Set(Array.isArray(s?.syncedUpstreamMsgIds) ? s.syncedUpstreamMsgIds : []);
  }

  /** @param {string} sessionID @param {string[]} msgIds */
  markUpstreamMessagesSynced(sessionID, msgIds) {
    const ids = (Array.isArray(msgIds) ? msgIds : []).filter((id) => typeof id === 'string' && id);
    if (ids.length === 0 && !this.getSession(sessionID)?.needsUpstreamSync) return;
    const s = this._ensureSession(sessionID);
    const set = new Set(Array.isArray(s.syncedUpstreamMsgIds) ? s.syncedUpstreamMsgIds : []);
    for (const id of ids) set.add(id);
    s.syncedUpstreamMsgIds = [...set];
    s.needsUpstreamSync = false;
    this._save(sessionID);
  }

  /** @param {string} sessionID */
  getUnsyncedAgyMessages(sessionID) {
    const s = this.getSession(sessionID);
    if (!s || !Array.isArray(s.messages) || s.messages.length === 0) return [];
    const synced = new Set(Array.isArray(s.syncedAgyMsgIds) ? s.syncedAgyMsgIds : []);
    return s.messages.map(normalizeStoredMessage).filter((m) => m?.id && !synced.has(m.id));
  }

  /** @param {string} sessionID @param {string[]} msgIds */
  markAgyMessagesSynced(sessionID, msgIds) {
    const ids = (Array.isArray(msgIds) ? msgIds : []).filter((id) => typeof id === 'string' && id);
    if (ids.length === 0) return;
    const s = this._ensureSession(sessionID);
    const set = new Set(Array.isArray(s.syncedAgyMsgIds) ? s.syncedAgyMsgIds : []);
    for (const id of ids) set.add(id);
    s.syncedAgyMsgIds = [...set];
    this._save(sessionID);
  }

  /** @param {string} sessionID @param {string | null} text */
  setPendingHandoverContext(sessionID, text) {
    const s = this._ensureSession(sessionID);
    const trimmed = typeof text === 'string' && text.trim() ? text.trim() : null;
    if ((s.pendingHandoverContext || null) === trimmed) return;
    s.pendingHandoverContext = trimmed;
    this._save(sessionID);
  }

  /** @param {string} sessionID */
  consumePendingHandoverContext(sessionID) {
    const s = this.getSession(sessionID);
    if (!s || !s.pendingHandoverContext) return null;
    const text = s.pendingHandoverContext;
    s.pendingHandoverContext = null;
    this._save(sessionID);
    return text;
  }

  /** @param {string} sessionID @param {string | null} messageID */
  setStagedRevertTarget(sessionID, messageID) {
    const s = this._ensureSession(sessionID);
    const next = typeof messageID === 'string' && messageID.trim() ? messageID.trim() : null;
    if ((s.stagedRevertTarget || null) === next) return;
    s.stagedRevertTarget = next;
    this._save(sessionID);
  }

  /** @param {string} sessionID */
  getStagedRevertTarget(sessionID) {
    return this.getSession(sessionID)?.stagedRevertTarget || null;
  }

  /**
   * Copy routing state and message prefix from `sourceSessionID` into a newly forked `targetSessionID`.
   * Leaves `agyConversationId` unset on the fork so the new session opens an independent ACP thread
   * seeded with `handoverContext`.
   * @param {string} sourceSessionID
   * @param {string} targetSessionID
   * @param {{ beforeMessageID?: string | null, handoverContext?: string | null, syncedUpstreamMsgIds?: string[] }} [options]
   */
  forkSessionState(sourceSessionID, targetSessionID, options = {}) {
    const src = this.getSession(sourceSessionID);
    if (!src || !targetSessionID) return;
    const dst = this._ensureSession(targetSessionID);
    dst.directory = src.directory || dst.directory;
    dst.projectID = src.projectID || dst.projectID;
    dst.agent = src.agent || dst.agent;
    dst.activeModel = src.activeModel ? { ...src.activeModel } : null;
    dst.agyConversationId = null;

    const beforeId = typeof options.beforeMessageID === 'string' && options.beforeMessageID.trim()
      ? options.beforeMessageID.trim()
      : null;
    const srcMessages = Array.isArray(src.messages) ? src.messages : [];
    let cutoffIdx = srcMessages.length;
    if (beforeId) {
      const idx = srcMessages.findIndex((m) => m?.id === beforeId);
      if (idx >= 0) cutoffIdx = idx;
    }
    dst.messages = srcMessages.slice(0, cutoffIdx).map((m) => structuredClone(m));
    dst.syncedAgyMsgIds = dst.messages.map((m) => m?.id).filter(Boolean);
    if (Array.isArray(options.syncedUpstreamMsgIds)) {
      dst.syncedUpstreamMsgIds = [...new Set(options.syncedUpstreamMsgIds)];
    }
    if (typeof options.handoverContext === 'string' && options.handoverContext.trim()) {
      dst.pendingHandoverContext = options.handoverContext.trim();
    }
    this._save(targetSessionID);
  }

  /**
   * Truncate local `agy-cli` messages from `targetMessageID` onwards after a committed revert.
   * Resets `agyConversationId` when any `agy` turn is removed so the next turn starts cleanly synced.
   * @param {string} sessionID
   * @param {string | null | undefined} targetMessageID
   * @returns {{ removedAgyTurns: boolean }}
   */
  truncateMessagesFrom(sessionID, targetMessageID) {
    const s = this.getSession(sessionID);
    if (!s) return { removedAgyTurns: false };
    s.stagedRevertTarget = null;
    const target = typeof targetMessageID === 'string' ? targetMessageID.trim() : '';
    const prevList = Array.isArray(s.messages) ? s.messages : [];
    let nextList = prevList;
    if (target) {
      const idx = prevList.findIndex((m) => m?.id === target);
      if (idx >= 0) {
        nextList = prevList.slice(0, idx);
      }
    }
    const removedAgyTurns = nextList.length !== prevList.length;
    if (removedAgyTurns) {
      s.messages = nextList;
      s.syncedUpstreamMsgIds = [];
      s.syncedAgyMsgIds = nextList.map((m) => m?.id).filter(Boolean);
      s.agyConversationId = null;
      s.needsUpstreamSync = true;
    }
    this._save(sessionID);
    return { removedAgyTurns };
  }

  /**
   * Cache upstream `projectID` / `directory` / `title` for a parent session so virtual child
   * sessions inherit accurate admission fields.
   * @param {any} sessionInfo
   */
  cacheSessionMetadata(sessionInfo) {
    if (!sessionInfo || typeof sessionInfo !== 'object' || !sessionInfo.id) return;
    if (String(sessionInfo.id).startsWith('agy_sub_')) return;
    const s = this.getSession(sessionInfo.id);
    if (!s) return;
    let changed = false;
    if (sessionInfo.projectID && s.projectID !== sessionInfo.projectID) {
      s.projectID = sessionInfo.projectID;
      changed = true;
    }
    const dir = sessionInfo.location?.directory ?? sessionInfo.directory;
    if (dir && !s.directory) {
      s.directory = dir;
      changed = true;
    }
    if (typeof sessionInfo.agent === 'string' && sessionInfo.agent.trim() && !s.agent) {
      s.agent = sessionInfo.agent.trim();
      changed = true;
    }
    if (typeof sessionInfo.title === 'string' && !isUntitledSessionTitle(sessionInfo.title)) {
      const trimmed = sessionInfo.title.trim();
      if (s.title !== trimmed || s.autoTitleState !== 'done') {
        s.title = trimmed;
        s.autoTitleState = 'done';
        changed = true;
      }
    }
    if (changed) this._save(sessionInfo.id);
  }

  /** @param {string} sessionID @param {string} title */
  setSessionTitle(sessionID, title) {
    const trimmed = String(title ?? '').trim();
    if (!trimmed) return;
    const s = this._ensureSession(sessionID);
    s.title = trimmed;
    s.autoTitleState = isUntitledSessionTitle(trimmed) ? null : 'done';
    this._save(sessionID);
  }

  /** @param {string} sessionID @param {'pending'|'done'|null} state */
  markAutoTitleState(sessionID, state) {
    const s = this._ensureSession(sessionID);
    s.autoTitleState = state;
    this._save(sessionID);
  }

  /** @param {string} sessionID */
  needsAutoTitle(sessionID) {
    const s = this.getSession(sessionID);
    if (!s || s.isChild) return false;
    if (s.autoTitleState === 'pending' || s.autoTitleState === 'done') return false;
    return isUntitledSessionTitle(s.title);
  }

  /**
   * Create or replace a virtual child session record for an `agy` subagent.
   * @param {{
   *   sessionID: string,
   *   parentID: string,
   *   projectID?: string | null,
   *   directory?: string | null,
   *   title?: string,
   *   agent?: string,
   *   model?: { providerID: string, id: string },
   *   agyConversationId?: string | null,
   *   createdAt?: number,
   * }} child
   */
  createChildSession(child) {
    const now = child.createdAt ?? Date.now();
    const record = {
      sessionID: child.sessionID,
      isChild: true,
      parentID: child.parentID,
      projectID: child.projectID || 'project_default',
      directory: child.directory || null,
      title: child.title || child.agent || 'Subagent',
      agent: child.agent || 'subagent',
      model: child.model || null,
      agyConversationId: child.agyConversationId || null,
      parentConversationId: child.parentConversationId || null,
      transcriptPath: child.transcriptPath || null,
      lastSyncedLineCount: child.lastSyncedLineCount ?? 0,
      busy: true,
      outcome: null,
      sessionTokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      messages: [],
      createdAt: now,
      updatedAt: now,
      idleAt: null,
    };
    this.cache.set(child.sessionID, record);
    this.childIds.add(child.sessionID);
    this._save(child.sessionID);
    return record;
  }

  /** @param {string} childSessionID */
  getChildSessionRecord(childSessionID) {
    const s = this.getSession(childSessionID);
    return s?.isChild ? s : null;
  }

  /** @param {string} childSessionID */
  updateChildSession(childSessionID, patch) {
    const s = this.getSession(childSessionID);
    if (!s || !s.isChild) return null;
    if (patch.busy !== undefined) s.busy = patch.busy;
    if (patch.outcome !== undefined) s.outcome = patch.outcome;
    if (patch.tokens !== undefined) s.sessionTokens = patch.tokens;
    if (patch.model !== undefined) s.model = patch.model;
    if (patch.title !== undefined) s.title = patch.title;
    if (patch.transcriptPath !== undefined) s.transcriptPath = patch.transcriptPath;
    if (patch.parentConversationId !== undefined) s.parentConversationId = patch.parentConversationId;
    if (patch.lastSyncedLineCount !== undefined) s.lastSyncedLineCount = patch.lastSyncedLineCount;
    if (patch.time?.updated !== undefined) s.updatedAt = patch.time.updated;
    if (patch.time?.idle !== undefined) s.idleAt = patch.time.idle;
    this._save(childSessionID);
    return s;
  }

  /** @param {string} childSessionID @param {any[]} messages */
  replaceChildMessages(childSessionID, messages) {
    const s = this.getSession(childSessionID);
    if (!s || !s.isChild) return;
    s.messages = Array.isArray(messages) ? messages : [];
    this._save(childSessionID);
  }

  /** @param {string} childSessionID */
  getChildSessionInfo(childSessionID) {
    const s = this.getSession(childSessionID);
    if (!s || !s.isChild) return null;
    return {
      id: s.sessionID,
      parentID: s.parentID,
      projectID: s.projectID || 'project_default',
      directory: s.directory || '',
      location: { directory: s.directory || '' },
      title: s.title || s.agent || 'Subagent',
      agent: s.agent || 'subagent',
      ...(s.model ? { model: s.model } : {}),
      cost: 0,
      tokens: s.sessionTokens || { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      ...(s.outcome ? { outcome: s.outcome } : {}),
      time: {
        created: s.createdAt || s.updatedAt || Date.now(),
        updated: s.updatedAt || Date.now(),
        ...(!s.busy && s.idleAt ? { idle: s.idleAt } : {}),
      },
    };
  }

  /** @param {{ directory?: string | null }} [opts] */
  listChildSessions(opts = {}) {
    const filterDir = opts.directory ? String(opts.directory).trim().toLowerCase() : null;
    const out = [];
    for (const cid of this.childIds) {
      const info = this.getChildSessionInfo(cid);
      if (!info) continue;
      if (filterDir && String(info.directory || '').trim().toLowerCase() !== filterDir) continue;
      out.push(info);
    }
    return out;
  }

  /** @param {string} sessionID */
  deleteSession(sessionID) {
    this.cache.delete(sessionID);
    this.childIds.delete(sessionID);
    try {
      fs.unlinkSync(this._filePath(sessionID));
    } catch {
      // Ignore missing files
    }
    for (const cid of [...this.childIds]) {
      const c = this.getSession(cid);
      if (c?.parentID === sessionID) {
        this.deleteSession(cid);
      }
    }
  }

  /**
   * Persist cumulative session token totals and last `agy` `result.usage` baseline.
   * @param {string} sessionID
   * @param {{ sessionTokens?: any, lastResultUsage?: any }} usage
   */
  recordTurnUsage(sessionID, usage) {
    if (!usage || typeof usage !== 'object') return;
    const s = this._ensureSession(sessionID);
    if (usage.sessionTokens) {
      s.sessionTokens = usage.sessionTokens;
    }
    if (usage.lastResultUsage) {
      s.lastAgyResultUsage = usage.lastResultUsage;
    }
    this._save(sessionID);
  }

  /**
   * Overlay `agy-cli` model and cumulative usage onto an OpenCode Session.Info record when active.
   * @param {any} sessionInfo
   */
  overlaySessionInfo(sessionInfo) {
    if (!sessionInfo || typeof sessionInfo !== 'object' || !sessionInfo.id) return sessionInfo;
    const s = this.getSession(sessionInfo.id);
    if (!s) return sessionInfo;
    const next = { ...sessionInfo };
    if (s.title && isUntitledSessionTitle(next.title)) {
      next.title = s.title;
    }
    if (s.activeModel) {
      next.model = s.activeModel;
    }
    if (s.agent) {
      next.agent = s.agent;
    }
    if (s.sessionTokens) {
      next.tokens = s.sessionTokens;
    }
    if (typeof s.updatedAt === 'number' && next.time && typeof next.time.updated === 'number') {
      if (s.updatedAt > next.time.updated) {
        next.time = { ...next.time, updated: s.updatedAt };
      }
    }
    return next;
  }

  /**
   * Merge upstream OpenCode messages with locally persisted `agy-cli` messages
   * (plus an optional in-flight live assistant snapshot).
   * @param {any[]} upstreamMessages
   * @param {string} sessionID
   * @param {{ order?: string, type?: string, limit?: number, extraMessages?: any[] }} [query]
   */
  mergeMessages(upstreamMessages, sessionID, query = {}) {
    const local = this.getMessages(sessionID);
    const extras = Array.isArray(query.extraMessages) ? query.extraMessages.filter(Boolean) : [];
    if (local.length === 0 && extras.length === 0) return upstreamMessages;

    const byId = new Map();
    for (const msg of upstreamMessages || []) {
      if (!msg?.id) continue;
      if (query.type && msg.type !== query.type) continue;
      byId.set(msg.id, msg);
    }
    for (const msg of [...local, ...extras]) {
      if (!msg?.id) continue;
      if (query.type && msg.type !== query.type) continue;
      byId.set(msg.id, msg);
    }

    const desc = query.order === 'desc';
    const merged = [...byId.values()];
    merged.sort((a, b) => {
      const ta = a?.time?.created ?? 0;
      const tb = b?.time?.created ?? 0;
      if (ta !== tb) return desc ? tb - ta : ta - tb;
      const cmp = String(a.id).localeCompare(String(b.id));
      return desc ? -cmp : cmp;
    });

    if (typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0 && merged.length > query.limit) {
      return merged.slice(0, query.limit);
    }
    return merged;
  }

  /**
   * Merge and cursor-paginate upstream + local messages using OpenCode 2.x semantics
   * (`order` defaults to `'desc'` when neither `order` nor `cursor` is specified).
   * @param {any[]} upstreamMessages
   * @param {string} sessionID
   * @param {{ order?: string, cursor?: string, type?: string, limit?: number, extraMessages?: any[] }} [query]
   * @returns {{ data: any[], cursor: { previous?: string | null, next?: string | null }, invalidCursor?: boolean }}
   */
  paginateMessages(upstreamMessages, sessionID, query = {}) {
    let decodedCursor = null;
    if (query.cursor !== undefined && query.cursor !== null && query.cursor !== '') {
      decodedCursor = decodeMessageCursor(query.cursor);
      if (!decodedCursor) {
        return { data: [], cursor: { previous: null, next: null }, invalidCursor: true };
      }
    }

    const effectiveOrder = decodedCursor
      ? decodedCursor.order
      : query.order === 'asc'
        ? 'asc'
        : 'desc';

    const merged = this.mergeMessages(upstreamMessages, sessionID, {
      order: effectiveOrder,
      type: query.type,
      extraMessages: query.extraMessages,
    });

    const limit = typeof query.limit === 'number' && Number.isFinite(query.limit) && query.limit > 0
      ? Math.floor(query.limit)
      : null;

    let start = 0;
    let end = merged.length;
    if (decodedCursor) {
      const idx = merged.findIndex((m) => m?.id === decodedCursor.id);
      if (idx < 0) {
        return { data: [], cursor: { previous: null, next: null } };
      }
      if (decodedCursor.direction === 'next') {
        start = idx + 1;
        end = limit ? Math.min(merged.length, start + limit) : merged.length;
      } else {
        end = idx;
        start = limit ? Math.max(0, end - limit) : 0;
      }
    } else if (limit) {
      end = Math.min(merged.length, limit);
    }

    const slice = merged.slice(start, end);
    if (slice.length === 0) {
      return { data: [], cursor: { previous: null, next: null } };
    }

    const cursor = {};
    if (start > 0 && slice[0]?.id) {
      cursor.previous = encodeMessageCursor(slice[0].id, effectiveOrder, 'previous');
    }
    if (end < merged.length && slice[slice.length - 1]?.id) {
      cursor.next = encodeMessageCursor(slice[slice.length - 1].id, effectiveOrder, 'next');
    }
    return { data: slice, cursor };
  }

  _loadAgyCommands() {
    if (!fs.existsSync(this.agyCommandsPath)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.agyCommandsPath, 'utf8'));
      return normalizeAgyCommands(raw);
    } catch {
      return [];
    }
  }

  /** @returns {Array<{ name: string, description?: string, input?: any }>} */
  getAgyCommands() {
    return this.agyCommands.map((cmd) => ({ ...cmd }));
  }

  /**
   * Persist cached `agy-cli` slash commands atomically so `/` autocomplete works before any worker spawns.
   * @param {any[]} commands
   * @returns {Array<{ name: string, description?: string, input?: any }>}
   */
  setAgyCommands(commands) {
    const normalized = normalizeAgyCommands(commands);
    if (normalized.length === 0) return this.getAgyCommands();
    this.agyCommands = normalized;
    try {
      const tmp = `${this.agyCommandsPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), 'utf8');
      fs.renameSync(tmp, this.agyCommandsPath);
    } catch {
      // Ignore persistence errors; in-memory cache stays valid
    }
    return this.getAgyCommands();
  }
}

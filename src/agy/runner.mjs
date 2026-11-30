import fs from 'node:fs';
import path from 'node:path';
import { resolveAgyBinary } from '../core/config.mjs';
import { buildSessionGuidancePrefix, loadOpenChamberToolContract } from '../bridge/openchamber.mjs';
import { unwrapAgyFastToolInvocation } from './fast-plugin.mjs';
import { loadMagpieAgyEnv } from './magpie-env.mjs';
import { AGY_PROVIDER_ID, modelSupportsImageInput, resolveRealAgyModelId } from './models.mjs';
import {
  AgyAcpClient,
  buildDefaultPermissionAllowResult,
  buildDefaultPermissionRejectResult,
} from './acp-client.mjs';
import {
  AgyTurnTranslator,
  isTransientAgyAuthErrorText,
  normalizeAgyCommands,
  normalizeUsageBuckets,
} from './event-translator.mjs';
import {
  AgySubagentWatcher,
  buildSubagentCompletionSynthetic,
  extractCreatedSubagentJson,
  fileUriToPath,
  isAgyChildSessionID,
  readTranscriptLines,
  resolveBrainTranscriptPath,
  resolveChildTranscriptPath,
  syncChildSessionFromTranscript,
  toChildSessionID,
} from './subagent-bridge.mjs';
import {
  buildAutoTitlePrompt,
  extractTitleCandidate,
  isUntitledSessionTitle,
  resolveTitleModelConfig,
} from './session-title.mjs';

const DEFAULT_WORKER_IDLE_MS = 15 * 60_000;
const DEFAULT_WORKER_MAX_AGE_MS = 45 * 60_000;
const DEFAULT_MAX_AUTH_RETRIES = 1;
const DEFAULT_AUTH_RETRY_DELAY_MS = 350;
const CONTINUATION_PROMPT_AFTER_401 = 'Continue from where you left off.';
const CANCEL_FORCE_KILL_DELAY_MS = 3_000;
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const PLAN_MODE_DIRECTIVE =
  '[Mode: Plan — Read-only planning mode is active. Inspect and analyze only; do NOT edit, create, or delete files or execute state-changing commands. Present your plan or ask clarifying questions.]';
const PLAN_BLOCKED_TOOL_KINDS = new Set(['edit', 'delete', 'move', 'execute']);
const PLAN_BLOCKED_TOOL_RE = /\b(write_file|write_to_file|edit_file|replace_file_content|multi_replace_file_content|delete_file|run_command|execute_command|shell|bash|write|edit)\b/i;

function isPlanAgent(agent) {
  return String(agent || '').trim().toLowerCase() === 'plan';
}

export function isPlanBlockedPermissionRequest(params) {
  const toolCall = params?.toolCall;
  if (!toolCall || typeof toolCall !== 'object') return false;
  const agyFast = unwrapAgyFastToolInvocation(
    toolCall.name || toolCall.toolName,
    toolCall.rawInput || toolCall.args,
  );
  if (agyFast.isAgyFast) {
    return Boolean(agyFast.mutating);
  }
  const kind = String(toolCall.kind || '').trim().toLowerCase();
  if (PLAN_BLOCKED_TOOL_KINDS.has(kind)) return true;
  const label = `${toolCall.name || ''} ${toolCall.title || ''} ${toolCall.toolCallId || ''}`;
  return PLAN_BLOCKED_TOOL_RE.test(label);
}
const IMAGE_EXT_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
  ['.bmp', 'image/bmp'],
  ['.avif', 'image/avif'],
  ['.heic', 'image/heic'],
  ['.heif', 'image/heif'],
]);

function inferImageMimeFromPathOrName(nameOrUri, explicitMime) {
  const mime = String(explicitMime || '').split(';')[0].trim().toLowerCase();
  if (mime.startsWith('image/')) return mime;
  const clean = String(nameOrUri || '').split('?')[0].split('#')[0];
  const ext = path.extname(clean).toLowerCase();
  return IMAGE_EXT_MIME.get(ext) || null;
}

function parseDataImageUri(uri, fallbackName, explicitMime) {
  if (typeof uri !== 'string' || !uri.startsWith('data:')) return null;
  const commaIdx = uri.indexOf(',');
  if (commaIdx < 0) return null;
  const meta = uri.slice(5, commaIdx);
  const body = uri.slice(commaIdx + 1);
  const parts = meta.split(';').map((p) => p.trim().toLowerCase());
  const isBase64 = parts.includes('base64');
  const declaredMime = parts[0] && parts[0].includes('/') ? parts[0] : '';
  const mimeType = inferImageMimeFromPathOrName(fallbackName, declaredMime || explicitMime);
  if (!mimeType) return null;

  const data = isBase64 ? body : Buffer.from(decodeURIComponent(body), 'utf8').toString('base64');
  if (!data) return null;
  return { mimeType, data };
}

function tryReadLocalImageFile(uriOrPath, fallbackName, explicitMime) {
  const localPath = fileUriToPath(uriOrPath);
  if (!localPath) return null;
  const mimeType = inferImageMimeFromPathOrName(localPath, explicitMime)
    || inferImageMimeFromPathOrName(fallbackName, explicitMime);
  if (!mimeType) return null;
  try {
    if (!fs.existsSync(localPath)) return null;
    const data = fs.readFileSync(localPath).toString('base64');
    if (!data) return null;
    return { mimeType, data };
  } catch {
    return null;
  }
}

function extractCheckpointSummary(content) {
  const raw = String(content || '').trim();
  if (!raw) return '';
  const match = raw.match(/<summary>([\s\S]*?)<\/summary>/i);
  return (match ? match[1] : raw).trim();
}

function splitConcreteModelAndEffort(realModelID, explicitVariant) {
  const id = String(realModelID || '').trim();
  const match = id.match(EFFORT_SUFFIX_RE);
  if (match) {
    return {
      concreteId: id,
      baseModelId: match[1],
      effort: explicitVariant || match[2],
    };
  }
  return {
    concreteId: id,
    baseModelId: id,
    effort: explicitVariant || null,
  };
}

/**
 * Manages persistent warm `agy acp` workers per session
 * to eliminate cold-start latency, preserve prompt cache hits, and support native multimodal inputs.
 */
export class AgyRunner {
  /**
   * @param {{
   *   store: import('../gateway/store.mjs').RouterStore,
   *   sseHub: import('../gateway/sse-hub.mjs').SseHub,
   *   env?: NodeJS.ProcessEnv,
   *   renameSessionTitle?: (params: { sessionID: string, title: string, directory?: string | null, signal?: AbortSignal }) => Promise<void>,
   * }} options
   */
  constructor(options) {
    this.store = options.store;
    this.sseHub = options.sseHub;
    this.env = options.env || process.env;
    this.renameSessionTitle = options.renameSessionTitle || null;
    const rawIdle = Number.parseInt(this.env.AGY_ROUTER_WORKER_IDLE_MS || '', 10);
    this.workerIdleMs = Number.isFinite(rawIdle) && rawIdle >= 0 ? rawIdle : DEFAULT_WORKER_IDLE_MS;
    const rawMaxAge = Number.parseInt(this.env.AGY_ROUTER_WORKER_MAX_AGE_MS || '', 10);
    this.workerMaxAgeMs = Number.isFinite(rawMaxAge) && rawMaxAge >= 0 ? rawMaxAge : DEFAULT_WORKER_MAX_AGE_MS;
    const rawAuthRetries = Number.parseInt(this.env.AGY_ROUTER_MAX_AUTH_RETRIES || '', 10);
    this.maxAuthRetries = Number.isFinite(rawAuthRetries) && rawAuthRetries >= 0
      ? rawAuthRetries
      : DEFAULT_MAX_AUTH_RETRIES;
    const rawAuthRetryDelay = Number.parseInt(this.env.AGY_ROUTER_AUTH_RETRY_DELAY_MS || '', 10);
    this.authRetryDelayMs = Number.isFinite(rawAuthRetryDelay) && rawAuthRetryDelay >= 0
      ? rawAuthRetryDelay
      : DEFAULT_AUTH_RETRY_DELAY_MS;
    this.useWarmWorker = this.env.AGY_ROUTER_WARM_WORKER !== '0';

    /**
     * @type {Map<string, {
     *   client: AgyAcpClient,
     *   acpSessionId: string,
     *   cwd: string,
     *   createdAt?: number,
     *   appliedModelKey: string | null,
     *   busy: boolean,
     *   exited: boolean,
     *   interrupted: boolean,
     *   steered: boolean,
     *   hadFirstTurn: boolean,
     *   idleTimer: NodeJS.Timeout | null,
     *   cancelTimer: NodeJS.Timeout | null,
     *   turn: any,
     * }>}
     */
    this.workers = new Map();
    /** @type {Map<string, { translator: AgyTurnTranslator | null, directory?: string | null, aborted: boolean, steerAbort?: boolean, client: AgyAcpClient | null, cancelSleep?: (() => void) | null }>} */
    this.startingSessions = new Map();
    /** @type {Map<string, { watcher: AgySubagentWatcher, parentSessionID: string }>} */
    this.childWatchers = new Map();
    /** @type {Map<string, Array<{ messageID?: string, itemType?: string, delivery?: 'queue'|'steer', created?: number, inboxPayload?: any, modelID: string, variant?: string, agent?: string, directory?: string | null, handoverContext?: string | null, promptPayload: any }>>} */
    this.pendingTurnQueue = new Map();
    /** @type {Set<AbortController>} */
    this.autoTitleControllers = new Set();
    /** @type {Array<{ name: string, description?: string, input?: any }>} */
    this.availableCommands = typeof this.store?.getAgyCommands === 'function' ? this.store.getAgyCommands() : [];
    this.seq = 0;
  }

  /** @param {any[]} commands */
  _recordAvailableCommands(commands) {
    if (!Array.isArray(commands) || commands.length === 0) return;
    if (typeof this.store?.setAgyCommands === 'function') {
      this.availableCommands = this.store.setAgyCommands(commands);
      return;
    }
    const normalized = normalizeAgyCommands(commands);
    if (normalized.length > 0) {
      this.availableCommands = normalized;
    }
  }

  /** @returns {Array<{ name: string, description?: string, input?: any }>} */
  getAvailableCommands() {
    if (this.availableCommands.length > 0) {
      return this.availableCommands.map((cmd) => ({ ...cmd }));
    }
    if (typeof this.store?.getAgyCommands === 'function') {
      return this.store.getAgyCommands();
    }
    return [];
  }

  /** @param {string} sessionID */
  isRunning(sessionID) {
    if (isAgyChildSessionID(sessionID)) {
      const entry = this.childWatchers.get(sessionID);
      return Boolean(entry && !entry.watcher.closed && entry.watcher.turnBusy);
    }
    return this.startingSessions.has(sessionID) || Boolean(this.workers.get(sessionID)?.busy);
  }

  activeSessionIds() {
    const ids = new Set();
    for (const sid of this.startingSessions.keys()) ids.add(sid);
    for (const [sid, w] of this.workers.entries()) {
      if (w.busy) ids.add(sid);
    }
    for (const [cid, entry] of this.childWatchers.entries()) {
      if (!entry.watcher.closed && entry.watcher.turnBusy) ids.add(cid);
    }
    return [...ids];
  }

  /**
   * Return a live snapshot of an active turn's in-flight `assistant` message (if any)
   * so `GET /api/session/:id/message` survives browser reloads and session switching.
   * @param {string} sessionID
   */
  getInFlightAssistantMessage(sessionID) {
    const starting = this.startingSessions.get(sessionID);
    if (starting?.translator) {
      return starting.translator.toInFlightAssistantMessage();
    }
    const worker = this.workers.get(sessionID);
    if (worker?.busy && worker.turn?.translator?.toInFlightAssistantMessage) {
      return worker.turn.translator.toInFlightAssistantMessage();
    }
    return null;
  }

  /**
   * Return all step messages (settled prior steps + current in-flight step) for an active turn
   * so `GET /api/session/:id/message` stays aligned across multi-step tool turns.
   * @param {string} sessionID
   */
  getInFlightAssistantMessages(sessionID) {
    const starting = this.startingSessions.get(sessionID);
    if (starting?.translator?.toInFlightAssistantMessages) {
      return starting.translator.toInFlightAssistantMessages();
    }
    const worker = this.workers.get(sessionID);
    if (worker?.busy && worker.turn?.translator?.toInFlightAssistantMessages) {
      return worker.turn.translator.toInFlightAssistantMessages();
    }
    const single = this.getInFlightAssistantMessage(sessionID);
    return single ? [single] : [];
  }

  /**
   * Queue a follow-up turn payload when the session is currently busy.
   * Steer items jump ahead of queued items while preserving FIFO order among steers.
   * @param {string} sessionID
   * @param {{ messageID?: string, itemType?: string, delivery?: 'queue'|'steer', created?: number, inboxPayload?: any, modelID: string, variant?: string, agent?: string, directory?: string | null, handoverContext?: string | null, promptPayload: any }} item
   */
  enqueueTurnInput(sessionID, item) {
    const delivery = item?.delivery === 'steer' ? 'steer' : 'queue';
    const entry = {
      ...item,
      delivery,
      itemType: item?.itemType || 'user',
      created: typeof item?.created === 'number' ? item.created : Date.now(),
    };
    const list = this.pendingTurnQueue.get(sessionID) || [];
    if (delivery === 'steer') {
      let insertIdx = 0;
      while (insertIdx < list.length && list[insertIdx]?.delivery === 'steer') {
        insertIdx += 1;
      }
      list.splice(insertIdx, 0, entry);
    } else {
      list.push(entry);
    }
    this.pendingTurnQueue.set(sessionID, list);
  }

  _hasPendingSteer(sessionID) {
    const list = this.pendingTurnQueue.get(sessionID);
    return Array.isArray(list) && list.some((item) => item?.delivery === 'steer');
  }

  _triggerSteer(sessionID) {
    const starting = this.startingSessions.get(sessionID);
    if (starting) {
      starting.aborted = true;
      starting.steerAbort = true;
      starting.cancelSleep?.();
      starting.client?.close(true);
      const w = this.workers.get(sessionID);
      if (w) {
        w.interrupted = true;
        w.steered = true;
        if (w.acpSessionId) w.client.notify('session/cancel', { sessionId: w.acpSessionId });
        if (!w.cancelTimer) {
          w.cancelTimer = setTimeout(() => {
            if (w.busy) this._retireWorker(sessionID, true);
          }, CANCEL_FORCE_KILL_DELAY_MS);
          w.cancelTimer.unref?.();
        }
      }
      return true;
    }

    const worker = this.workers.get(sessionID);
    if (!worker || !worker.busy) return false;
    if (worker.steered) return true;
    worker.interrupted = true;
    worker.steered = true;
    if (worker.acpSessionId) {
      worker.client.notify('session/cancel', { sessionId: worker.acpSessionId });
    }
    if (!worker.cancelTimer) {
      worker.cancelTimer = setTimeout(() => {
        if (worker.busy) this._retireWorker(sessionID, true);
      }, CANCEL_FORCE_KILL_DELAY_MS);
      worker.cancelTimer.unref?.();
    }
    return true;
  }

  /**
   * Submit a user/synthetic/command turn input, respecting `delivery: 'steer' | 'queue'`.
   * Emits `session.inbox.enqueued`, and either starts immediately, queues behind active work,
   * or immediately interrupts the active ACP turn (`session/cancel`) to continue with the steered message.
   * @param {string} sessionID
   * @param {{ messageID?: string, itemType?: 'user'|'synthetic', delivery?: 'queue'|'steer', created?: number, inboxPayload?: any, modelID: string, variant?: string, agent?: string, directory?: string | null, handoverContext?: string | null, promptPayload: any }} item
   */
  async submitTurnInput(sessionID, item) {
    const delivery = item?.delivery === 'steer' ? 'steer' : 'queue';
    const created = typeof item?.created === 'number' ? item.created : Date.now();
    const itemType = item?.itemType || 'user';
    const effectiveDir = item?.directory || this.store.getSession(sessionID)?.directory || null;
    const loc = effectiveDir ? { location: { directory: effectiveDir } } : {};
    const inboxPayload = item?.inboxPayload || { text: String(item?.promptPayload?.text || '') };

    if (item?.messageID) {
      this.sseHub.broadcast({
        type: 'session.inbox.enqueued',
        created,
        ...loc,
        data: {
          sessionID,
          inboxID: item.messageID,
          item: { type: itemType, payload: inboxPayload },
        },
      });
    }

    const normalized = {
      ...item,
      delivery,
      created,
      itemType,
      directory: effectiveDir,
      inboxPayload,
    };

    if (!this.isRunning(sessionID)) {
      const deliveredAt = Math.max(Date.now(), created);
      if (normalized.messageID) {
        this.store.updateMessageTimestamp?.(sessionID, normalized.messageID, deliveredAt);
        this.sseHub.broadcast({
          type: 'session.inbox.delivered',
          created: deliveredAt,
          ...loc,
          data: { sessionID, inboxID: normalized.messageID },
        });
      }
      const started = await this.startTurn({
        sessionID,
        modelID: normalized.modelID,
        variant: normalized.variant,
        agent: normalized.agent,
        directory: effectiveDir,
        handoverContext: normalized.handoverContext,
        promptPayload: normalized.promptPayload,
        minCreated: deliveredAt + 1,
      });
      if (!started.ok) {
        this.enqueueTurnInput(sessionID, normalized);
        if (delivery === 'steer') {
          this._triggerSteer(sessionID);
        }
      }
      return;
    }

    this.enqueueTurnInput(sessionID, normalized);
    if (delivery === 'steer') {
      this._triggerSteer(sessionID);
    }
  }

  /**
   * List pending inbox entries for `sessionID` matching OpenCode `SessionInbox.Entry`.
   * @param {string} sessionID
   */
  listInbox(sessionID) {
    const list = this.pendingTurnQueue.get(sessionID);
    if (!list || list.length === 0) return [];
    return list
      .filter((item) => Boolean(item?.messageID))
      .map((item) => ({
        id: item.messageID,
        sessionID,
        type: item.itemType || 'user',
        delivery: item.delivery === 'steer' ? 'steer' : 'queue',
        payload: item.inboxPayload || { text: String(item.promptPayload?.text || '') },
        time: { created: item.created || Date.now() },
      }));
  }

  /**
   * Change the delivery mode (`'steer' | 'queue'`) of a pending inbox item.
   * Promoting to `'steer'` immediately triggers steering of the active turn.
   * @param {string} sessionID
   * @param {string} inboxID
   * @param {'steer'|'queue'} delivery
   */
  updateInboxDelivery(sessionID, inboxID, delivery) {
    if (delivery !== 'steer' && delivery !== 'queue') {
      return { ok: false, status: 400, error: 'delivery must be "steer" or "queue"' };
    }
    const list = this.pendingTurnQueue.get(sessionID);
    const idx = list ? list.findIndex((item) => item?.messageID === inboxID) : -1;
    if (idx < 0) {
      return { ok: false, status: 409, error: `Pending input cannot change delivery: ${inboxID}` };
    }
    const [item] = list.splice(idx, 1);
    item.delivery = delivery;
    if (delivery === 'steer') {
      let insertIdx = 0;
      while (insertIdx < list.length && list[insertIdx]?.delivery === 'steer') {
        insertIdx += 1;
      }
      list.splice(insertIdx, 0, item);
    } else {
      let lastSteerIdx = 0;
      while (lastSteerIdx < list.length && list[lastSteerIdx]?.delivery === 'steer') {
        lastSteerIdx += 1;
      }
      list.splice(Math.max(lastSteerIdx, idx), 0, item);
    }

    const effectiveDir = item.directory || this.store.getSession(sessionID)?.directory || null;
    const loc = effectiveDir ? { location: { directory: effectiveDir } } : {};
    this.sseHub.broadcast({
      type: 'session.inbox.delivery.changed',
      created: Date.now(),
      ...loc,
      data: { sessionID, inboxID, delivery },
    });

    if (delivery === 'steer') {
      if (!this._triggerSteer(sessionID) && !this.isRunning(sessionID)) {
        queueMicrotask(() => void this._drainPendingQueue(sessionID));
      }
    }
    return { ok: true };
  }

  /**
   * Cancel a pending inbox item before it is delivered.
   * @param {string} sessionID
   * @param {string} inboxID
   */
  cancelInboxItem(sessionID, inboxID) {
    const list = this.pendingTurnQueue.get(sessionID);
    if (!list || list.length === 0) return { ok: true, removed: false };
    const idx = list.findIndex((item) => item?.messageID === inboxID);
    if (idx < 0) return { ok: true, removed: false };

    const [removedItem] = list.splice(idx, 1);
    if (list.length === 0) this.pendingTurnQueue.delete(sessionID);
    this.store.deleteMessage?.(sessionID, inboxID);
    const effectiveDir = removedItem?.directory || this.store.getSession(sessionID)?.directory || null;
    const loc = effectiveDir ? { location: { directory: effectiveDir } } : {};
    this.sseHub.broadcast({
      type: 'session.inbox.cancelled',
      created: Date.now(),
      ...loc,
      data: { sessionID, inboxID },
    });
    return { ok: true, removed: true };
  }

  _clearPendingQueueOnInterrupt(sessionID) {
    const list = this.pendingTurnQueue.get(sessionID);
    if (!list || list.length === 0) return;
    this.pendingTurnQueue.delete(sessionID);
    const sessionState = this.store.getSession(sessionID);
    const effectiveDir = sessionState?.directory || null;
    const loc = effectiveDir ? { location: { directory: effectiveDir } } : {};
    const now = Date.now();
    for (const item of list) {
      if (!item?.messageID) continue;
      this.store.deleteMessage?.(sessionID, item.messageID);
      this.sseHub.broadcast({
        type: 'session.inbox.cancelled',
        created: now,
        ...loc,
        data: { sessionID, inboxID: item.messageID },
      });
    }
  }

  /** @param {string} parentSessionID @param {{ cancelRemaining?: boolean, settleReplyNow?: boolean }} [options] */
  _flushSubagentWatchersForParent(parentSessionID, options = {}) {
    const cancelRemaining = Boolean(options.cancelRemaining);
    const settleReplyNow = Boolean(options.settleReplyNow);
    for (const [cid, entry] of [...this.childWatchers.entries()]) {
      if (entry.parentSessionID !== parentSessionID || entry.watcher.closed) continue;
      entry.watcher.flush({ settleReplyNow: !cancelRemaining && settleReplyNow });
      if (cancelRemaining) {
        entry.watcher.close('cancelled', 'Parent turn stopped');
        this.childWatchers.delete(cid);
      } else if (!entry.watcher.turnBusy) {
        entry.watcher.pausePolling();
      }
    }
  }

  /** @param {string} parentSessionID @param {string} recipientId */
  wakeSubagentWatcher(parentSessionID, recipientId) {
    const childSessionID = toChildSessionID(recipientId);
    if (!childSessionID) return;

    const existing = this.childWatchers.get(childSessionID);
    if (existing && !existing.watcher.closed) {
      existing.watcher.resume();
      return;
    }

    let rec = this.store.getChildSessionRecord(childSessionID);
    if (!rec) return;
    const transcriptPath = resolveChildTranscriptPath(rec);
    if (!transcriptPath) return;
    if (!rec.lastSyncedLineCount) {
      syncChildSessionFromTranscript({ childRecord: rec, store: this.store });
      rec = this.store.getChildSessionRecord(childSessionID) || rec;
    }

    const parentConversationId =
      rec.parentConversationId || this.store.getSession(parentSessionID)?.agyConversationId || '';
    const effectiveParentSessionID = rec.parentID || parentSessionID;
    const watcher = this._registerChildSessionWatcher({
      childSessionID,
      parentSessionID: effectiveParentSessionID,
      parentConversationId,
      agent: rec.agent || 'subagent',
      title: rec.title || rec.agent || 'Subagent',
      modelID: rec.model?.id || 'agy-subagent',
      directory: rec.directory || null,
      transcriptPath,
      initialSyncedLineCount: rec.lastSyncedLineCount ?? 0,
      notifyParentOnComplete: false,
    });
    watcher.resume();
  }

  /** @param {string} parentSessionID @param {{ all: boolean, conversationIds: string[] }} killInfo */
  handleSubagentKill(parentSessionID, killInfo) {
    if (killInfo.all) {
      for (const [cid, entry] of [...this.childWatchers.entries()]) {
        if (entry.parentSessionID !== parentSessionID) continue;
        entry.watcher.close('completed');
        this.childWatchers.delete(cid);
      }
      return;
    }
    for (const convId of killInfo.conversationIds || []) {
      const childSessionID = toChildSessionID(convId);
      const entry = this.childWatchers.get(childSessionID);
      if (entry) {
        entry.watcher.close('completed');
        this.childWatchers.delete(childSessionID);
      } else {
        this.syncChildSession(childSessionID);
      }
    }
  }

  /** @param {string} childSessionID */
  syncChildSession(childSessionID) {
    if (!isAgyChildSessionID(childSessionID)) return false;
    const entry = this.childWatchers.get(childSessionID);
    if (entry && !entry.watcher.closed) {
      const parentBusy = this.isRunning(entry.parentSessionID);
      entry.watcher.flush({ settleReplyNow: !parentBusy });
      return true;
    }
    const rec = this.store.getChildSessionRecord(childSessionID);
    if (!rec) return false;
    return syncChildSessionFromTranscript({ childRecord: rec, store: this.store });
  }

  async _drainPendingQueue(sessionID) {
    const list = this.pendingTurnQueue.get(sessionID);
    if (!list || list.length === 0 || this.isRunning(sessionID)) return;
    const next = list.shift();
    if (list.length === 0) this.pendingTurnQueue.delete(sessionID);
    if (!next) return;
    const deliveredAt = Date.now();
    if (next.messageID) {
      this.store.updateMessageTimestamp?.(sessionID, next.messageID, deliveredAt);
      const effectiveDir = next.directory || this.store.getSession(sessionID)?.directory || null;
      this.sseHub.broadcast({
        type: 'session.inbox.delivered',
        created: deliveredAt,
        ...(effectiveDir ? { location: { directory: effectiveDir } } : {}),
        data: { sessionID, inboxID: next.messageID },
      });
    }
    await this.startTurn({
      sessionID,
      modelID: next.modelID,
      variant: next.variant,
      agent: next.agent,
      directory: next.directory,
      handoverContext: next.handoverContext,
      promptPayload: next.promptPayload,
      minCreated: deliveredAt + 1,
    });
  }

  /**
   * Create, register, and wire an `AgySubagentWatcher` for either a direct child
   * subagent or a nested grandchild subagent spawned inside another subagent.
   */
  _registerChildSessionWatcher({
    childSessionID,
    parentSessionID,
    parentConversationId,
    agent,
    title,
    modelID,
    directory,
    transcriptPath,
    worker = null,
    initialSyncedLineCount = 0,
    notifyParentOnComplete = false,
  }) {
    const loc = directory ? { location: { directory } } : {};
    const watcher = new AgySubagentWatcher({
      childSessionID,
      parentSessionID,
      parentConversationId,
      agent,
      title,
      modelID,
      directory,
      transcriptPath,
      store: this.store,
      emit: (ev) => this.sseHub.broadcast(ev),
      initialSyncedLineCount,
      onSubagentDiscovered: (nestedInfo) => {
        this._handleSubagentDiscovered(childSessionID, modelID, directory, nestedInfo, null);
      },
      ...(notifyParentOnComplete
        ? {
            onComplete: ({ childSessionID: cid, state, output }) => {
              const activeTranslator = worker?.turn?.translator || this.workers.get(parentSessionID)?.turn?.translator;
              if (activeTranslator && activeTranslator.resolveSubagent(cid, { state, output })) {
                return;
              }
              const syn = buildSubagentCompletionSynthetic({
                childSessionID: cid,
                agent,
                title,
                state,
                output,
              });
              this.store.upsertMessage(parentSessionID, syn);
              const now = Date.now();
              this.sseHub.broadcast({
                type: 'session.inbox.enqueued',
                created: now,
                ...loc,
                data: {
                  sessionID: parentSessionID,
                  inboxID: syn.id,
                  item: {
                    type: 'synthetic',
                    payload: {
                      text: syn.text,
                      ...(syn.description ? { description: syn.description } : {}),
                      metadata: syn.metadata,
                    },
                  },
                },
              });
              this.sseHub.broadcast({
                type: 'session.inbox.delivered',
                created: now,
                ...loc,
                data: { sessionID: parentSessionID, inboxID: syn.id },
              });
            },
          }
        : {}),
    });
    this.childWatchers.set(childSessionID, { watcher, parentSessionID });
    return watcher;
  }

  _handleSubagentDiscovered(parentSessionID, parentModelID, cwd, info, worker) {
    const childSessionID = info.childSessionID;
    if (!childSessionID) return;
    if (this.childWatchers.has(childSessionID) || this.store.getChildSessionRecord(childSessionID)) {
      return;
    }

    const isNested = isAgyChildSessionID(parentSessionID);
    const parentState = isNested
      ? (this.store.getChildSessionRecord(parentSessionID) || this.store.getSession(parentSessionID))
      : this.store.getSession(parentSessionID);
    const childDir = parentState?.directory || cwd;
    const projectID = parentState?.projectID || 'project_default';
    const modelRef = { providerID: AGY_PROVIDER_ID, id: parentModelID };

    const transcriptPath = fileUriToPath(info.logUri);
    const parentConversationId = parentState?.agyConversationId || '';
    const agent = info.agent || 'subagent';
    const title = info.title || agent || 'Subagent';
    this.store.createChildSession({
      sessionID: childSessionID,
      parentID: parentSessionID,
      projectID,
      directory: childDir,
      title,
      agent,
      model: modelRef,
      agyConversationId: info.agyConversationId,
      parentConversationId,
      transcriptPath,
      createdAt: info.startedAt,
    });

    const loc = childDir ? { location: { directory: childDir } } : {};
    this.sseHub.broadcast({
      type: 'session.created',
      created: info.startedAt,
      ...loc,
      data: {
        sessionID: childSessionID,
        parentID: parentSessionID,
        projectID,
        title,
        agent,
        model: modelRef,
      },
    });
    this.sseHub.broadcast({
      type: 'session.execution.started',
      created: info.startedAt,
      ...loc,
      data: { sessionID: childSessionID },
    });

    const watcher = this._registerChildSessionWatcher({
      childSessionID,
      parentSessionID,
      parentConversationId,
      agent,
      title,
      modelID: parentModelID,
      directory: childDir,
      transcriptPath,
      worker,
      notifyParentOnComplete: !isNested,
    });
    watcher.start();
  }

  /**
   * Build ACP `session/prompt` content blocks (`text` + native `image` blocks).
   * @param {{ text?: string, files?: any[], skills?: any[] }} payload
   * @param {{ syntheticTexts?: string[], guidancePrefix?: string | null, handoverContext?: string | null, agent?: string, allowImages?: boolean }} [options]
   */
  buildPromptBlocks(payload, options = {}) {
    const base = String(payload?.text || '').trim();
    // Leading `agy` slash commands (`/grill-me`, `/plan /grill-me`, `/boost`) must appear at byte 0
    // so `agy acp` parses them before injected OpenChamber guidance, plan-mode wrapper, or handover context.
    const isLeadingSlashCommand = /^\/[a-zA-Z0-9][a-zA-Z0-9._:-]*(?=\s|$)/.test(base);
    const sections = [];
    if (base && isLeadingSlashCommand) {
      sections.push(base);
    }
    if (options.guidancePrefix) {
      sections.push(options.guidancePrefix);
    }
    if (isPlanAgent(options.agent)) {
      sections.push(PLAN_MODE_DIRECTIVE);
    }
    if (options.handoverContext) {
      sections.push(options.handoverContext);
    }
    if (Array.isArray(options.syntheticTexts) && options.syntheticTexts.length > 0) {
      sections.push(options.syntheticTexts.join('\n\n'));
    }

    const skills = Array.isArray(payload?.skills) ? payload.skills : [];
    if (skills.length > 0) {
      const skillText = skills
        .map((s) => (s?.content ? `[Skill: ${s.name || s.id}]\n${s.content}` : `[Use skill: ${s?.name || s?.id || ''}]`))
        .filter(Boolean)
        .join('\n\n');
      if (skillText) sections.push(skillText);
    }

    if (base && !isLeadingSlashCommand) {
      sections.push(base);
    }

    const allowImages = options.allowImages !== false;
    const files = Array.isArray(payload?.files) ? payload.files : [];
    const imageBlocks = [];
    const textHints = [];

    for (const file of files) {
      if (!file || typeof file !== 'object') continue;
      const uri = file.uri || file.url || (file.source?.type === 'uri' ? file.source.uri : null);
      const label = file.name || file.filename || file.mime || file.mimeType || 'attachment';
      const explicitMime = file.mime || file.mimeType;

      let decodedImage = null;
      if (allowImages && typeof uri === 'string' && uri.trim()) {
        decodedImage =
          parseDataImageUri(uri.trim(), label, explicitMime)
          || tryReadLocalImageFile(uri.trim(), label, explicitMime);
      }

      if (decodedImage) {
        imageBlocks.push({
          type: 'image',
          mimeType: decodedImage.mimeType,
          data: decodedImage.data,
        });
      } else if (typeof uri === 'string' && uri.trim()) {
        textHints.push(`- ${label}: ${uri.trim()}`);
      } else {
        textHints.push(`- ${label} (${explicitMime || 'inline'})`);
      }
    }

    if (textHints.length > 0) {
      sections.push(['[Attached files]', ...textHints].join('\n'));
    }

    const text = sections.filter(Boolean).join('\n\n');
    const blocks = [];
    if (text) {
      blocks.push({ type: 'text', text });
    }
    for (const img of imageBlocks) {
      blocks.push(img);
    }
    if (blocks.length === 0) {
      blocks.push({ type: 'text', text: '' });
    }

    return { blocks, text };
  }

  /**
   * Build child environment and base CLI flags for `agy acp`.
   * @param {{ sessionID?: string, cwd?: string, callLogPath?: string, planMode?: boolean }} opts
   */
  _buildAgySpawnConfig(opts = {}) {
    const agyBin = resolveAgyBinary(this.env);
    if (!agyBin) return null;

    const useMagpie = this.env.AGY_ROUTER_USE_MAGPIE === '1';
    const childEnv = { ...this.env };
    if (this.env.AGY_ROUTER_HOME_DIR?.trim() && !childEnv.GEMINI_HOME) {
      childEnv.GEMINI_HOME = this.env.AGY_ROUTER_HOME_DIR.trim();
    }
    if (opts.sessionID) childEnv.OPENCHAMBER_ROUTER_SESSION_ID = opts.sessionID;
    if (opts.cwd) childEnv.OPENCHAMBER_ROUTER_DIRECTORY = opts.cwd;
    if (opts.callLogPath) childEnv.OPENCHAMBER_ROUTER_CALL_LOG = opts.callLogPath;

    const args = ['acp'];
    if (useMagpie) {
      const magpie = loadMagpieAgyEnv({ env: this.env });
      Object.assign(childEnv, magpie.envPatch);
      if (magpie.settingsPath) args.push('--settings', magpie.settingsPath);
    } else {
      delete childEnv.GEMINI_API_KEY;
      delete childEnv.GOOGLE_GEMINI_BASE_URL;
    }

    const skipPermissions = this.env.AGY_ROUTER_AGY_AUTO_APPROVE !== '0' && !opts.planMode;
    if (skipPermissions) {
      args.push('--dangerously-skip-permissions');
    }

    return { agyBin, childEnv, args, skipPermissions };
  }

  /**
   * Retire any cached warm worker for `sessionID` (e.g. after a committed revert).
   * @param {string} sessionID
   */
  retireWorker(sessionID) {
    this._retireWorker(sessionID, false);
  }

  /**
   * @param {string} sessionID
   * @param {boolean} [forceKill]
   */
  _retireWorker(sessionID, forceKill = false) {
    const w = this.workers.get(sessionID);
    if (!w) return;
    if (w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = null;
    }
    if (w.cancelTimer) {
      clearTimeout(w.cancelTimer);
      w.cancelTimer = null;
    }
    this.workers.delete(sessionID);
    w.exited = true;
    w.client.close(forceKill);
  }

  /**
   * Incrementally read main session `transcript.jsonl` to discover newly spawned subagents
   * (since ACP `invoke_subagent` `tool_call_update` omits `conversationId` / `logUri`)
   * and child wakeup messages.
   * @param {any} worker
   */
  _syncMainTranscriptForSubagents(worker) {
    const turn = worker?.turn;
    const acpSessionId = worker?.acpSessionId;
    if (!turn || !acpSessionId) return;

    const transcriptPath = resolveBrainTranscriptPath(acpSessionId, this.env.AGY_ROUTER_HOME_DIR || undefined);
    if (!transcriptPath) return;

    const lines = readTranscriptLines(transcriptPath);
    if (!lines || lines.length <= turn.transcriptLineOffset) return;

    for (let i = turn.transcriptLineOffset; i < lines.length; i += 1) {
      let entry;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (!entry || typeof entry !== 'object') continue;

      if (entry.type === 'SYSTEM_MESSAGE') {
        this._flushSubagentWatchersForParent(turn.sessionID, { cancelRemaining: false, settleReplyNow: false });
        continue;
      }

      if (entry.type === 'CHECKPOINT' && typeof entry.content === 'string') {
        const summary = extractCheckpointSummary(entry.content);
        if (summary) turn.checkpointSummary = summary;
        continue;
      }

      if (entry.type === 'GENERIC' && typeof entry.content === 'string') {
        const created = extractCreatedSubagentJson(entry.content);
        if (created && !turn.discoveredSubagentConvIds.has(created.conversationId)) {
          turn.discoveredSubagentConvIds.add(created.conversationId);
          const childSessionID = toChildSessionID(created.conversationId);
          turn.translator.attachDiscoveredSubagent(childSessionID);
          const matchingSub = turn.translator.activeSubagents.find((s) => s.childSessionID === childSessionID);
          const ts = entry.created_at ? Date.parse(entry.created_at) || Date.now() : Date.now();
          this._handleSubagentDiscovered(
            turn.sessionID,
            turn.modelID,
            worker.cwd,
            {
              childSessionID,
              agyConversationId: created.conversationId,
              agent: matchingSub?.input?.agent || 'subagent',
              title: matchingSub?.input?.description || 'Subagent',
              prompt: matchingSub?.input?.prompt || '',
              logUri: created.logAbsoluteUri || null,
              workspaceUris: Array.isArray(created.workspaceUris) ? created.workspaceUris : [],
              startedAt: ts,
            },
            worker,
          );
        }
      }
    }

    turn.transcriptLineOffset = lines.length;
    if (turn.subagentSyncTimer && turn.translator.activeSubagents.every((s) => s.notified || s.closed)) {
      clearInterval(turn.subagentSyncTimer);
      turn.subagentSyncTimer = null;
    }
  }

  _scheduleSubagentTranscriptPoll(worker) {
    const turn = worker?.turn;
    if (!turn || turn.subagentSyncTimer) return;
    let attempts = 0;
    turn.subagentSyncTimer = setInterval(() => {
      attempts += 1;
      if (!worker.turn || worker.turn !== turn || attempts > 125) {
        clearInterval(turn.subagentSyncTimer);
        turn.subagentSyncTimer = null;
        return;
      }
      this._syncMainTranscriptForSubagents(worker);
    }, 80);
    turn.subagentSyncTimer.unref?.();
  }

  /**
   * Apply model and reasoning effort via ACP `session/set_model` and `session/set_config_option`.
   * @param {AgyAcpClient} client
   * @param {string} acpSessionId
   * @param {string} realModelID
   * @param {string | undefined} variant
   */
  async _applySessionModel(client, acpSessionId, realModelID, variant) {
    const { concreteId, baseModelId, effort } = splitConcreteModelAndEffort(realModelID, variant);
    if (concreteId) {
      await client.request('session/set_model', { sessionId: acpSessionId, modelId: concreteId });
    }
    if (effort) {
      try {
        await client.request('session/set_config_option', {
          sessionId: acpSessionId,
          configId: 'thought_level',
          value: effort,
        });
      } catch {
        // Ignore when the target model exposes a fixed or single reasoning tier
      }
    } else if (baseModelId && baseModelId !== concreteId) {
      try {
        await client.request('session/set_config_option', {
          sessionId: acpSessionId,
          configId: 'model',
          value: baseModelId,
        });
      } catch {
        // Optional
      }
    }
  }

  /**
   * Apply session execution mode (`plan`, `accept-edits`, `default`) via ACP `session/set_mode`.
   * @param {AgyAcpClient} client
   * @param {string} acpSessionId
   * @param {'plan' | 'accept-edits' | 'default'} modeId
   */
  async _applySessionMode(client, acpSessionId, modeId) {
    if (!acpSessionId || !modeId) return;
    try {
      await client.request('session/set_mode', { sessionId: acpSessionId, modeId }, 5_000);
      return;
    } catch {
      // Fall back to config option update on older ACP servers
    }
    try {
      await client.request(
        'session/set_config_option',
        {
          sessionId: acpSessionId,
          configId: 'mode',
          value: modeId,
        },
        5_000,
      );
    } catch {
      // Optional when ACP mock/binary does not advertise mode config
    }
  }

  /**
   * Spawn and initialize a session-scoped `agy acp` worker.
   * @param {{ sessionID: string, cwd: string, callLogPath: string, existingConvId: string | null, planMode?: boolean, onClientCreated?: (c: AgyAcpClient) => void }} opts
   */
  async _spawnAndInitWorker(opts) {
    const cfg = this._buildAgySpawnConfig({
      sessionID: opts.sessionID,
      cwd: opts.cwd,
      callLogPath: opts.callLogPath,
      planMode: opts.planMode,
    });
    if (!cfg) return null;

    let worker = null;
    const client = new AgyAcpClient({
      agyBin: cfg.agyBin,
      args: cfg.args,
      cwd: opts.cwd,
      env: cfg.childEnv,
      onPermissionRequest: (params) => {
        const mode = worker?.permissionMode || (opts.planMode ? 'plan' : 'build');
        if (mode === 'plan') {
          return isPlanBlockedPermissionRequest(params)
            ? buildDefaultPermissionRejectResult(params)
            : buildDefaultPermissionAllowResult(params);
        }
        return this.env.AGY_ROUTER_AGY_AUTO_APPROVE !== '0'
          ? buildDefaultPermissionAllowResult(params)
          : buildDefaultPermissionRejectResult(params);
      },
      onNotification: (method, params) => {
        if (method !== 'session/update') return;
        const update = params?.update;
        if (!update) return;
        if (update.sessionUpdate === 'available_commands_update') {
          this._recordAvailableCommands(update.availableCommands);
          return;
        }
        if (!worker?.turn) return;
        worker.turn.translator.handleAcpUpdate(update);
      },
      onClose: ({ code, stderr }) => {
        if (!worker) return;
        worker.exited = true;
        if (worker.idleTimer) {
          clearTimeout(worker.idleTimer);
          worker.idleTimer = null;
        }
        if (worker.cancelTimer) {
          clearTimeout(worker.cancelTimer);
          worker.cancelTimer = null;
        }
        if (this.workers.get(opts.sessionID) === worker) {
          this.workers.delete(opts.sessionID);
        }
        if (worker.turn) {
          if (worker.interrupted) {
            const outcome = worker.steered && this._hasPendingSteer(opts.sessionID) ? 'steer' : 'interrupt';
            this._settleTurn(worker, opts.sessionID, outcome);
          } else if (code === 0) {
            this._settleTurn(worker, opts.sessionID, 'complete');
          } else {
            this._settleTurn(worker, opts.sessionID, 'fail', stderr.trim() || `agy acp exited with code ${code}`);
          }
        }
      },
    });

    if (opts.onClientCreated) opts.onClientCreated(client);

    worker = {
      client,
      acpSessionId: '',
      cwd: opts.cwd,
      createdAt: Date.now(),
      skipPermissions: Boolean(cfg.skipPermissions),
      permissionMode: opts.planMode ? 'plan' : 'build',
      availableModes: new Set(),
      appliedModelKey: null,
      appliedModeId: null,
      busy: false,
      exited: false,
      interrupted: false,
      steered: false,
      hadFirstTurn: Boolean(opts.existingConvId),
      idleTimer: null,
      cancelTimer: null,
      turn: null,
    };

    try {
      await client.request(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
        },
        20_000,
      );

      let sessionResult = null;
      if (opts.existingConvId) {
        try {
          sessionResult = await client.request(
            'session/resume',
            {
              sessionId: opts.existingConvId,
              cwd: opts.cwd,
              mcpServers: [],
            },
            20_000,
          );
        } catch {
          sessionResult = null;
        }
      }
      if (!sessionResult?.sessionId) {
        sessionResult = await client.request(
          'session/new',
          {
            cwd: opts.cwd,
            mcpServers: [],
          },
          20_000,
        );
      }

      worker.acpSessionId = String(sessionResult.sessionId || '');
      const rawModes = Array.isArray(sessionResult?.modes?.availableModes) ? sessionResult.modes.availableModes : [];
      worker.availableModes = new Set(rawModes.map((m) => m?.id).filter((id) => typeof id === 'string' && id));
      if (typeof sessionResult?.modes?.currentModeId === 'string' && sessionResult.modes.currentModeId) {
        worker.appliedModeId = sessionResult.modes.currentModeId;
      }
      if (worker.acpSessionId) {
        this.store.setAgyConversationId(opts.sessionID, worker.acpSessionId);
      }
      return worker;
    } catch (err) {
      client.close(true);
      throw err;
    }
  }

  _isWorkerExpired(worker) {
    if (!worker || this.workerMaxAgeMs <= 0) return false;
    const createdAt = Number(worker.createdAt || 0);
    if (!createdAt) return false;
    return Date.now() - createdAt >= this.workerMaxAgeMs;
  }

  _sleepRetryDelay(entry, ms) {
    if (!ms || ms <= 0 || entry?.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (entry) entry.cancelSleep = null;
        resolve();
      }, ms);
      timer.unref?.();
      if (entry) {
        entry.cancelSleep = () => {
          clearTimeout(timer);
          entry.cancelSleep = null;
          resolve();
        };
      }
    });
  }

  /**
   * Retire a worker after a transient 401, pause briefly for fresh OAuth credentials on disk,
   * and spawn + resume a replacement worker while keeping `isRunning(sessionID)` continuously true.
   */
  async _respawnWorkerForAuthRetry(opts) {
    const {
      oldWorker,
      expectedTurn,
      sessionID,
      directory,
      cwd,
      callLogPath,
      planMode,
      modelID,
      variant,
      realModelID,
      targetModeId,
    } = opts;
    if (oldWorker.turn !== expectedTurn) {
      return { status: 'stale' };
    }
    if (oldWorker.idleTimer) {
      clearTimeout(oldWorker.idleTimer);
      oldWorker.idleTimer = null;
    }
    if (oldWorker.cancelTimer) {
      clearTimeout(oldWorker.cancelTimer);
      oldWorker.cancelTimer = null;
    }
    oldWorker.turn = null;
    oldWorker.busy = false;
    oldWorker.steered = false;

    const retryEntry = {
      translator: expectedTurn.translator || null,
      directory,
      aborted: false,
      steerAbort: false,
      client: null,
      cancelSleep: null,
    };
    this.startingSessions.set(sessionID, retryEntry);
    this._retireWorker(sessionID, true);

    let newWorker = null;
    try {
      await this._sleepRetryDelay(retryEntry, this.authRetryDelayMs);
      if (retryEntry.aborted) {
        const outcome = retryEntry.steerAbort && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt';
        return { status: 'aborted', outcome };
      }

      const latestState = this.store.getSession(sessionID);
      const resumeConvId = oldWorker.acpSessionId || latestState?.agyConversationId || null;
      newWorker = await this._spawnAndInitWorker({
        sessionID,
        cwd,
        callLogPath,
        existingConvId: resumeConvId,
        planMode,
        onClientCreated: (client) => {
          retryEntry.client = client;
        },
      });
      if (!newWorker) {
        return { status: 'failed', message: 'agy executable not found on this machine' };
      }

      if (retryEntry.aborted) {
        newWorker.exited = true;
        newWorker.client.close(true);
        const outcome = retryEntry.steerAbort && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt';
        return { status: 'aborted', outcome };
      }

      const modelKey = `${modelID}|${variant || ''}|${realModelID}`;
      if (newWorker.appliedModelKey !== modelKey) {
        await this._applySessionModel(newWorker.client, newWorker.acpSessionId, realModelID, variant);
        newWorker.appliedModelKey = modelKey;
      }
      if (targetModeId) {
        const shouldApplyMode =
          newWorker.appliedModeId !== targetModeId
          && (planMode || newWorker.appliedModeId === 'plan' || newWorker.availableModes?.has(targetModeId));
        if (shouldApplyMode) {
          await this._applySessionMode(newWorker.client, newWorker.acpSessionId, targetModeId);
          newWorker.appliedModeId = targetModeId;
        }
      }

      if (retryEntry.aborted) {
        newWorker.exited = true;
        newWorker.client.close(true);
        const outcome = retryEntry.steerAbort && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt';
        return { status: 'aborted', outcome };
      }

      newWorker.busy = true;
      newWorker.interrupted = false;
      newWorker.steered = false;
      newWorker.hadFirstTurn = true;
      if (typeof planMode === 'boolean') {
        newWorker.permissionMode = planMode ? 'plan' : 'build';
      }
      newWorker.turn = expectedTurn;
      this.workers.set(sessionID, newWorker);
      return { status: 'ready', worker: newWorker };
    } catch (err) {
      if (newWorker) {
        newWorker.exited = true;
        newWorker.client.close(true);
      }
      if (retryEntry.aborted) {
        const outcome = retryEntry.steerAbort && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt';
        return { status: 'aborted', outcome };
      }
      return { status: 'failed', message: err?.message || String(err) };
    } finally {
      if (this.startingSessions.get(sessionID) === retryEntry) {
        this.startingSessions.delete(sessionID);
      }
    }
  }

  _dispatchPromptWithAuthRetry(ctx) {
    const { worker, sessionID, blocks, turnState, retryCount = 0 } = ctx;
    void worker.client
      .request('session/prompt', {
        sessionId: worker.acpSessionId,
        prompt: blocks,
      })
      .then(
        (result) => {
          if (worker.turn !== turnState) return;
          if (result?.stopReason === 'cancelled' || worker.interrupted) {
            if (result?.usage) turnState.translator.recordPromptUsage(result.usage);
            const outcome = worker.steered && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt';
            this._settleTurn(worker, sessionID, outcome);
            return;
          }
          if (turnState.translator.authErrorDetected && retryCount < this.maxAuthRetries) {
            void this._retryTurnAfterAuthFailure(ctx);
            return;
          }
          this._settleTurn(worker, sessionID, 'complete', result);
        },
        (err) => {
          if (worker.turn !== turnState) return;
          if (worker.interrupted) {
            const outcome = worker.steered && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt';
            this._settleTurn(worker, sessionID, outcome);
            return;
          }
          const errMsg = err?.message || String(err);
          const isAuthErr = turnState.translator.authErrorDetected || isTransientAgyAuthErrorText(errMsg);
          if (isAuthErr && retryCount < this.maxAuthRetries) {
            void this._retryTurnAfterAuthFailure(ctx, errMsg);
            return;
          }
          this._settleTurn(worker, sessionID, 'fail', errMsg);
        },
      );
  }

  async _retryTurnAfterAuthFailure(ctx, errMessage = '') {
    const { worker, sessionID, blocks, turnState, cwd, callLogPath, isPlan, modelID, variant, realModelID, targetModeId, retryCount = 0 } = ctx;
    if (worker.turn !== turnState) return;

    this._syncMainTranscriptForSubagents(worker);
    const shouldContinueProgress = turnState.translator.hasNonErrorProgress();
    turnState.translator.prepareForAuthRetry();

    const respawn = await this._respawnWorkerForAuthRetry({
      oldWorker: worker,
      expectedTurn: turnState,
      sessionID,
      directory: turnState.directory,
      cwd,
      callLogPath,
      planMode: isPlan,
      modelID,
      variant,
      realModelID,
      targetModeId,
    });

    if (respawn.status === 'stale') return;
    if (respawn.status === 'aborted') {
      this._settleTurnState(null, turnState, sessionID, respawn.outcome);
      return;
    }
    if (respawn.status === 'failed') {
      this._settleTurnState(null, turnState, sessionID, 'fail', respawn.message || errMessage || 'Failed to recover from agy authentication error');
      return;
    }

    const retryBlocks = shouldContinueProgress
      ? [{ type: 'text', text: CONTINUATION_PROMPT_AFTER_401 }]
      : blocks;
    this._dispatchPromptWithAuthRetry({
      ...ctx,
      worker: respawn.worker,
      blocks: retryBlocks,
      retryCount: retryCount + 1,
    });
  }

  async _retryCompactAfterAuthFailure(opts) {
    const {
      oldWorker,
      compactTurn,
      sessionID,
      directory,
      cwd,
      callLogPath,
      modelID,
      variant,
      realModelID,
      transcriptPathRef,
      emitCompactionFailed,
      onReady,
    } = opts;
    const respawn = await this._respawnWorkerForAuthRetry({
      oldWorker,
      expectedTurn: compactTurn,
      sessionID,
      directory,
      cwd,
      callLogPath,
      planMode: false,
      modelID,
      variant,
      realModelID,
      targetModeId: null,
    });

    if (respawn.status === 'stale') return;
    if (respawn.status === 'aborted') {
      emitCompactionFailed('Compaction cancelled', { emitIdle: respawn.outcome !== 'steer' });
      queueMicrotask(() => {
        void this._drainPendingQueue(sessionID);
      });
      return;
    }
    if (respawn.status === 'failed') {
      emitCompactionFailed(respawn.message || 'Failed to recover from agy authentication error');
      queueMicrotask(() => {
        void this._drainPendingQueue(sessionID);
      });
      return;
    }

    const nextPath = respawn.worker.acpSessionId
      ? resolveBrainTranscriptPath(respawn.worker.acpSessionId, this.env.AGY_ROUTER_HOME_DIR || undefined)
      : null;
    if (nextPath) transcriptPathRef?.(nextPath);
    onReady(respawn.worker);
  }

  _settleTurn(worker, sessionID, outcome, payload) {
    const activeTurn = worker.turn;
    if (!activeTurn) return;
    if (worker.cancelTimer) {
      clearTimeout(worker.cancelTimer);
      worker.cancelTimer = null;
    }

    this._syncMainTranscriptForSubagents(worker);
    worker.turn = null;
    worker.busy = false;
    worker.steered = false;
    this._settleTurnState(worker, activeTurn, sessionID, outcome, payload);
  }

  _settleTurnState(worker, activeTurn, sessionID, outcome, payload) {
    if (activeTurn.subagentSyncTimer) {
      clearInterval(activeTurn.subagentSyncTimer);
      activeTurn.subagentSyncTimer = null;
    }

    const isSteer = outcome === 'steer';
    const aborted = outcome === 'interrupt' || outcome === 'fail' || isSteer;
    this._flushSubagentWatchersForParent(activeTurn.sessionID, {
      cancelRemaining: outcome === 'interrupt' || outcome === 'fail',
      settleReplyNow: !aborted,
    });

    let assistantMsg;
    if (isSteer) {
      assistantMsg = activeTurn.translator.interrupt('superseded', {
        emitIdle: false,
        toolMessage: 'Interrupted by follow-up message',
      });
    } else if (outcome === 'interrupt') {
      assistantMsg = activeTurn.translator.interrupt('user');
    } else if (outcome === 'fail') {
      assistantMsg = activeTurn.translator.fail(payload);
    } else if (payload && typeof payload === 'object') {
      if (
        activeTurn.checkpointSummary
        && !activeTurn.translator.hasAnyContent()
      ) {
        activeTurn.translator._appendStreamDelta('text', activeTurn.checkpointSummary);
      }
      assistantMsg = activeTurn.translator.completeFromPromptResult(payload);
    } else {
      assistantMsg = activeTurn.translator.complete();
    }

    const stepMessages = activeTurn.translator.toAssistantMessages?.() || [];
    const messagesToPersist = stepMessages.length > 0 ? stepMessages : assistantMsg ? [assistantMsg] : [];
    for (const stepMsg of messagesToPersist) {
      this.store.upsertMessage(activeTurn.sessionID, stepMsg);
    }
    if (outcome === 'complete' && assistantMsg && assistantMsg.finish === 'stop') {
      const extractText = (msg) =>
        (msg?.content || [])
          .filter((p) => p?.type === 'text' && typeof p.text === 'string')
          .map((p) => p.text)
          .join('\n')
          .trim();
      const assistantText =
        extractText(assistantMsg)
        || messagesToPersist.map(extractText).filter(Boolean).join('\n').trim();
      this._maybeAutoNameSession({
        sessionID: activeTurn.sessionID,
        modelID: activeTurn.modelID,
        directory: activeTurn.directory,
        userText: activeTurn.userText || '',
        assistantText,
      });
    }
    if (activeTurn.translator.tokens && (activeTurn.translator.tokens.input > 0 || activeTurn.translator.tokens.output > 0)) {
      this.store.recordTurnUsage(activeTurn.sessionID, {
        sessionTokens: activeTurn.translator.sessionTokens,
      });
    }

    if (worker) {
      if (!this.useWarmWorker) {
        this._retireWorker(sessionID, false);
      } else if (!worker.exited && this.workerIdleMs > 0) {
        if (worker.idleTimer) clearTimeout(worker.idleTimer);
        worker.idleTimer = setTimeout(() => {
          if (!worker.busy) this._retireWorker(sessionID, false);
        }, this.workerIdleMs);
        worker.idleTimer.unref();
      }
    }

    queueMicrotask(() => {
      void this._drainPendingQueue(activeTurn.sessionID);
    });
  }

  /**
   * Start an `agy acp` turn asynchronously, reusing the session's warm ACP worker when compatible.
   * @param {{ sessionID: string, modelID: string, variant?: string, realModelID?: string, agent?: string, directory?: string | null, handoverContext?: string | null, minCreated?: number, promptPayload: any }} params
   */
  async startTurn(params) {
    const { sessionID, modelID, variant, agent, directory, promptPayload } = params;
    const existing = this.workers.get(sessionID);
    if (this.startingSessions.has(sessionID) || existing?.busy) {
      return { ok: false, reason: 'busy' };
    }

    const sessionState = this.store.getSession(sessionID);
    const activeAgent = agent || sessionState?.agent || undefined;
    const isPlan = isPlanAgent(activeAgent);
    const wantSkipPermissions = this.env.AGY_ROUTER_AGY_AUTO_APPROVE !== '0' && !isPlan;
    const targetModeId = isPlan
      ? 'plan'
      : this.env.AGY_ROUTER_AGY_AUTO_APPROVE !== '0'
        ? 'accept-edits'
        : 'default';

    const realModelID = params.realModelID || resolveRealAgyModelId(modelID, variant, { env: this.env });
    const cwd = directory && fs.existsSync(directory) ? directory : process.cwd();
    const safeSession = String(sessionID).replace(/[^a-zA-Z0-9._-]/g, '_');
    const callLogPath = path.join(this.store.sessionsDir, `${safeSession}.calls.jsonl`);
    const assistantMessageID = `msg_${Date.now()}_${++this.seq}`;

    const translator = new AgyTurnTranslator({
      sessionID,
      assistantMessageID,
      modelID,
      variant,
      agent: activeAgent,
      directory,
      minCreated: params.minCreated,
      priorSessionTokens: sessionState?.sessionTokens || null,
      emit: (ev) => this.sseHub.broadcast(ev),
      onStepSettled: (stepMsg) => {
        if (stepMsg) {
          this.store.upsertMessage(sessionID, stepMsg);
        }
      },
      onOpenChamberToolStart: ({ tool, callID }) => {
        try {
          fs.appendFileSync(callLogPath, `${JSON.stringify({ tool, callID, ts: Date.now() })}\n`, 'utf8');
        } catch {}
      },
      onSyncSubagents: () => {
        const w = this.workers.get(sessionID);
        if (!w) return;
        this._syncMainTranscriptForSubagents(w);
        if (w.turn?.translator?.activeSubagents?.some((s) => !s.notified && !s.closed)) {
          this._scheduleSubagentTranscriptPoll(w);
        }
      },
      onSubagentWake: ({ recipientId }) => this.wakeSubagentWatcher(sessionID, recipientId),
      onSubagentKilled: (killInfo) => this.handleSubagentKill(sessionID, killInfo),
      onAvailableCommands: (commands) => this._recordAvailableCommands(commands),
    });

    const startingEntry = { translator, directory, aborted: false, steerAbort: false, client: null };
    this.startingSessions.set(sessionID, startingEntry);
    translator.begin();

    const settleAbortedStart = () => {
      const isSteer = Boolean(startingEntry.steerAbort && this._hasPendingSteer(sessionID));
      const msg = isSteer
        ? translator.interrupt('superseded', { emitIdle: false, toolMessage: 'Interrupted by follow-up message' })
        : translator.interrupt('user');
      if (msg) this.store.upsertMessage(sessionID, msg);
    };

    let worker = null;
    try {
      void loadOpenChamberToolContract({ env: this.env })
        .then((contract) => {
          if (contract && !translator.toolContract) translator.toolContract = contract;
        })
        .catch(() => {});
      const needsGuidance = !sessionState?.agyConversationId
        && !existing?.hadFirstTurn
        && this.env.AGY_ROUTER_DISABLE_UI_GUIDANCE !== '1';
      const guidancePrefix = needsGuidance
        ? await buildSessionGuidancePrefix({
            env: this.env,
            hasMcpBridge: Boolean(this.env.OPENCHAMBER_AGENT_TOOL_URL && this.env.OPENCHAMBER_AGENT_TOOL_TOKEN),
          })
        : null;

      const syntheticTexts = this.store.consumePendingSynthetic(sessionID);
      const pendingHandover = this.store.consumePendingHandoverContext(sessionID);
      const handoverContext = [pendingHandover, params.handoverContext].filter(Boolean).join('\n\n') || null;
      const { blocks } = this.buildPromptBlocks(promptPayload, {
        syntheticTexts,
        guidancePrefix,
        handoverContext,
        agent: activeAgent,
        allowImages: modelSupportsImageInput(realModelID),
      });

      const canReuse =
        this.useWarmWorker
        && existing
        && !existing.exited
        && !existing.busy
        && !this._isWorkerExpired(existing)
        && existing.cwd === cwd
        && existing.skipPermissions === wantSkipPermissions;

      worker = canReuse ? existing : null;
      if (!worker) {
        if (existing) this._retireWorker(sessionID, false);
        try {
          fs.unlinkSync(callLogPath);
        } catch {}
        worker = await this._spawnAndInitWorker({
          sessionID,
          cwd,
          callLogPath,
          existingConvId: sessionState?.agyConversationId || null,
          planMode: isPlan,
          onClientCreated: (client) => {
            startingEntry.client = client;
          },
        });
        if (!worker) {
          const msg = translator.fail('agy executable not found on this machine');
          if (msg) this.store.upsertMessage(sessionID, msg);
          return { ok: true };
        }
        this.workers.set(sessionID, worker);
      }

      if (startingEntry.aborted) {
        this._retireWorker(sessionID, true);
        settleAbortedStart();
        return { ok: true };
      }

      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }

      const existingConvId = worker.acpSessionId || sessionState?.agyConversationId || null;
      const initialTranscriptPath = existingConvId
        ? resolveBrainTranscriptPath(existingConvId, this.env.AGY_ROUTER_HOME_DIR || undefined)
        : null;
      const startTranscriptLineOffset = initialTranscriptPath
        ? (readTranscriptLines(initialTranscriptPath)?.length ?? 0)
        : 0;

      const turnState = {
        translator,
        sessionID,
        modelID,
        directory,
        userText: String(promptPayload?.text || '').trim(),
        transcriptLineOffset: startTranscriptLineOffset,
        discoveredSubagentConvIds: new Set(),
        subagentSyncTimer: null,
      };

      worker.busy = true;
      worker.interrupted = false;
      worker.steered = false;
      worker.hadFirstTurn = true;
      worker.permissionMode = isPlan ? 'plan' : 'build';
      worker.turn = turnState;

      const modelKey = `${modelID}|${variant || ''}|${realModelID}`;
      if (worker.appliedModelKey !== modelKey) {
        await this._applySessionModel(worker.client, worker.acpSessionId, realModelID, variant);
        worker.appliedModelKey = modelKey;
      }
      const shouldApplyMode =
        worker.appliedModeId !== targetModeId &&
        (isPlan || worker.appliedModeId === 'plan' || worker.availableModes?.has(targetModeId));
      if (shouldApplyMode) {
        await this._applySessionMode(worker.client, worker.acpSessionId, targetModeId);
        worker.appliedModeId = targetModeId;
      }

      if (startingEntry.aborted || worker.interrupted) {
        const outcome = (startingEntry.steerAbort || worker.steered) && this._hasPendingSteer(sessionID)
          ? 'steer'
          : 'interrupt';
        this._settleTurn(worker, sessionID, outcome);
        return { ok: true };
      }

      this._dispatchPromptWithAuthRetry({
        worker,
        sessionID,
        blocks,
        turnState,
        cwd,
        callLogPath,
        isPlan,
        modelID,
        variant,
        realModelID,
        targetModeId,
        retryCount: 0,
      });

      return { ok: true };
    } catch (err) {
      if (worker && worker.turn) {
        const outcome = startingEntry.aborted
          ? ((startingEntry.steerAbort || worker.steered) && this._hasPendingSteer(sessionID) ? 'steer' : 'interrupt')
          : 'fail';
        this._settleTurn(worker, sessionID, outcome, err?.message || String(err));
      } else if (startingEntry.aborted) {
        settleAbortedStart();
      } else {
        const msg = translator.fail(err?.message || 'Failed to start agy acp turn');
        if (msg) this.store.upsertMessage(sessionID, msg);
      }
      return { ok: true };
    } finally {
      if (this.startingSessions.get(sessionID) === startingEntry) {
        this.startingSessions.delete(sessionID);
      }
      if (!this.isRunning(sessionID) && (this.pendingTurnQueue.get(sessionID)?.length ?? 0) > 0) {
        queueMicrotask(() => void this._drainPendingQueue(sessionID));
      }
    }
  }

  /**
   * Compact an existing `agy-cli` session via ACP `/compact` (or summarize upstream pre-switch
   * history when switching into `agy-cli`) and emit OpenCode `session.compaction.*` SSE events.
   * @param {{
   *   sessionID: string,
   *   modelID: string,
   *   variant?: string,
   *   directory?: string | null,
   *   messageID?: string,
   *   upstreamHandoverContext?: string | null,
   *   upstreamCompactionPrompt?: string | null,
   * }} params
   */
  async compactSession(params) {
    const { sessionID, modelID, variant, directory } = params;
    const existing = this.workers.get(sessionID);
    if (this.startingSessions.has(sessionID) || existing?.busy) {
      return { ok: false, status: 409, error: 'Session is busy' };
    }

    const sessionState = this.store.getSession(sessionID);
    const hasAgyHistory = Boolean(sessionState?.agyConversationId) || this.store.getMessages(sessionID).length > 0;
    const upstreamHandover = typeof params.upstreamHandoverContext === 'string' && params.upstreamHandoverContext.trim()
      ? params.upstreamHandoverContext.trim()
      : null;
    if (!hasAgyHistory && !upstreamHandover) {
      return { ok: false, status: 400, error: 'Nothing to compact yet' };
    }

    const startingCompact = { translator: null, directory, aborted: false, client: null };
    this.startingSessions.set(sessionID, startingCompact);
    const created = Date.now();
    const compactBaseId = `${created}_${++this.seq}`;
    const rawMsgId = typeof params.messageID === 'string' && params.messageID.trim() ? params.messageID.trim() : null;
    const messageID = rawMsgId || `msg_${compactBaseId}`;
    const eventID = rawMsgId && rawMsgId.startsWith('msg_') ? `evt_${rawMsgId.slice(4)}` : `evt_${compactBaseId}`;
    const effectiveDir = directory || sessionState?.directory || null;
    const loc = effectiveDir ? { location: { directory: effectiveDir } } : {};
    const modelRef = {
      providerID: AGY_PROVIDER_ID,
      id: modelID,
      ...(variant ? { variant } : {}),
    };

    if (!hasAgyHistory && upstreamHandover) {
      this.store.upsertMessage(sessionID, {
        id: messageID,
        type: 'compaction',
        status: 'running',
        reason: 'manual',
        summary: '',
        time: { created },
      });
      this.sseHub.broadcast({
        type: 'session.execution.started',
        created,
        ...loc,
        data: { sessionID },
      });
      this.sseHub.broadcast({
        id: eventID,
        type: 'session.compaction.started',
        created,
        ...loc,
        data: { sessionID, reason: 'manual', inputID: messageID },
      });

      const summarizePrompt = params.upstreamCompactionPrompt || upstreamHandover;
      void (async () => {
        let summary = '';
        try {
          summary = (await this.generateText({
            prompt: summarizePrompt,
            modelID,
            variant,
            directory: effectiveDir,
          })).trim();
        } catch {
          summary = '';
        } finally {
          this.startingSessions.delete(sessionID);
        }
        if (!summary) {
          summary = upstreamHandover;
        }
        const completedAt = Date.now();
        this.store.setPendingHandoverContext(
          sessionID,
          `<cross_engine_context>\nCompacted summary of conversation before switching to agy-cli:\n\n${summary}\n</cross_engine_context>`,
        );
        this.store.upsertMessage(sessionID, {
          id: messageID,
          type: 'compaction',
          status: 'completed',
          reason: 'manual',
          summary,
          model: modelRef,
          cost: 0,
          time: { created, completed: completedAt },
        });
        this.sseHub.broadcast({
          type: 'session.compaction.delta',
          created: completedAt,
          ...loc,
          data: { sessionID, text: summary },
        });
        this.sseHub.broadcast({
          id: eventID,
          type: 'session.compaction.ended',
          created: completedAt,
          ...loc,
          data: {
            sessionID,
            reason: 'manual',
            model: modelRef,
            text: summary,
            cost: 0,
          },
        });
        this.sseHub.broadcast({
          type: 'session.execution.succeeded',
          created: completedAt,
          ...loc,
          data: { sessionID },
        });
        this.sseHub.broadcast({
          type: 'session.idle',
          created: completedAt,
          ...loc,
          data: { sessionID, outcome: 'succeeded' },
        });
      })();

      return { ok: true, messageID, created };
    }

    const emitCompactionFailed = (message, { emitIdle = true } = {}) => {
      const now = Date.now();
      const errObj = { type: 'unknown', message: String(message || 'Compaction failed') };
      this.store.upsertMessage(sessionID, {
        id: messageID,
        type: 'compaction',
        status: 'failed',
        reason: 'manual',
        summary: '',
        error: errObj,
        cost: 0,
        time: { created },
      });
      this.sseHub.broadcast({
        id: eventID,
        type: 'session.compaction.failed',
        created: now,
        ...loc,
        data: {
          sessionID,
          reason: 'manual',
          inputID: messageID,
          error: errObj,
        },
      });
      if (emitIdle) {
        this.sseHub.broadcast({
          type: 'session.execution.failed',
          created: now,
          ...loc,
          data: { sessionID, error: errObj },
        });
        this.sseHub.broadcast({
          type: 'session.idle',
          created: now,
          ...loc,
          data: { sessionID },
        });
      }
    };

    try {
      const realModelID = resolveRealAgyModelId(modelID, variant, { env: this.env });
      const cwd = effectiveDir && fs.existsSync(effectiveDir) ? effectiveDir : process.cwd();
      const safeSession = String(sessionID).replace(/[^a-zA-Z0-9._-]/g, '_');
      const callLogPath = path.join(this.store.sessionsDir, `${safeSession}.calls.jsonl`);

      const canReuse =
        this.useWarmWorker
        && existing
        && !existing.exited
        && !existing.busy
        && !this._isWorkerExpired(existing)
        && existing.cwd === cwd;

      let worker = canReuse ? existing : null;
      if (!worker) {
        if (existing) this._retireWorker(sessionID, false);
        worker = await this._spawnAndInitWorker({
          sessionID,
          cwd,
          callLogPath,
          existingConvId: sessionState?.agyConversationId || null,
          onClientCreated: (client) => {
            startingCompact.client = client;
          },
        });
        if (!worker) {
          emitCompactionFailed('agy executable not found on this machine');
          return { ok: true, messageID, created };
        }
        this.workers.set(sessionID, worker);
      }

      if (worker.idleTimer) {
        clearTimeout(worker.idleTimer);
        worker.idleTimer = null;
      }

      let transcriptPath = worker.acpSessionId
        ? resolveBrainTranscriptPath(worker.acpSessionId, this.env.AGY_ROUTER_HOME_DIR || undefined)
        : null;
      let startLineOffset = transcriptPath ? (readTranscriptLines(transcriptPath)?.length ?? 0) : 0;

      // Dummy translator handles `onClose` / `interrupt` cleanly if worker drops mid-compact
      let checkpointSummary = '';
      let streamedText = '';
      const compactTurn = {
        sessionID,
        modelID,
        directory: effectiveDir,
        transcriptLineOffset: startLineOffset,
        discoveredSubagentConvIds: new Set(),
        translator: {
          activeSubagents: [],
          content: [],
          openStream: null,
          tokens: null,
          sessionTokens: sessionState?.sessionTokens || null,
          handleAcpUpdate: (update) => {
            if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
              streamedText += update.content.text;
            }
          },
          interrupt: (_reason, options) => {
            emitCompactionFailed('Compaction interrupted', options);
            return null;
          },
          fail: (msg) => {
            emitCompactionFailed(msg);
            return null;
          },
        },
      };

      worker.busy = true;
      worker.interrupted = false;
      worker.steered = false;
      worker.hadFirstTurn = true;
      worker.turn = compactTurn;

      this.store.upsertMessage(sessionID, {
        id: messageID,
        type: 'compaction',
        status: 'running',
        reason: 'manual',
        summary: '',
        time: { created },
      });
      this.sseHub.broadcast({
        type: 'session.execution.started',
        created,
        ...loc,
        data: { sessionID },
      });
      this.sseHub.broadcast({
        id: eventID,
        type: 'session.compaction.started',
        created,
        ...loc,
        data: {
          sessionID,
          reason: 'manual',
          inputID: messageID,
        },
      });

      const modelKey = `${modelID}|${variant || ''}|${realModelID}`;
      if (worker.appliedModelKey !== modelKey) {
        await this._applySessionModel(worker.client, worker.acpSessionId, realModelID, variant);
        worker.appliedModelKey = modelKey;
      }

      const pendingHandover = this.store.consumePendingHandoverContext(sessionID);
      const extraCompactContext = [pendingHandover, upstreamHandover].filter(Boolean).join('\n\n');
      const compactPromptText = extraCompactContext ? `${extraCompactContext}\n\n/compact` : '/compact';

      const dispatchCompactPrompt = (activeWorker, retryCount = 0) => {
        void activeWorker.client
          .request('session/prompt', {
            sessionId: activeWorker.acpSessionId,
            prompt: [{ type: 'text', text: compactPromptText }],
          })
          .then(
            (result) => {
              if (activeWorker.turn !== compactTurn) return;
              if (activeWorker.cancelTimer) {
                clearTimeout(activeWorker.cancelTimer);
                activeWorker.cancelTimer = null;
              }
              const isCancelled = result?.stopReason === 'cancelled' || activeWorker.interrupted;
              if (!isCancelled && !checkpointSummary && isTransientAgyAuthErrorText(streamedText)) {
                if (retryCount < this.maxAuthRetries) {
                  streamedText = '';
                  checkpointSummary = '';
                  void this._retryCompactAfterAuthFailure({
                    oldWorker: activeWorker,
                    compactTurn,
                    sessionID,
                    directory: effectiveDir,
                    cwd,
                    callLogPath,
                    modelID,
                    variant,
                    realModelID,
                    transcriptPathRef: (nextPath) => {
                      transcriptPath = nextPath;
                      startLineOffset = nextPath ? (readTranscriptLines(nextPath)?.length ?? 0) : 0;
                      compactTurn.transcriptLineOffset = startLineOffset;
                    },
                    emitCompactionFailed,
                    onReady: (freshWorker) => dispatchCompactPrompt(freshWorker, retryCount + 1),
                  });
                  return;
                }
                const authFailureText = streamedText.trim();
                activeWorker.turn = null;
                activeWorker.busy = false;
                activeWorker.steered = false;
                emitCompactionFailed(authFailureText);
                this._retireWorker(sessionID, false);
                queueMicrotask(() => {
                  void this._drainPendingQueue(sessionID);
                });
                return;
              }

              activeWorker.turn = null;
              activeWorker.busy = false;
              const isSteer = Boolean(activeWorker.steered && this._hasPendingSteer(sessionID));
              activeWorker.steered = false;

              if (isCancelled) {
                emitCompactionFailed('Compaction cancelled', { emitIdle: !isSteer });
                queueMicrotask(() => {
                  void this._drainPendingQueue(sessionID);
                });
                return;
              }

              if (transcriptPath) {
                const lines = readTranscriptLines(transcriptPath);
                if (lines && lines.length > startLineOffset) {
                  for (let i = startLineOffset; i < lines.length; i += 1) {
                    try {
                      const entry = JSON.parse(lines[i]);
                      if (entry?.type === 'CHECKPOINT' && typeof entry.content === 'string') {
                        const extracted = extractCheckpointSummary(entry.content);
                        if (extracted) checkpointSummary = extracted;
                      }
                    } catch {}
                  }
                }
              }

              const summary = checkpointSummary || streamedText.trim() || 'Conversation compacted.';
              const parsedUsage = normalizeUsageBuckets(result?.usage);
              const turnTokens = parsedUsage
                ? {
                    input: parsedUsage.input,
                    output: parsedUsage.output,
                    reasoning: parsedUsage.reasoning,
                    cache: { ...parsedUsage.cache },
                  }
                : undefined;
              const prevSession = sessionState?.sessionTokens || {
                input: 0,
                output: 0,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              };
              const nextSessionTokens = turnTokens
                ? {
                    input: (prevSession.input || 0) + turnTokens.input,
                    output: (prevSession.output || 0) + turnTokens.output,
                    reasoning: (prevSession.reasoning || 0) + turnTokens.reasoning,
                    cache: {
                      read: (prevSession.cache?.read || 0) + turnTokens.cache.read,
                      write: (prevSession.cache?.write || 0) + turnTokens.cache.write,
                    },
                  }
                : prevSession;

              if (turnTokens) {
                this.store.recordTurnUsage(sessionID, { sessionTokens: nextSessionTokens });
              }

              const completedAt = Date.now();
              this.store.upsertMessage(sessionID, {
                id: messageID,
                type: 'compaction',
                status: 'completed',
                reason: 'manual',
                summary,
                model: modelRef,
                cost: 0,
                ...(turnTokens ? { tokens: turnTokens } : {}),
                time: { created, completed: completedAt },
              });

              this.sseHub.broadcast({
                type: 'session.compaction.delta',
                created: completedAt,
                ...loc,
                data: { sessionID, text: summary },
              });
              this.sseHub.broadcast({
                id: eventID,
                type: 'session.compaction.ended',
                created: completedAt,
                ...loc,
                data: {
                  sessionID,
                  reason: 'manual',
                  model: modelRef,
                  text: summary,
                  cost: 0,
                  ...(turnTokens ? { tokens: turnTokens } : {}),
                },
              });
              if (turnTokens) {
                this.sseHub.broadcast({
                  type: 'session.usage.updated',
                  created: completedAt,
                  ...loc,
                  data: { sessionID, cost: 0, tokens: nextSessionTokens },
                });
              }
              this.sseHub.broadcast({
                type: 'session.execution.succeeded',
                created: completedAt,
                ...loc,
                data: { sessionID },
              });
              this.sseHub.broadcast({
                type: 'session.idle',
                created: completedAt,
                ...loc,
                data: { sessionID },
              });

              if (!this.useWarmWorker) {
                this._retireWorker(sessionID, false);
              } else if (!activeWorker.exited && this.workerIdleMs > 0) {
                if (activeWorker.idleTimer) clearTimeout(activeWorker.idleTimer);
                activeWorker.idleTimer = setTimeout(() => {
                  if (!activeWorker.busy) this._retireWorker(sessionID, false);
                }, this.workerIdleMs);
                activeWorker.idleTimer.unref();
              }
              queueMicrotask(() => {
                void this._drainPendingQueue(sessionID);
              });
            },
            (err) => {
              if (activeWorker.turn !== compactTurn) return;
              if (activeWorker.cancelTimer) {
                clearTimeout(activeWorker.cancelTimer);
                activeWorker.cancelTimer = null;
              }
              const errMsg = err?.message || String(err);
              const isAuthErr = isTransientAgyAuthErrorText(errMsg) || isTransientAgyAuthErrorText(streamedText);
              if (!activeWorker.interrupted && isAuthErr && retryCount < this.maxAuthRetries) {
                streamedText = '';
                checkpointSummary = '';
                void this._retryCompactAfterAuthFailure({
                  oldWorker: activeWorker,
                  compactTurn,
                  sessionID,
                  directory: effectiveDir,
                  cwd,
                  callLogPath,
                  modelID,
                  variant,
                  realModelID,
                  transcriptPathRef: (nextPath) => {
                    transcriptPath = nextPath;
                    startLineOffset = nextPath ? (readTranscriptLines(nextPath)?.length ?? 0) : 0;
                    compactTurn.transcriptLineOffset = startLineOffset;
                  },
                  emitCompactionFailed,
                  onReady: (freshWorker) => dispatchCompactPrompt(freshWorker, retryCount + 1),
                });
                return;
              }

              activeWorker.turn = null;
              activeWorker.busy = false;
              const isSteer = Boolean(activeWorker.steered && this._hasPendingSteer(sessionID));
              activeWorker.steered = false;
              emitCompactionFailed(errMsg, { emitIdle: !isSteer });
              queueMicrotask(() => {
                void this._drainPendingQueue(sessionID);
              });
            },
          );
      };

      dispatchCompactPrompt(worker, 0);

      return { ok: true, messageID, created };
    } catch (err) {
      emitCompactionFailed(err?.message || 'Failed to compact session');
      return { ok: true, messageID, created };
    } finally {
      if (this.startingSessions.get(sessionID) === startingCompact) {
        this.startingSessions.delete(sessionID);
      }
      if (!this.isRunning(sessionID) && (this.pendingTurnQueue.get(sessionID)?.length ?? 0) > 0) {
        queueMicrotask(() => void this._drainPendingQueue(sessionID));
      }
    }
  }

  /**
   * Run a stateless one-shot text generation via `agy acp` for `/api/experimental/generate/text`.
   * @param {{ prompt: string, modelID: string, variant?: string, directory?: string | null, timeoutMs?: number, signal?: AbortSignal }} params
   * @returns {Promise<string>}
   */
  generateText(params) {
    const cwd = params.directory && fs.existsSync(params.directory) ? params.directory : process.cwd();
    const cfg = this._buildAgySpawnConfig({ cwd });
    if (!cfg) {
      return Promise.reject(new Error('agy executable not found on this machine'));
    }

    const realModelID = resolveRealAgyModelId(params.modelID, params.variant, { env: this.env });
    const timeoutMs = Number.isFinite(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : 55_000;

    return new Promise((resolve, reject) => {
      let settled = false;
      let deltaText = '';
      let timer = null;
      let client = null;

      const finish = (err, text) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (params.signal) params.signal.removeEventListener('abort', onAbort);
        client?.close(true);
        if (err) reject(err);
        else resolve(text ?? '');
      };

      const onAbort = () => {
        finish(new Error('agy-cli text generation aborted'));
      };
      if (params.signal) {
        if (params.signal.aborted) {
          onAbort();
          return;
        }
        params.signal.addEventListener('abort', onAbort, { once: true });
      }

      timer = setTimeout(() => {
        finish(new Error(`agy-cli text generation timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      client = new AgyAcpClient({
        agyBin: cfg.agyBin,
        args: cfg.args,
        cwd,
        env: cfg.childEnv,
        onNotification: (method, nParams) => {
          if (method !== 'session/update') return;
          const u = nParams?.update;
          if (u?.sessionUpdate === 'agent_message_chunk' && typeof u.content?.text === 'string') {
            deltaText += u.content.text;
          }
        },
        onClose: ({ code, stderr }) => {
          if (settled) return;
          if (code === 0 && deltaText) {
            finish(null, deltaText);
          } else {
            finish(new Error(stderr.trim() || `agy acp exited with code ${code}`));
          }
        },
      });

      void (async () => {
        try {
          await client.request(
            'initialize',
            {
              protocolVersion: 1,
              clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
            },
            20_000,
          );
          const created = await client.request('session/new', { cwd, mcpServers: [] }, 20_000);
          const sid = String(created.sessionId || '');
          await this._applySessionModel(client, sid, realModelID, params.variant);
          await client.request('session/prompt', {
            sessionId: sid,
            prompt: [{ type: 'text', text: String(params.prompt || '') }],
          });
          finish(null, deltaText);
        } catch (err) {
          finish(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  /** @param {string} sessionID */
  closeWatchersForParent(sessionID) {
    const queue = [sessionID];
    const visited = new Set();
    while (queue.length > 0) {
      const parentID = queue.shift();
      if (!parentID || visited.has(parentID)) continue;
      visited.add(parentID);
      for (const [cid, entry] of [...this.childWatchers.entries()]) {
        if (entry.parentSessionID !== parentID) continue;
        entry.watcher.close('cancelled', 'Parent session deleted');
        this.childWatchers.delete(cid);
        queue.push(cid);
      }
    }
  }

  /**
   * Interrupt an active `agy-cli` turn for `sessionID`.
   * @param {string} sessionID
   */
  interrupt(sessionID) {
    if (isAgyChildSessionID(sessionID)) {
      const entry = this.childWatchers.get(sessionID);
      if (!entry || entry.watcher.closed || !entry.watcher.turnBusy) return false;
      entry.watcher.close('cancelled', 'Stopped by user');
      this.childWatchers.delete(sessionID);
      return true;
    }
    this._clearPendingQueueOnInterrupt(sessionID);
    const starting = this.startingSessions.get(sessionID);
    if (starting) {
      starting.aborted = true;
      starting.steerAbort = false;
      starting.cancelSleep?.();
      starting.client?.close(true);
      const w = this.workers.get(sessionID);
      if (w) {
        w.interrupted = true;
        w.steered = false;
        if (w.acpSessionId) w.client.notify('session/cancel', { sessionId: w.acpSessionId });
      }
      return true;
    }
    const worker = this.workers.get(sessionID);
    if (!worker || !worker.busy) return false;
    worker.interrupted = true;
    worker.steered = false;
    if (worker.acpSessionId) {
      worker.client.notify('session/cancel', { sessionId: worker.acpSessionId });
    }
    if (!worker.cancelTimer) {
      worker.cancelTimer = setTimeout(() => {
        if (worker.busy) this._retireWorker(sessionID, true);
      }, CANCEL_FORCE_KILL_DELAY_MS);
      worker.cancelTimer.unref?.();
    }
    return true;
  }

  /**
   * Generate and persist a short session title after the first completed `agy-cli` turn.
   * @param {{ sessionID: string, modelID?: string, directory?: string | null, userText: string, assistantText: string }} params
   */
  _maybeAutoNameSession(params) {
    if (this.env.AGY_ROUTER_DISABLE_AUTO_TITLE === '1' || !this.renameSessionTitle) return;
    const { sessionID, userText, assistantText } = params;
    if (!userText.trim() || !assistantText.trim()) return;
    if (!this.store.needsAutoTitle(sessionID)) return;

    this.store.markAutoTitleState(sessionID, 'pending');
    const controller = new AbortController();
    this.autoTitleControllers.add(controller);

    void (async () => {
      try {
        const titleCfg = resolveTitleModelConfig({ sessionModelID: params.modelID, env: this.env });
        const raw = await this.generateText({
          prompt: buildAutoTitlePrompt({ userText, assistantText }),
          modelID: titleCfg.modelID,
          variant: titleCfg.variant,
          directory: params.directory,
          timeoutMs: 25_000,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        const title = extractTitleCandidate(raw);
        if (!title) {
          this.store.markAutoTitleState(sessionID, null);
          return;
        }
        const current = this.store.getSession(sessionID);
        if (!current || !isUntitledSessionTitle(current.title)) {
          this.store.markAutoTitleState(sessionID, 'done');
          return;
        }

        const effectiveDir = params.directory || current.directory || null;
        await this.renameSessionTitle({
          sessionID,
          title,
          directory: effectiveDir,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;

        this.store.setSessionTitle(sessionID, title);
        const now = Date.now();
        this.sseHub.broadcast({
          type: 'session.renamed',
          created: now,
          ...(effectiveDir ? { location: { directory: effectiveDir } } : {}),
          data: { sessionID, title },
        });
      } catch {
        const current = this.store.getSession(sessionID);
        if (current && current.autoTitleState === 'pending') {
          this.store.markAutoTitleState(sessionID, null);
        }
      } finally {
        this.autoTitleControllers.delete(controller);
      }
    })();
  }

  stopAll() {
    for (const ac of [...this.autoTitleControllers]) {
      ac.abort();
    }
    this.autoTitleControllers.clear();
    for (const entry of [...this.childWatchers.values()]) {
      if (!entry.watcher.closed) {
        entry.watcher.close(entry.watcher.turnBusy ? 'cancelled' : 'completed', 'Router stopped');
      }
    }
    this.childWatchers.clear();
    this.pendingTurnQueue.clear();
    for (const sid of [...this.workers.keys()]) {
      this._retireWorker(sid, true);
    }
  }
}

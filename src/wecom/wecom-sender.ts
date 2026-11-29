import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DownloadOutcome, IMessageSender } from '../bridge/message-sender.interface.js';
import type { OutboundKind, OutboundLedger } from '../bridge/outbound-ledger.js';
import type { CardState } from '../types.js';
import type { Logger } from '../utils/logger.js';
import { redactSensitive } from '../feishu/message-sender.js';
import {
  WECOM_MAX_MESSAGE_BYTES,
  WECOM_PUSH_CHUNK_BYTES,
  chunkByBytes,
  isTerminalStatus,
  renderCardMarkdown,
  renderNoticeMarkdown,
  renderQuestionMarkdown,
  truncateBytes,
  utf8Bytes,
} from './format.js';

/** Minimal frame shape we need from the SDK (headers.req_id is what replies key on). */
export interface WecomFrame {
  cmd?: string;
  headers: { req_id: string; [key: string]: unknown };
  body?: any;
}

export type WecomMediaType = 'file' | 'image' | 'voice' | 'video';

/**
 * The subset of `@wecom/aibot-node-sdk` WSClient this adapter uses. Declared
 * structurally so tests can pass a fake, and so an SDK minor bump can't
 * silently widen what we depend on.
 */
export interface WecomClientLike {
  replyStream(frame: WecomFrame, streamId: string, content: string, finish?: boolean): Promise<unknown>;
  replyStreamNonBlocking?(frame: WecomFrame, streamId: string, content: string, finish?: boolean): Promise<unknown>;
  sendMessage(chatid: string, body: any): Promise<unknown>;
  uploadMedia(buffer: Buffer, options: { type: WecomMediaType; filename: string }): Promise<{ media_id: string }>;
  sendMediaMessage(chatid: string, mediaType: WecomMediaType, mediaId: string): Promise<unknown>;
  updateTemplateCard(frame: WecomFrame, templateCard: any, userids?: string[]): Promise<unknown>;
  downloadFile(url: string, aesKey?: string): Promise<{ buffer: Buffer; filename?: string }>;
}

/**
 * How long an inbound callback frame stays usable for a stream reply. The
 * encrypted media URLs in it expire after 5 min and WeCom stops accepting
 * stream replies to stale callbacks, so we stay a bit under that.
 */
const FRAME_MAX_AGE_MS = 4.5 * 60 * 1000;

/**
 * A single stream message must finish within ~6 min of its first chunk
 * (WeCom ends it server-side afterwards). Long agent turns therefore close the
 * stream early with a "continuing" note and deliver the final answer as a new
 * proactive message.
 */
const STREAM_MAX_AGE_MS = 5 * 60 * 1000;

/** Media cache entries (eager-downloaded inbound attachments) live this long. */
const MEDIA_TTL_MS = 6 * 60 * 60 * 1000;

const MAX_HANDLES = 500;

/** WeCom temp-media upload limits (bytes). */
const LIMITS: Record<WecomMediaType, number> = {
  image: 10 * 1024 * 1024,
  voice: 2 * 1024 * 1024,
  video: 10 * 1024 * 1024,
  file: 20 * 1024 * 1024,
};

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif']);

interface StreamHandle {
  kind: 'stream';
  chatId: string;
  frame: WecomFrame;
  streamId: string;
  startedAt: number;
  lastContent: string;
}

interface PushHandle {
  kind: 'push';
  chatId: string;
  /** Set once the terminal state was delivered — later updates are ignored. */
  delivered: boolean;
}

interface QuestionHandle {
  kind: 'question';
  chatId: string;
  taskId: string;
}

type Handle = StreamHandle | PushHandle | QuestionHandle;

/** A conversation this bot has received messages from (WeCom has no "list my chats" API). */
export interface WecomKnownChat {
  chatId: string;
  chatType: 'group' | 'single';
  lastUserId: string;
  lastAt: number;
}

const MAX_KNOWN_CHATS = 200;

interface MediaEntry {
  filePath: string;
  fileName: string;
  ts: number;
}

/** Encodes an AskUserQuestion answer into a template_card button key. */
export function encodeAnswerKey(toolUseId: string, optionIndex: number): string {
  return `aq|${toolUseId}|${optionIndex}`;
}

export function decodeAnswerKey(key: string | undefined): { toolUseId: string; optionIndex: number } | undefined {
  if (!key) return undefined;
  const m = /^aq\|(.+)\|(\d+)$/.exec(key);
  if (!m) return undefined;
  return { toolUseId: m[1]!, optionIndex: Number(m[2]) };
}

/**
 * WeCom implementation of the platform-agnostic IMessageSender.
 *
 * Mapping (see docs/wecom.md for the full rationale):
 *   - sendCard / updateCard → one `stream` reply on the user's inbound message
 *     (updated in place, finish=true on complete/error). Without a fresh
 *     inbound frame (scheduled task, queued turn older than 4.5 min, stream
 *     past its lifetime) it degrades to proactive markdown pushes: a short
 *     "processing" placeholder, then the final answer once.
 *   - sendQuestionCard → `button_interaction` template card when there is a
 *     single question with ≤ 6 options; markdown list otherwise. Number
 *     replies always work too (same path as Feishu).
 *   - sendText / sendTextNotice → proactive markdown (chunked to 4000 bytes).
 *   - files / images / audio → uploadMedia (chunked WS upload) + send media.
 *   - downloadImage / downloadFile → copy from the eager-download cache that
 *     the event handler fills (WeCom media URLs expire after 5 minutes, and a
 *     queued turn can easily start later than that).
 */
export class WecomSenderAdapter implements IMessageSender {
  /** WeCom has no reply-to-message ping; the bridge's completion text would just duplicate the stream. */
  readonly skipCompletionNotice = true;

  private readonly handles = new Map<string, Handle>();
  private readonly inboundFrames = new Map<string, { frame: WecomFrame; ts: number }>();
  private readonly questionFrames = new Map<string, { frame: WecomFrame; ts: number }>();
  private readonly media = new Map<string, MediaEntry>();
  private readonly mediaDir: string;
  private readonly chats = new Map<string, WecomKnownChat>();
  private chatsSaveTimer: ReturnType<typeof setTimeout> | undefined;
  private seq = 0;

  constructor(
    private readonly client: WecomClientLike,
    private readonly logger: Logger,
    private readonly opts: {
      ledger?: OutboundLedger;
      botName?: string;
      workDir?: string;
      mediaDir?: string;
      /** JSON file persisting known chats across restarts. Unset = in-memory only. */
      chatsFile?: string;
      now?: () => number;
    } = {},
  ) {
    this.mediaDir = opts.mediaDir ?? path.join(os.tmpdir(), `luckagent-wecom-media-${os.userInfo().username}`, opts.botName ?? 'bot');
    this.loadChats();
  }

  // ---------------------------------------------------------------------------
  // Known chats (for the admin console's chat pickers)
  // ---------------------------------------------------------------------------

  private loadChats(): void {
    if (!this.opts.chatsFile) return;
    try {
      const list = JSON.parse(fs.readFileSync(this.opts.chatsFile, 'utf8')) as WecomKnownChat[];
      // File is most-recent-first; insert oldest first so Map order = recency.
      for (const c of [...list].reverse()) if (c?.chatId) this.chats.set(c.chatId, c);
    } catch {
      /* missing or corrupt → start empty */
    }
  }

  private scheduleSaveChats(): void {
    const file = this.opts.chatsFile;
    if (!file || this.chatsSaveTimer) return;
    this.chatsSaveTimer = setTimeout(() => {
      this.chatsSaveTimer = undefined;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(this.knownChats(), null, 2), { mode: 0o600 });
      } catch (err: any) {
        this.logger.debug({ err: err?.message }, '[wecom] saving known chats failed');
      }
    }, 2000);
    this.chatsSaveTimer.unref?.();
  }

  /** Record that a message arrived in this conversation. */
  noteChat(chatId: string, chatType: 'group' | 'single', userId: string): void {
    this.chats.delete(chatId); // re-insert → most recent last
    this.chats.set(chatId, { chatId, chatType, lastUserId: userId, lastAt: this.now() });
    while (this.chats.size > MAX_KNOWN_CHATS) {
      const oldest = this.chats.keys().next().value;
      if (oldest === undefined) break;
      this.chats.delete(oldest);
    }
    this.scheduleSaveChats();
  }

  /** Conversations seen so far, most recent first. */
  knownChats(): WecomKnownChat[] {
    return [...this.chats.values()].reverse(); // insertion order = recency (noteChat re-inserts)
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  private newId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${Date.now().toString(36)}${this.seq.toString(36)}${crypto.randomBytes(3).toString('hex')}`;
  }

  private remember(id: string, handle: Handle): void {
    this.handles.set(id, handle);
    if (this.handles.size > MAX_HANDLES) {
      const oldest = this.handles.keys().next().value;
      if (oldest !== undefined) this.handles.delete(oldest);
    }
  }

  private recordOutbound(messageId: string | undefined, chatId: string, kind: OutboundKind, fields: { text?: string; filePath?: string; fileName?: string } = {}): void {
    if (!messageId || !this.opts.ledger) return;
    try {
      this.opts.ledger.record({ messageId, botName: this.opts.botName ?? 'unknown', chatId, kind, ...fields });
    } catch {
      /* ledger is best-effort */
    }
  }

  // ---------------------------------------------------------------------------
  // Inbound bookkeeping (called by the event handler)
  // ---------------------------------------------------------------------------

  /** Remember the latest inbound callback frame of a chat so the next card can stream-reply to it. */
  rememberInboundFrame(chatId: string, frame: WecomFrame): void {
    this.inboundFrames.set(chatId, { frame, ts: this.now() });
  }

  /** Remember a template_card_event frame (updateTemplateCard must reply to it within 5 s). */
  rememberQuestionFrame(taskId: string, frame: WecomFrame): void {
    this.questionFrames.set(taskId, { frame, ts: this.now() });
  }

  /** Take (and consume) a fresh inbound frame for this chat, if any. */
  private takeInboundFrame(chatId: string): WecomFrame | undefined {
    const entry = this.inboundFrames.get(chatId);
    if (!entry) return undefined;
    this.inboundFrames.delete(chatId);
    if (this.now() - entry.ts > FRAME_MAX_AGE_MS) return undefined;
    return entry.frame;
  }

  /**
   * Eagerly download + decrypt an inbound attachment into the media cache.
   * Returns the cache key used as IncomingMessage.imageKey / fileKey.
   */
  async cacheInboundMedia(url: string, aesKey: string | undefined, fallbackName: string): Promise<{ key: string; fileName: string }> {
    this.pruneMedia();
    const { buffer, filename } = await this.client.downloadFile(url, aesKey);
    const key = this.newId('wm');
    const fileName = sanitizeFileName(filename || fallbackName);
    fs.mkdirSync(this.mediaDir, { recursive: true });
    const filePath = path.join(this.mediaDir, `${key}_${fileName}`);
    fs.writeFileSync(filePath, buffer);
    this.media.set(key, { filePath, fileName, ts: this.now() });
    return { key, fileName };
  }

  private pruneMedia(): void {
    const now = this.now();
    for (const [key, entry] of this.media) {
      if (now - entry.ts > MEDIA_TTL_MS) {
        this.media.delete(key);
        fs.rm(entry.filePath, { force: true }, () => {});
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Push helpers
  // ---------------------------------------------------------------------------

  private async pushMarkdown(chatId: string, markdown: string): Promise<boolean> {
    // Shared bridge code may emit Feishu mention tags (`<at user_id="…"></at>`);
    // WeCom would show them as raw text, so drop them.
    const safe = redactSensitive(markdown.replace(/<at\s[^>]*>\s*<\/at>\s*/g, ''));
    let ok = true;
    for (const chunk of chunkByBytes(safe, WECOM_PUSH_CHUNK_BYTES)) {
      try {
        await this.client.sendMessage(chatId, { msgtype: 'markdown', markdown: { content: chunk } });
      } catch (err: any) {
        ok = false;
        this.logger.warn({ chatId, err: err?.message ?? String(err) }, '[wecom] markdown push failed');
        break;
      }
    }
    return ok;
  }

  // ---------------------------------------------------------------------------
  // IMessageSender — cards
  // ---------------------------------------------------------------------------

  async sendCard(chatId: string, state: CardState): Promise<string | undefined> {
    const markdown = renderCardMarkdown(state);
    const terminal = isTerminalStatus(state.status);
    const frame = this.takeInboundFrame(chatId);

    if (frame) {
      const streamId = this.newId('stream');
      const handle: StreamHandle = { kind: 'stream', chatId, frame, streamId, startedAt: this.now(), lastContent: '' };
      const delivered = await this.writeStream(handle, markdown, terminal);
      if (delivered) {
        this.remember(streamId, handle);
        this.recordOutbound(streamId, chatId, 'card', { text: state.responseText || state.userPrompt });
        return streamId;
      }
      // Stream rejected (stale frame etc.) → fall through to push mode.
    }

    const id = this.newId('push');
    const handle: PushHandle = { kind: 'push', chatId, delivered: false };
    if (terminal) {
      handle.delivered = true;
      if (!(await this.pushMarkdown(chatId, markdown))) return undefined;
    } else if (state.status !== 'agent_activity') {
      const prompt = state.userPrompt ? `：${truncateBytes(state.userPrompt.replace(/\s+/g, ' '), 120)}` : '';
      await this.pushMarkdown(chatId, `**🔵 正在处理${prompt}**\n<font color="comment">完成后会把结果发到这里</font>`);
    }
    this.remember(id, handle);
    this.recordOutbound(id, chatId, 'card', { text: state.responseText || state.userPrompt });
    return id;
  }

  async updateCard(messageId: string, state: CardState): Promise<boolean> {
    const handle = this.handles.get(messageId);
    if (!handle) return false;
    const terminal = isTerminalStatus(state.status);
    const markdown = renderCardMarkdown(state);

    if (handle.kind === 'question') {
      return this.updateQuestionCard(messageId, state);
    }

    if (handle.kind === 'stream') {
      const expired = this.now() - handle.startedAt > STREAM_MAX_AGE_MS;
      if (!expired) {
        const ok = await this.writeStream(handle, markdown, terminal);
        if (ok) {
          if (terminal) this.opts.ledger?.updateText(messageId, state.responseText || '');
          return true;
        }
      } else {
        // Close the stream gracefully, then continue in push mode.
        await this.writeStream(handle, `${handle.lastContent || markdown}\n\n<font color="comment">⏳ 仍在处理，完成后结果会作为新消息发送</font>`, true, true);
      }
      const push: PushHandle = { kind: 'push', chatId: handle.chatId, delivered: false };
      this.handles.set(messageId, push);
      return this.updateCard(messageId, state);
    }

    // push mode: only the final state is delivered (messages can't be edited).
    if (!terminal || handle.delivered) return true;
    handle.delivered = true;
    const ok = await this.pushMarkdown(handle.chatId, markdown);
    if (ok) this.opts.ledger?.updateText(messageId, state.responseText || '');
    return ok;
  }

  /**
   * Write one stream frame. Over-long content is truncated for the stream; on
   * the final frame the full text is additionally pushed as follow-up messages
   * so nothing is lost. Returns false when WeCom rejected the stream.
   */
  private async writeStream(handle: StreamHandle, markdown: string, finish: boolean, force = false): Promise<boolean> {
    const safe = redactSensitive(markdown);
    const overflow = utf8Bytes(safe) > WECOM_MAX_MESSAGE_BYTES;
    const content = overflow
      ? truncateBytes(safe, WECOM_MAX_MESSAGE_BYTES - 200, '\n\n…（内容过长，完整内容见后续消息）')
      : safe;
    if (!finish && !force && content === handle.lastContent) return true;
    try {
      if (!finish && this.client.replyStreamNonBlocking) {
        const res = await this.client.replyStreamNonBlocking(handle.frame, handle.streamId, content, false);
        if (res === 'skipped') return true; // previous chunk still awaiting ack; next update carries the latest text
      } else {
        await this.client.replyStream(handle.frame, handle.streamId, content, finish);
      }
      handle.lastContent = content;
    } catch (err: any) {
      this.logger.warn({ chatId: handle.chatId, err: err?.message ?? String(err) }, '[wecom] stream reply failed');
      return false;
    }
    if (finish && overflow) await this.pushMarkdown(handle.chatId, markdown);
    return true;
  }

  async sendQuestionCard(chatId: string, state: CardState): Promise<string | undefined> {
    const pq = state.pendingQuestion;
    const q = pq?.questions.length === 1 ? pq.questions[0] : undefined;
    if (!pq || !q || q.multiSelect || q.options.length === 0 || q.options.length > 6) {
      const ok = await this.pushMarkdown(chatId, renderQuestionMarkdown(state) || renderCardMarkdown(state));
      if (!ok) return undefined;
      const id = this.newId('push');
      this.remember(id, { kind: 'push', chatId, delivered: true });
      return id;
    }
    const taskId = this.newId('aq').replace(/[^A-Za-z0-9_\-@]/g, '').slice(0, 120);
    const card = {
      card_type: 'button_interaction',
      main_title: { title: truncateBytes(q.header || '请选择', 60), desc: truncateBytes(q.question, 300) },
      sub_title_text: truncateBytes(
        q.options.map((o, i) => `${i + 1}. ${o.label}${o.description ? ` — ${o.description}` : ''}`).join('\n') + '\n\n也可以直接回复数字或文字',
        1000,
      ),
      button_list: q.options.map((o, i) => ({
        text: truncateBytes(o.label, 30, ''),
        style: i === 0 ? 1 : 2,
        key: encodeAnswerKey(pq.toolUseId, i),
      })),
      task_id: taskId,
    };
    try {
      await this.client.sendMessage(chatId, { msgtype: 'template_card', template_card: card });
    } catch (err: any) {
      this.logger.warn({ chatId, err: err?.message ?? String(err) }, '[wecom] template card failed; falling back to markdown');
      const ok = await this.pushMarkdown(chatId, renderQuestionMarkdown(state));
      if (!ok) return undefined;
    }
    const id = `card_${taskId}`;
    this.remember(id, { kind: 'question', chatId, taskId });
    this.recordOutbound(id, chatId, 'card', { text: `[提问卡] ${q.question}` });
    return id;
  }

  /**
   * WeCom only allows updating a template card within 5 s of a click event on
   * it. The event handler already flips the card to "已选择" right on click;
   * a later bridge-driven update is a no-op.
   */
  async updateQuestionCard(messageId: string, _state: CardState): Promise<boolean> {
    return this.handles.has(messageId);
  }

  /** Called by the event handler on a button click: replace the card with an "answered" notice. */
  async acknowledgeQuestionClick(frame: WecomFrame, taskId: string, label: string, userId?: string): Promise<void> {
    try {
      await this.client.updateTemplateCard(
        frame,
        { card_type: 'text_notice', main_title: { title: '✅ 已收到', desc: truncateBytes(label, 120) }, task_id: taskId },
        userId ? [userId] : undefined,
      );
    } catch (err: any) {
      this.logger.debug({ taskId, err: err?.message ?? String(err) }, '[wecom] updateTemplateCard failed');
    }
  }

  /** Resolve the button label of a question card for the click acknowledgement. */
  questionChatId(taskId: string): string | undefined {
    const h = this.handles.get(`card_${taskId}`);
    return h?.kind === 'question' ? h.chatId : undefined;
  }

  // ---------------------------------------------------------------------------
  // IMessageSender — text
  // ---------------------------------------------------------------------------

  async sendTextNotice(chatId: string, title: string, content: string): Promise<void> {
    const ok = await this.pushMarkdown(chatId, renderNoticeMarkdown(title, content));
    if (ok) this.recordOutbound(this.newId('notice'), chatId, 'notice', { text: `${title}\n${content}` });
  }

  /** Housekeeping alerts: like sendTextNotice, but throws when the push fails. */
  async sendAlert(chatId: string, title: string, content: string): Promise<void> {
    const ok = await this.pushMarkdown(chatId, renderNoticeMarkdown(title, content));
    if (!ok) throw new Error('企业微信推送失败（单聊需对方先和机器人聊过一次；群需机器人在群里）');
    this.recordOutbound(this.newId('notice'), chatId, 'notice', { text: `${title}\n${content}` });
  }

  async sendText(chatId: string, text: string): Promise<void> {
    const ok = await this.pushMarkdown(chatId, text);
    if (ok) this.recordOutbound(this.newId('text'), chatId, 'text', { text });
  }

  // ---------------------------------------------------------------------------
  // IMessageSender — media
  // ---------------------------------------------------------------------------

  private async uploadAndSend(chatId: string, filePath: string, fileName: string, type: WecomMediaType): Promise<boolean> {
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(filePath);
    } catch (err: any) {
      this.logger.warn({ filePath, err: err?.message }, '[wecom] cannot read outbound file');
      return false;
    }
    if (buffer.length > LIMITS[type]) {
      if (type !== 'file' && buffer.length <= LIMITS.file) return this.uploadAndSend(chatId, filePath, fileName, 'file');
      this.logger.warn({ filePath, size: buffer.length, type }, '[wecom] file exceeds WeCom media size limit');
      return false;
    }
    try {
      const { media_id } = await this.client.uploadMedia(buffer, { type, filename: fileName });
      await this.client.sendMediaMessage(chatId, type, media_id);
      this.recordOutbound(this.newId(type), chatId, type === 'image' ? 'image' : type === 'voice' ? 'audio' : 'file', { filePath, fileName });
      return true;
    } catch (err: any) {
      this.logger.warn({ chatId, filePath, type, err: err?.message ?? String(err) }, '[wecom] media send failed');
      return false;
    }
  }

  async sendImageFile(chatId: string, filePath: string): Promise<boolean> {
    const name = path.basename(filePath);
    const type: WecomMediaType = IMAGE_EXTS.has(path.extname(name).toLowerCase()) ? 'image' : 'file';
    return this.uploadAndSend(chatId, filePath, name, type);
  }

  async sendLocalFile(chatId: string, filePath: string, fileName: string): Promise<boolean> {
    return this.uploadAndSend(chatId, filePath, fileName, 'file');
  }

  /** WeCom voice messages must be AMR; everything else goes out as a file attachment. */
  async sendAudioFile(chatId: string, filePath: string, fileName?: string): Promise<boolean> {
    const name = fileName ?? path.basename(filePath);
    const type: WecomMediaType = path.extname(name).toLowerCase() === '.amr' ? 'voice' : 'file';
    return this.uploadAndSend(chatId, filePath, name, type);
  }

  private copyCached(key: string, savePath: string): DownloadOutcome {
    const entry = this.media.get(key);
    if (!entry) return { ok: false, reason: '企业微信附件已过期或未能下载（链接 5 分钟内有效）' };
    try {
      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      fs.copyFileSync(entry.filePath, savePath);
      return true;
    } catch (err: any) {
      return { ok: false, reason: `保存附件失败：${err?.message ?? String(err)}` };
    }
  }

  async downloadImage(_messageId: string, imageKey: string, savePath: string): Promise<DownloadOutcome> {
    return this.copyCached(imageKey, savePath);
  }

  async downloadFile(_messageId: string, fileKey: string, savePath: string): Promise<DownloadOutcome> {
    return this.copyCached(fileKey, savePath);
  }
}

function sanitizeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex -- strip control chars from untrusted file names
  const base = path.basename(name).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
  return base || 'file';
}

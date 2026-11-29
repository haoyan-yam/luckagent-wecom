/**
 * WeCom (企业微信) 智能机器人 inbound pipeline: SDK callback frame → IncomingMessage.
 *
 * Notes on the WeCom model (vs. Feishu):
 *   - In groups the bot only receives messages that @mention it, so there is
 *     no mention gating here (WeCom does it server-side).
 *   - Single chats have no chatid; the user's userid is the conversation id
 *     (aibot_send_msg accepts it as `chatid`).
 *   - Media URLs are AES-encrypted and expire after 5 minutes → attachments
 *     are downloaded eagerly, before the message is handed to the bridge.
 *   - Quote-replies carry the quoted content inline (`body.quote`), so it is
 *     injected directly into the prompt instead of being fetched later.
 */
import type { BotConfigBase } from '../config.js';
import type { IncomingMessage } from '../types.js';
import type { Logger } from '../utils/logger.js';
import { decodeAnswerKey, type WecomFrame, type WecomSenderAdapter } from './wecom-sender.js';

export interface WecomAccessConfig extends Pick<BotConfigBase, 'name'> {
  /** Display names the bot is @-mentioned by (default: the bot name). Matched case-insensitively. */
  mentionNames?: string[];
  groupOnly?: boolean;
  groupOnlyAllowUsers?: string[];
  allowUsers?: string[];
}

export interface WecomCardActionEvent {
  chatId: string;
  userId: string;
  messageId: string;
  value: Record<string, unknown>;
}

type MediaRef = { url: string; aeskey?: string };

const PROCESSED_TTL_MS = 10 * 60 * 1000;
const processed = new Map<string, number>();

function isDuplicate(id: string): boolean {
  const now = Date.now();
  if (processed.size > 500) {
    for (const [k, ts] of processed) if (now - ts > PROCESSED_TTL_MS) processed.delete(k);
  }
  const seen = processed.get(id);
  if (seen !== undefined && now - seen < PROCESSED_TTL_MS) return true;
  processed.set(id, now);
  return false;
}

/** Test hook. */
export function resetWecomDedupe(): void {
  processed.clear();
}

/** Strip leading @mentions ("@机器人 帮我…" → "帮我…"). `\s` also covers the U+2005 WeCom puts after mentions. */
export function stripLeadingMentions(text: string): string {
  return text.replace(/^(\s*@\S+\s+)+/u, '').trim();
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Remove @mentions of the bot itself anywhere in the text ("这个图片@Luckbot",
 * "@Luckbot 看下"), case-insensitively. Mentions of other people are kept —
 * they can carry meaning ("@张三 的方案").
 */
export function stripBotMentions(text: string, names: string[]): string {
  let out = text;
  for (const name of names.map((n) => n.trim()).filter(Boolean)) {
    // Not preceded by ASCII word chars (emails: a@luckbot.com) — CJK text right
    // before the @ is fine ("这个图片@Luckbot"); not followed by more name/domain.
    const re = new RegExp(`(?<![A-Za-z0-9._%+-])@${escapeRegExp(name)}(?![\\p{L}\\p{N}_-]|\\.[A-Za-z0-9])\\s*`, 'giu');
    out = out.replace(re, ' ');
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim();
}

/** Conversation id: group chatid, or the sender's userid for single chats. */
export function wecomChatId(body: { chattype?: string; chatid?: string; from?: { userid?: string } }): string | undefined {
  return body.chattype === 'group' ? body.chatid : body.from?.userid;
}

function quoteToText(quote: any): { text?: string; media: Array<{ ref: MediaRef; kind: 'image' | 'file' }> } {
  const media: Array<{ ref: MediaRef; kind: 'image' | 'file' }> = [];
  if (!quote) return { media };
  let text: string | undefined;
  switch (quote.msgtype) {
    case 'text':
      text = quote.text?.content;
      break;
    case 'voice':
      text = quote.voice?.content;
      break;
    case 'mixed':
      text = (quote.mixed?.msg_item ?? [])
        .map((it: any) => {
          if (it.msgtype === 'image' && it.image?.url) media.push({ ref: it.image, kind: 'image' });
          return it.msgtype === 'text' ? it.text?.content : '';
        })
        .filter(Boolean)
        .join('\n');
      break;
    case 'image':
      if (quote.image?.url) media.push({ ref: quote.image, kind: 'image' });
      text = '[图片]';
      break;
    case 'file':
      if (quote.file?.url) media.push({ ref: quote.file, kind: 'file' });
      text = '[文件]';
      break;
  }
  return { text, media };
}

/**
 * Parse a message callback frame into an IncomingMessage (downloading media).
 * Returns undefined when the message should be ignored.
 */
export async function parseWecomMessage(
  frame: WecomFrame,
  config: WecomAccessConfig,
  sender: Pick<WecomSenderAdapter, 'cacheInboundMedia' | 'sendText'>,
  logger: Logger,
): Promise<IncomingMessage | undefined> {
  const body = frame.body ?? {};
  const msgId: string | undefined = body.msgid;
  const userId: string | undefined = body.from?.userid;
  const chatId = wecomChatId(body);
  if (!msgId || !userId || !chatId) {
    logger.warn({ msgId, hasUser: !!userId, chattype: body.chattype }, '[wecom] message missing msgid/userid/chatid');
    return undefined;
  }
  if (isDuplicate(msgId)) {
    logger.debug({ msgId }, '[wecom] duplicate delivery ignored');
    return undefined;
  }

  const isGroup = body.chattype === 'group';
  if (config.allowUsers?.length && !config.allowUsers.includes(userId)) {
    logger.info({ chatId, userId }, '[wecom] user not in allowUsers — ignoring');
    return undefined;
  }
  if (config.groupOnly && !isGroup && !config.groupOnlyAllowUsers?.includes(userId)) {
    logger.info({ chatId, userId }, '[wecom] groupOnly mode: ignoring single chat');
    await sender.sendText(chatId, '你好，我只在项目群里工作，请到对应的群里 @我 使用 🙂').catch(() => {});
    return undefined;
  }

  let text = '';
  const media: Array<{ ref: MediaRef; kind: 'image' | 'file'; name?: string }> = [];

  switch (body.msgtype) {
    case 'text':
      text = body.text?.content ?? '';
      break;
    case 'voice':
      text = body.voice?.content ?? '';
      break;
    case 'image':
      if (body.image?.url) media.push({ ref: body.image, kind: 'image' });
      break;
    case 'file':
      if (body.file?.url) media.push({ ref: body.file, kind: 'file' });
      break;
    case 'video':
      if (body.video?.url) media.push({ ref: body.video, kind: 'file', name: 'video.mp4' });
      break;
    case 'mixed':
      for (const it of body.mixed?.msg_item ?? []) {
        if (it.msgtype === 'text' && it.text?.content) text += (text ? '\n' : '') + it.text.content;
        if (it.msgtype === 'image' && it.image?.url) media.push({ ref: it.image, kind: 'image' });
      }
      break;
    default:
      logger.debug({ msgtype: body.msgtype }, '[wecom] unsupported message type');
      return undefined;
  }

  text = stripLeadingMentions(stripBotMentions(text, config.mentionNames?.length ? config.mentionNames : [config.name]));

  const quote = quoteToText(body.quote);
  if (quote.text) {
    const quoted = quote.text.split('\n').map((l) => `> ${l}`).join('\n');
    text = `[引用消息]\n${quoted}\n\n${text}`.trim();
  }
  media.push(...quote.media);

  // Eager download (URLs expire in 5 min; the turn may be queued longer).
  const downloaded: Array<{ kind: 'image' | 'file'; key: string; fileName: string }> = [];
  const failures: string[] = [];
  for (const m of media) {
    try {
      const fallback = m.name ?? (m.kind === 'image' ? 'image.jpg' : 'file');
      const { key, fileName } = await sender.cacheInboundMedia(m.ref.url, m.ref.aeskey, fallback);
      downloaded.push({ kind: m.kind, key, fileName });
    } catch (err: any) {
      logger.warn({ msgId, kind: m.kind, err: err?.message ?? String(err) }, '[wecom] attachment download failed');
      failures.push(m.kind === 'image' ? '图片' : '文件');
    }
  }

  const firstImage = downloaded.find((d) => d.kind === 'image');
  const firstFile = downloaded.find((d) => d.kind === 'file');
  const rest = downloaded.filter((d) => d !== firstImage && d !== firstFile);

  if (!text) {
    if (firstImage) text = '请分析这张图片';
    else if (firstFile) text = '请分析这个文件';
  }
  if (failures.length) {
    text += `\n\n(Note: ${failures.length} 个附件（${failures.join('、')}）下载失败，请告诉用户重新发送。)`;
  }
  if (!text.trim()) {
    logger.debug({ msgId }, '[wecom] empty message');
    return undefined;
  }

  logger.info(
    { chatId, userId, chatType: body.chattype, msgtype: body.msgtype, text: text.slice(0, 100), media: downloaded.length },
    '[wecom] received message',
  );

  return {
    messageId: msgId,
    chatId,
    chatType: isGroup ? 'group' : 'p2p',
    userId,
    text,
    timestamp: body.create_time ? Number(body.create_time) * (String(body.create_time).length <= 10 ? 1000 : 1) : Date.now(),
    ...(firstImage ? { imageKey: firstImage.key } : {}),
    ...(firstFile ? { fileKey: firstFile.key, fileName: firstFile.fileName } : {}),
    ...(rest.length
      ? {
          extraMedia: rest.map((d) =>
            d.kind === 'image' ? { messageId: msgId, imageKey: d.key } : { messageId: msgId, fileKey: d.key, fileName: d.fileName },
          ),
        }
      : {}),
  };
}

/** Wire SDK events to the bridge. `client` is the SDK WSClient (EventEmitter). */
export function attachWecomHandlers(opts: {
  client: { on(event: string, fn: (...args: any[]) => void): unknown };
  config: WecomAccessConfig;
  sender: WecomSenderAdapter;
  logger: Logger;
  onMessage: (msg: IncomingMessage) => void;
  onCardAction: (event: WecomCardActionEvent) => void;
}): void {
  const { client, config, sender, logger, onMessage, onCardAction } = opts;

  client.on('message', (frame: WecomFrame) => {
    const body = frame.body ?? {};
    const chatId = wecomChatId(body);
    if (chatId) {
      sender.rememberInboundFrame(chatId, frame);
      if (body.from?.userid) sender.noteChat(chatId, body.chattype === 'group' ? 'group' : 'single', body.from.userid);
    }
    parseWecomMessage(frame, config, sender, logger)
      .then((msg) => {
        if (msg) onMessage(msg);
      })
      .catch((err) => logger.error({ err }, '[wecom] error handling message'));
  });

  client.on('event.template_card_event', (frame: WecomFrame) => {
    try {
      const body = frame.body ?? {};
      const ev = body.event ?? {};
      const eventKey: string | undefined = ev.event_key ?? ev.template_card_event?.event_key;
      const taskId: string | undefined = ev.task_id ?? ev.template_card_event?.task_id;
      const userId: string | undefined = body.from?.userid;
      const answer = decodeAnswerKey(eventKey);
      if (!answer || !taskId || !userId) {
        logger.debug({ eventKey, taskId }, '[wecom] template card event not for us');
        return;
      }
      const chatId = wecomChatId(body) ?? sender.questionChatId(taskId);
      if (!chatId) return;
      sender.rememberQuestionFrame(taskId, frame);
      void sender.acknowledgeQuestionClick(frame, taskId, `已选择第 ${answer.optionIndex + 1} 项`, userId);
      onCardAction({
        chatId,
        userId,
        messageId: `card_${taskId}`,
        value: { action: 'answer_question', toolUseId: answer.toolUseId, optionIndex: answer.optionIndex },
      });
    } catch (err) {
      logger.error({ err }, '[wecom] error handling template card event');
    }
  });

  client.on('event.enter_chat', () => {
    logger.debug({ bot: config.name }, '[wecom] user entered single chat');
  });
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CardState } from '../src/types.js';
import { WecomSenderAdapter, decodeAnswerKey, encodeAnswerKey, type WecomClientLike, type WecomFrame } from '../src/wecom/wecom-sender.js';
import { attachWecomHandlers, parseWecomMessage, resetWecomDedupe, stripLeadingMentions, wecomChatId } from '../src/wecom/event-handler.js';
import { chunkByBytes, renderCardMarkdown, truncateBytes, utf8Bytes } from '../src/wecom/format.js';
import { loadAppConfig, wecomBotFromJson } from '../src/config.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger } as any;

function fakeClient(overrides: Partial<WecomClientLike> = {}) {
  return {
    replyStream: vi.fn().mockResolvedValue({}),
    replyStreamNonBlocking: vi.fn().mockResolvedValue({}),
    sendMessage: vi.fn().mockResolvedValue({}),
    uploadMedia: vi.fn().mockResolvedValue({ media_id: 'mid_1' }),
    sendMediaMessage: vi.fn().mockResolvedValue({}),
    updateTemplateCard: vi.fn().mockResolvedValue({}),
    downloadFile: vi.fn().mockResolvedValue({ buffer: Buffer.from('hello'), filename: 'report.pdf' }),
    ...overrides,
  };
}

const frame = (body: Record<string, unknown>, reqId = 'req_1'): WecomFrame => ({ cmd: 'aibot_msg_callback', headers: { req_id: reqId }, body });

const running: CardState = { status: 'running', userPrompt: 'hi', responseText: 'partial', toolCalls: [{ name: 'Bash', detail: 'ls', status: 'running' }] };
const done: CardState = { status: 'complete', userPrompt: 'hi', responseText: 'final answer', toolCalls: [], durationMs: 1200, model: 'claude-opus-5-5' };

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-test-'));
  resetWecomDedupe();
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe('wecom format helpers', () => {
  it('truncates and chunks on UTF-8 byte budgets without splitting code points', () => {
    const zh = '企业微信'.repeat(100); // 3 bytes per char
    const t = truncateBytes(zh, 31, '…');
    expect(utf8Bytes(t)).toBeLessThanOrEqual(31);
    const chunks = chunkByBytes(`${zh}\n${zh}\nshort`, 500);
    expect(chunks.every((c) => utf8Bytes(c) <= 500)).toBe(true);
    expect(chunks.join('').replace(/\n/g, '')).toBe(`${zh}${zh}short`);
  });

  it('shows tool lines while running and only the answer + stats when complete', () => {
    expect(renderCardMarkdown(running)).toContain('`Bash`');
    const final = renderCardMarkdown(done);
    expect(final).toContain('final answer');
    expect(final).not.toContain('Bash');
    expect(final).toContain('opus-5-5');
  });

  it('round-trips AskUserQuestion button keys', () => {
    expect(decodeAnswerKey(encodeAnswerKey('toolu_|x', 3))).toEqual({ toolUseId: 'toolu_|x', optionIndex: 3 });
    expect(decodeAnswerKey('other')).toBeUndefined();
  });
});

describe('WecomSenderAdapter cards', () => {
  it('streams a card as a reply to the latest inbound frame and finishes on complete', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    const f = frame({ msgid: 'm1' });
    s.rememberInboundFrame('chat1', f);

    const id = await s.sendCard('chat1', { ...running, status: 'thinking' });
    expect(id).toMatch(/^stream_/);
    expect(client.replyStreamNonBlocking).toHaveBeenCalledWith(f, id, expect.any(String), false);

    await s.updateCard(id!, running);
    expect(client.replyStreamNonBlocking).toHaveBeenCalledTimes(2);

    await s.updateCard(id!, done);
    expect(client.replyStream).toHaveBeenCalledWith(f, id, expect.stringContaining('final answer'), true);
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('uses each inbound frame only once; the next card falls back to proactive push', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    s.rememberInboundFrame('chat1', frame({ msgid: 'm1' }));
    await s.sendCard('chat1', running);

    const id2 = await s.sendCard('chat1', running);
    expect(id2).toMatch(/^push_/);
    expect(client.sendMessage).toHaveBeenCalledTimes(1); // placeholder
    await s.updateCard(id2!, running); // non-terminal: nothing sent
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
    await s.updateCard(id2!, done);
    await s.updateCard(id2!, done); // delivered once only
    expect(client.sendMessage).toHaveBeenCalledTimes(2);
    expect(client.sendMessage.mock.calls[1]![1].markdown.content).toContain('final answer');
  });

  it('ignores stale inbound frames', async () => {
    let now = 1_000_000;
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp, now: () => now });
    s.rememberInboundFrame('chat1', frame({ msgid: 'm1' }));
    now += 5 * 60 * 1000;
    const id = await s.sendCard('chat1', done);
    expect(id).toMatch(/^push_/);
    expect(client.replyStream).not.toHaveBeenCalled();
  });

  it('closes a long-running stream and delivers the final answer as a new message', async () => {
    let now = 1_000_000;
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp, now: () => now });
    s.rememberInboundFrame('chat1', frame({ msgid: 'm1' }));
    const id = await s.sendCard('chat1', running);
    now += 6 * 60 * 1000;
    await s.updateCard(id!, done);
    expect(client.replyStream).toHaveBeenCalledWith(expect.anything(), id, expect.stringContaining('仍在处理'), true);
    expect(client.sendMessage).toHaveBeenCalledWith('chat1', { msgtype: 'markdown', markdown: { content: expect.stringContaining('final answer') } });
  });

  it('falls back to push when the stream reply is rejected', async () => {
    const client = fakeClient({ replyStream: vi.fn().mockRejectedValue(new Error('errcode=40008')) });
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    s.rememberInboundFrame('chat1', frame({ msgid: 'm1' }));
    const id = await s.sendCard('chat1', done);
    expect(id).toMatch(/^push_/);
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('pushes the full text after the stream when the answer exceeds the 20KB limit', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    s.rememberInboundFrame('chat1', frame({ msgid: 'm1' }));
    const long = '长'.repeat(10_000); // 30 KB
    await s.sendCard('chat1', { ...done, responseText: long });
    const streamed = client.replyStream.mock.calls[0]![2] as string;
    expect(utf8Bytes(streamed)).toBeLessThanOrEqual(20_480);
    expect(streamed).toContain('完整内容见后续消息');
    const pushed = client.sendMessage.mock.calls.map((c: any[]) => c[1].markdown.content).join('');
    expect(pushed.length).toBeGreaterThanOrEqual(10_000);
  });

  it('redacts secrets before sending', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    await s.sendText('chat1', 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789');
    expect(client.sendMessage.mock.calls[0]![1].markdown.content).not.toContain('abcdefghijklmnopqrstuvwxyz0123456789');
  });
});

describe('WecomSenderAdapter question cards', () => {
  const q: CardState = {
    status: 'waiting_for_input',
    userPrompt: 'x',
    responseText: '',
    toolCalls: [],
    pendingQuestion: {
      toolUseId: 'toolu_1',
      questions: [{ question: 'Pick one', header: 'Choice', multiSelect: false, options: [{ label: 'A', description: 'first' }, { label: 'B', description: 'second' }] }],
    },
  };

  it('sends a button_interaction template card whose keys encode the answer', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    const id = await s.sendQuestionCard('chat1', q);
    expect(id).toMatch(/^card_/);
    const body = client.sendMessage.mock.calls[0]![1];
    expect(body.msgtype).toBe('template_card');
    expect(body.template_card.card_type).toBe('button_interaction');
    expect(body.template_card.button_list.map((b: any) => decodeAnswerKey(b.key))).toEqual([
      { toolUseId: 'toolu_1', optionIndex: 0 },
      { toolUseId: 'toolu_1', optionIndex: 1 },
    ]);
    expect(body.template_card.task_id).toMatch(/^[A-Za-z0-9_\-@]+$/);
  });

  it('falls back to a markdown list for multi-select questions', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    const multi = { ...q, pendingQuestion: { ...q.pendingQuestion!, questions: [{ ...q.pendingQuestion!.questions[0]!, multiSelect: true }] } };
    await s.sendQuestionCard('chat1', multi);
    expect(client.sendMessage.mock.calls[0]![1].msgtype).toBe('markdown');
    expect(client.sendMessage.mock.calls[0]![1].markdown.content).toContain('**1.** A');
  });

  it('routes a button click to the bridge as an answer_question card action', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    const id = await s.sendQuestionCard('user_a', q);
    const taskId = id!.slice('card_'.length);
    const handlers: Record<string, (f: WecomFrame) => void> = {};
    const onCardAction = vi.fn();
    attachWecomHandlers({ client: { on: (e: string, fn: any) => { handlers[e] = fn; } }, config: { name: 'b' }, sender: s, logger, onMessage: vi.fn(), onCardAction });
    const key = client.sendMessage.mock.calls[0]![1].template_card.button_list[1].key;
    handlers['event.template_card_event']!({
      cmd: 'aibot_event_callback',
      headers: { req_id: 'ev1' },
      body: { msgtype: 'event', chattype: 'single', from: { userid: 'user_a' }, event: { eventtype: 'template_card_event', event_key: key, task_id: taskId } },
    });
    expect(onCardAction).toHaveBeenCalledWith({ chatId: 'user_a', userId: 'user_a', messageId: id, value: { action: 'answer_question', toolUseId: 'toolu_1', optionIndex: 1 } });
    expect(client.updateTemplateCard).toHaveBeenCalled();
  });
});

describe('WecomSenderAdapter media', () => {
  it('uploads and sends images and files', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    const img = path.join(tmp, 'a.png');
    fs.writeFileSync(img, 'png');
    expect(await s.sendImageFile('chat1', img)).toBe(true);
    expect(client.uploadMedia).toHaveBeenCalledWith(expect.any(Buffer), { type: 'image', filename: 'a.png' });
    expect(client.sendMediaMessage).toHaveBeenCalledWith('chat1', 'image', 'mid_1');

    const mp3 = path.join(tmp, 'v.mp3');
    fs.writeFileSync(mp3, 'mp3');
    await s.sendAudioFile('chat1', mp3);
    expect(client.uploadMedia).toHaveBeenLastCalledWith(expect.any(Buffer), { type: 'file', filename: 'v.mp3' });
  });

  it('serves downloads from the eager media cache, and reports expired keys', async () => {
    const client = fakeClient();
    const s = new WecomSenderAdapter(client, logger, { mediaDir: tmp });
    const { key, fileName } = await s.cacheInboundMedia('https://x', 'aes', 'fallback');
    expect(fileName).toBe('report.pdf');
    const dest = path.join(tmp, 'out', 'r.pdf');
    expect(await s.downloadFile('m', key, dest)).toBe(true);
    expect(fs.readFileSync(dest, 'utf8')).toBe('hello');
    const miss = await s.downloadImage('m', 'nope', dest);
    expect(miss).toMatchObject({ ok: false });
  });
});

describe('parseWecomMessage', () => {
  function sender() {
    return new WecomSenderAdapter(fakeClient(), logger, { mediaDir: tmp });
  }

  it('maps single and group chats to conversation ids', () => {
    expect(wecomChatId({ chattype: 'single', from: { userid: 'u1' } })).toBe('u1');
    expect(wecomChatId({ chattype: 'group', chatid: 'g1', from: { userid: 'u1' } })).toBe('g1');
    expect(stripLeadingMentions('@机器人 /reset')).toBe('/reset');
    expect(stripLeadingMentions('@bot hello @someone')).toBe('hello @someone');
  });

  it('parses group text, strips the mention and de-duplicates', async () => {
    const s = sender();
    const f = frame({ msgid: 'm1', chattype: 'group', chatid: 'g1', from: { userid: 'u1' }, msgtype: 'text', text: { content: '@Luck 你好' } });
    const msg = await parseWecomMessage(f, { name: 'b' }, s, logger);
    expect(msg).toMatchObject({ messageId: 'm1', chatId: 'g1', chatType: 'group', userId: 'u1', text: '你好' });
    expect(await parseWecomMessage(f, { name: 'b' }, s, logger)).toBeUndefined();
  });

  it('downloads files eagerly and exposes them as fileKey/fileName', async () => {
    const s = sender();
    const msg = await parseWecomMessage(
      frame({ msgid: 'm2', chattype: 'single', from: { userid: 'u1' }, msgtype: 'file', file: { url: 'https://f', aeskey: 'k' } }),
      { name: 'b' }, s, logger,
    );
    expect(msg?.chatType).toBe('p2p');
    expect(msg?.fileName).toBe('report.pdf');
    expect(msg?.text).toBe('请分析这个文件');
    expect(await s.downloadFile('m2', msg!.fileKey!, path.join(tmp, 'x'))).toBe(true);
  });

  it('handles mixed messages and quotes', async () => {
    const s = sender();
    const msg = await parseWecomMessage(
      frame({
        msgid: 'm3', chattype: 'single', from: { userid: 'u1' }, msgtype: 'mixed',
        mixed: { msg_item: [{ msgtype: 'text', text: { content: '看看这两张' } }, { msgtype: 'image', image: { url: 'a' } }, { msgtype: 'image', image: { url: 'b' } }] },
        quote: { msgtype: 'text', text: { content: '上一条' } },
      }),
      { name: 'b' }, s, logger,
    );
    expect(msg?.text).toContain('> 上一条');
    expect(msg?.text).toContain('看看这两张');
    expect(msg?.imageKey).toBeTruthy();
    expect(msg?.extraMedia).toHaveLength(1);
  });

  it('enforces allowUsers and groupOnly', async () => {
    const s = sender();
    const base = { chattype: 'single', from: { userid: 'u1' }, msgtype: 'text', text: { content: 'hi' } };
    expect(await parseWecomMessage(frame({ ...base, msgid: 'a1' }), { name: 'b', allowUsers: ['boss'] }, s, logger)).toBeUndefined();
    expect(await parseWecomMessage(frame({ ...base, msgid: 'a2' }), { name: 'b', groupOnly: true }, s, logger)).toBeUndefined();
    expect(await parseWecomMessage(frame({ ...base, msgid: 'a3' }), { name: 'b', groupOnly: true, groupOnlyAllowUsers: ['u1'] }, s, logger)).toBeDefined();
  });
});

describe('wecom config', () => {
  it('parses wecomBots entries from bots.json', () => {
    const file = path.join(tmp, 'bots.json');
    fs.writeFileSync(file, JSON.stringify({
      feishuBots: [{ name: 'f1', feishuAppId: 'a', feishuAppSecret: 's', defaultWorkingDirectory: tmp }],
      wecomBots: [{ name: 'w1', wecomBotId: 'bid', wecomSecret: 'sec', defaultWorkingDirectory: tmp, allowUsers: ['u1'], engine: 'deepseek' }],
    }));
    vi.stubEnv('BOTS_CONFIG', file);
    const cfg = loadAppConfig();
    expect(cfg.feishuBots.map((b) => b.name)).toEqual(['f1']);
    expect(cfg.wecomBots).toHaveLength(1);
    expect(cfg.wecomBots[0]).toMatchObject({ name: 'w1', engine: 'deepseek', allowUsers: ['u1'], wecom: { botId: 'bid', secret: 'sec' } });
    expect(cfg.wecomBots[0]!.claude.defaultWorkingDirectory).toBe(tmp);
  });

  it('rejects entries without credentials', () => {
    expect(() => wecomBotFromJson({ name: 'w', wecomBotId: '', wecomSecret: '', defaultWorkingDirectory: tmp })).toThrow(/wecomBotId/);
  });
});

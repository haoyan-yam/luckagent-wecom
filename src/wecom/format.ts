/**
 * CardState → WeCom (企业微信) markdown rendering + UTF-8 byte-budget helpers.
 *
 * WeCom 智能机器人 has no editable rich card like Feishu's interactive card.
 * The closest analogue is the **stream** reply (`msgtype: stream`): one message
 * whose content is replaced in place until `finish: true`. So a CardState is
 * rendered to a single markdown string, and every updateCard re-sends the whole
 * string. Limits that shape this file:
 *   - stream / markdown content: max 20480 bytes (UTF-8), see SDK typings.
 *   - template_card button text: ~10 chars recommended, ≤ 6 buttons.
 */
import type { CardState, CardStatus } from '../types.js';
import { formatBackgroundSection, truncate } from '../feishu/card-builder-utils.js';

/** Hard byte limit for one stream/markdown message (SDK: 20480). Keep headroom. */
export const WECOM_MAX_MESSAGE_BYTES = 20000;

/** Chunk size for proactive (aibot_send_msg) markdown pushes. */
export const WECOM_PUSH_CHUNK_BYTES = 4000;

const STATUS_LABEL: Record<CardStatus, string> = {
  thinking: '🔵 思考中…',
  running: '🔵 处理中…',
  complete: '🟢 完成',
  error: '🔴 出错',
  waiting_for_input: '🟡 等待你的回复',
  agent_activity: '🔵 Agent 动态',
};

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/** Truncate to at most `maxBytes` UTF-8 bytes without splitting a code point. */
export function truncateBytes(text: string, maxBytes: number, suffix = '…'): string {
  if (utf8Bytes(text) <= maxBytes) return text;
  const budget = Math.max(0, maxBytes - utf8Bytes(suffix));
  let out = '';
  let used = 0;
  for (const ch of text) {
    const b = utf8Bytes(ch);
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return out + suffix;
}

/**
 * Split text into chunks of at most `maxBytes` UTF-8 bytes, preferring to
 * break on newlines so markdown blocks stay mostly intact.
 */
export function chunkByBytes(text: string, maxBytes: number = WECOM_PUSH_CHUNK_BYTES): string[] {
  if (!text) return [];
  if (utf8Bytes(text) <= maxBytes) return [text];
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    if (current) chunks.push(current);
    current = '';
  };
  for (const line of text.split('\n')) {
    const candidate = current ? `${current}\n${line}` : line;
    if (utf8Bytes(candidate) <= maxBytes) {
      current = candidate;
      continue;
    }
    flush();
    if (utf8Bytes(line) <= maxBytes) {
      current = line;
      continue;
    }
    // A single over-long line: hard-split by code points.
    let piece = '';
    for (const ch of line) {
      if (utf8Bytes(piece + ch) > maxBytes) {
        chunks.push(piece);
        piece = '';
      }
      piece += ch;
    }
    current = piece;
  }
  flush();
  return chunks;
}

export function isTerminalStatus(status: CardStatus): boolean {
  return status === 'complete' || status === 'error';
}

function statsLine(state: CardState): string | null {
  if (!isTerminalStatus(state.status)) return null;
  const parts: string[] = [];
  if (state.model) parts.push(state.model.replace(/^claude-/, ''));
  if (state.durationMs !== undefined) parts.push(`${(state.durationMs / 1000).toFixed(1)}s`);
  if (state.sessionCostUsd != null) parts.push(`$${state.sessionCostUsd.toFixed(2)}`);
  return parts.length ? `<font color="comment">${parts.join(' · ')}</font>` : null;
}

/**
 * Render a CardState as WeCom markdown. Status/tool lines only show while the
 * turn is in flight; the final message is just the answer (+ a grey stats line),
 * matching the "user only cares about the final answer" rule of the Feishu card.
 */
export function renderCardMarkdown(state: CardState): string {
  const blocks: string[] = [];
  const terminal = isTerminalStatus(state.status);

  if (!terminal) {
    const header = [`**${STATUS_LABEL[state.status]}**`];
    if (state.goalCondition) header.push(`🎯 ${truncate(state.goalCondition, 60)}`);
    blocks.push(header.join('  '));

    const tools = state.toolCalls.slice(-5).map((t) => {
      const icon = t.status === 'running' ? '⏳' : '✅';
      const detail = t.detail ? ` ${truncate(t.detail, 80)}` : '';
      return `${icon} \`${t.name}\`${detail}`;
    });
    if (state.toolCalls.length > 5) tools.unshift(`… 已执行 ${state.toolCalls.length - 5} 个工具`);
    if (tools.length) blocks.push(tools.join('\n'));

    const bg = formatBackgroundSection(state.backgroundEvents, state.status);
    if (bg) blocks.push(bg);

    if (state.teamState?.teammates.length) {
      const members = state.teamState.teammates
        .map((m) => `${m.status === 'working' ? '⏳' : '💤'} ${m.name}${m.lastSubject ? ` — ${truncate(m.lastSubject, 40)}` : ''}`)
        .join('\n');
      blocks.push(`👥 **${state.teamState.name ?? 'Team'}**\n${members}`);
    }
  }

  if (state.responseText?.trim()) blocks.push(state.responseText.trim());

  if (state.pendingQuestion) blocks.push(renderQuestionMarkdown(state));

  if (state.errorMessage) blocks.push(`**❌ 错误：** ${state.errorMessage}`);

  if (terminal && !state.responseText?.trim() && !state.errorMessage) {
    blocks.push(state.status === 'complete' ? '✅ 已完成' : '❌ 出错了');
  }

  const stats = statsLine(state);
  if (stats) blocks.push(stats);

  return blocks.join('\n\n');
}

/** Text form of a pending AskUserQuestion (used as fallback and inside stream cards). */
export function renderQuestionMarkdown(state: CardState): string {
  const pq = state.pendingQuestion;
  if (!pq) return '';
  const parts = pq.questions.map((q) => {
    const opts = q.options.map((o, i) => `**${i + 1}.** ${o.label}${o.description ? ` — ${o.description}` : ''}`);
    return [`**[${q.header}] ${q.question}**`, ...opts].join('\n');
  });
  parts.push('👇 请回复数字（1/2/…）或直接输入文字答案');
  return parts.join('\n\n');
}

/** A notice (command response) rendered as markdown. */
export function renderNoticeMarkdown(title: string, content: string): string {
  return title ? `**${title}**\n\n${content}` : content;
}

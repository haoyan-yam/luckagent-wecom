/**
 * Official WeCom CLI (`@wecom/cli`, binary `wecom-cli`) integration — the
 * WeCom counterpart of lark-cli: docs / sheets / smartsheets / smartpages,
 * calendar, meetings, todos, mail, disk, contacts. It authenticates with the
 * same 智能机器人 BotID + Secret the bot already uses.
 *
 * Per-bot isolation: every WeCom bot gets its own CLI config dir
 * (`~/.luckagent/wecom-cli/<bot>`, via WECOM_CLI_CONFIG_DIR) so several bots
 * never share credentials — the analogue of `lark-cli --profile <bot>`. The
 * variable reaches the bot's Claude session through the workspace's
 * `.claude/settings.json` `env` block (project settings are loaded by both
 * the SDK and PTY backends), so the agent just runs `wecom-cli …`.
 *
 * Auth: `wecom-cli auth init --manual` insists on a TTY, so it is driven
 * through node-pty. If a bot's CLI is left unauthorized, the official
 * `wecomcli-shared` skill would fall back to an interactive QR-code login that
 * blocks for ~5 min — hence the bridge authorizes at startup.
 *
 * Everything here is best-effort: a missing CLI or failed auth only logs.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Logger } from '../utils/logger.js';

export const WECOM_CLI_BIN = process.env.WECOM_CLI_BIN || 'wecom-cli';

export function wecomCliConfigDir(botName: string, env: NodeJS.ProcessEnv = process.env): string {
  const stateDir = env.SESSION_STORE_DIR || path.join(os.homedir(), '.luckagent');
  return path.join(stateDir, 'wecom-cli', botName);
}

function run(args: string[], env: NodeJS.ProcessEnv, timeoutMs = 20_000): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(WECOM_CLI_BIN, args, { env, timeout: timeoutMs }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** CLI version string, or undefined when not installed. */
export async function wecomCliVersion(): Promise<string | undefined> {
  const r = await run(['--version'], process.env, 10_000);
  return r.ok ? r.stdout.trim().split(/\s+/)[1] : undefined;
}

export async function wecomCliAuthorized(configDir: string): Promise<boolean> {
  const r = await run(['auth', 'show', '--status'], { ...process.env, WECOM_CLI_CONFIG_DIR: configDir });
  return r.ok && r.stdout.trim() === 'authorized';
}

/**
 * Merge `env.WECOM_CLI_CONFIG_DIR` into `<workDir>/.claude/settings.json`,
 * preserving any other settings. Returns true when the file was changed.
 */
export function ensureWorkspaceCliEnv(workDir: string, configDir: string): boolean {
  const file = path.join(workDir, '.claude', 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    settings = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch (err: any) {
    if (err?.code !== 'ENOENT') throw new Error(`cannot parse ${file}: ${err?.message}`, { cause: err });
  }
  const env = (settings.env && typeof settings.env === 'object' ? settings.env : {}) as Record<string, string>;
  if (env.WECOM_CLI_CONFIG_DIR === configDir) return false;
  settings.env = { ...env, WECOM_CLI_CONFIG_DIR: configDir };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(settings, null, 2) + '\n');
  return true;
}

/** Minimal node-pty surface (injectable for tests). */
export interface PtyLike {
  onData(cb: (d: string) => void): unknown;
  onExit(cb: (e: { exitCode: number }) => void): unknown;
  write(data: string): void;
  kill(): void;
}
export type PtySpawn = (file: string, args: string[], opts: { env: NodeJS.ProcessEnv; cols: number; rows: number; name: string }) => PtyLike;

async function defaultPtySpawn(): Promise<PtySpawn> {
  const mod: any = await import('node-pty');
  const spawn = mod.spawn ?? mod.default?.spawn;
  return (file, args, opts) => spawn(file, args, opts);
}

/**
 * Run `wecom-cli auth init --manual` in a pseudo-terminal, answering the
 * Bot ID / Secret prompts. Credentials never appear in argv or logs.
 */
export async function authorizeWecomCli(
  opts: { botId: string; secret: string; configDir: string; timeoutMs?: number },
  ptySpawn?: PtySpawn,
): Promise<{ ok: boolean; msg: string }> {
  fs.mkdirSync(opts.configDir, { recursive: true, mode: 0o700 });
  const spawn = ptySpawn ?? (await defaultPtySpawn());
  return new Promise((resolve) => {
    let out = '';
    let stage: 'id' | 'secret' | 'wait' = 'id';
    let settled = false;
    const finish = (r: { ok: boolean; msg: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const scrub = (s: string) =>
      // eslint-disable-next-line no-control-regex
      s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(opts.botId).join('<botid>').split(opts.secret).join('<secret>');
    let p: PtyLike;
    try {
      p = spawn(WECOM_CLI_BIN, ['auth', 'init', '--manual'], {
        env: { ...process.env, WECOM_CLI_CONFIG_DIR: opts.configDir },
        cols: 120,
        rows: 30,
        name: 'xterm',
      });
    } catch (err: any) {
      resolve({ ok: false, msg: `无法启动 wecom-cli：${err?.message ?? err}` });
      return;
    }
    const timer = setTimeout(() => {
      try { p.kill(); } catch { /* ignore */ }
      finish({ ok: false, msg: `授权超时：${scrub(out).slice(-200)}` });
    }, opts.timeoutMs ?? 60_000);
    p.onData((d) => {
      out += d;
      if (stage === 'id' && /Bot ID/.test(out)) {
        stage = 'secret';
        setTimeout(() => p.write(`${opts.botId}\r`), 200);
      } else if (stage === 'secret' && /Secret/i.test(out.slice(out.lastIndexOf('Bot ID')))) {
        stage = 'wait';
        setTimeout(() => p.write(`${opts.secret}\r`), 200);
      }
    });
    p.onExit(({ exitCode }) => {
      const tail = scrub(out);
      finish(exitCode === 0 && /初始化完成|验证成功/.test(tail)
        ? { ok: true, msg: '授权成功' }
        : { ok: false, msg: `授权失败（exit ${exitCode}）：${tail.slice(-300)}` });
    });
  });
}

/**
 * Bridge-startup hook for one WeCom bot: point its workspace at its own CLI
 * config dir and authorize the CLI if needed. No-op when wecom-cli is absent.
 */
export async function ensureWecomCliForBot(
  bot: { name: string; workDir: string; botId: string; secret: string },
  logger: Logger,
): Promise<'missing' | 'ready' | 'authorized' | 'failed'> {
  const version = await wecomCliVersion();
  if (!version) {
    logger.debug('[wecom-cli] not installed — WeCom docs/calendar/etc. unavailable (npm i -g @wecom/cli)');
    return 'missing';
  }
  const configDir = wecomCliConfigDir(bot.name);
  try {
    if (ensureWorkspaceCliEnv(bot.workDir, configDir)) {
      logger.info({ workDir: bot.workDir }, '[wecom-cli] workspace settings point at the bot\'s CLI config dir');
    }
  } catch (err: any) {
    logger.warn({ err: err?.message }, '[wecom-cli] could not update workspace .claude/settings.json');
  }
  if (await wecomCliAuthorized(configDir)) return 'ready';
  const r = await authorizeWecomCli({ botId: bot.botId, secret: bot.secret, configDir });
  if (r.ok) {
    logger.info({ version }, '[wecom-cli] authorized for this bot');
    return 'authorized';
  }
  logger.warn({ msg: r.msg }, '[wecom-cli] authorization failed — WeCom docs/calendar commands will not work for this bot');
  return 'failed';
}

/**
 * wecom-cli prints JSON whose string values may contain raw newlines (its
 * security_notice / identity blocks), which JSON.parse rejects. Escape control
 * characters inside strings only, then parse.
 */
export function parseWecomCliJson(text: string): any {
  let out = '';
  let inStr = false;
  let esc = false;
  for (const ch of text) {
    if (inStr) {
      if (esc) { esc = false; out += ch; continue; }
      if (ch === '\\') { esc = true; out += ch; continue; }
      if (ch === '"') { inStr = false; out += ch; continue; }
      const code = ch.charCodeAt(0);
      out += code < 0x20 ? `\\u${code.toString(16).padStart(4, '0')}` : ch;
    } else {
      if (ch === '"') inStr = true;
      out += ch;
    }
  }
  return JSON.parse(out);
}

/** Per-bot authorization status for the admin console. */
export async function wecomCliStatus(botNames: string[]): Promise<{ installed: boolean; version?: string; bots: Record<string, 'authorized' | 'unauthorized'> }> {
  const version = await wecomCliVersion();
  const bots: Record<string, 'authorized' | 'unauthorized'> = {};
  if (!version) return { installed: false, bots };
  await Promise.all(botNames.map(async (n) => {
    bots[n] = (await wecomCliAuthorized(wecomCliConfigDir(n))) ? 'authorized' : 'unauthorized';
  }));
  return { installed: true, version, bots };
}

export interface WecomContact {
  userid: string;
  name: string;
  alias?: string;
  departments?: string[];
}

/** Search the enterprise address book (name / pinyin / English name / alias) as a bot. */
export async function searchWecomContacts(botName: string, keyword: string): Promise<WecomContact[]> {
  const r = await run(
    ['contact', 'users', 'search', '--json', JSON.stringify({ keywords: [keyword] })],
    { ...process.env, WECOM_CLI_CONFIG_DIR: wecomCliConfigDir(botName) },
    30_000,
  );
  let data: any;
  try {
    data = parseWecomCliJson(r.stdout);
  } catch {
    throw new Error(`wecom-cli 返回无法解析：${(r.stderr || r.stdout).slice(0, 200)}`);
  }
  if (data?.error) throw new Error(data.error.message || '通讯录搜索失败');
  if (data?.errcode && data.errcode !== 0) throw new Error(`通讯录搜索失败（${data.errcode} ${data.errmsg ?? ''}）`);
  return (Array.isArray(data?.users) ? data.users : []).map((u: any) => ({
    userid: String(u.userid),
    name: String(u.name ?? u.userid),
    ...(u.alias ? { alias: String(u.alias) } : {}),
    ...(Array.isArray(u.departments) ? { departments: u.departments.map(String) } : {}),
  }));
}

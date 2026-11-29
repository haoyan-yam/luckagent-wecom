import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authorizeWecomCli, ensureWorkspaceCliEnv, wecomCliConfigDir, type PtyLike } from '../src/wecom/wecom-cli.js';
import { stripBotMentions, stripLeadingMentions } from '../src/wecom/event-handler.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-cli-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('stripBotMentions', () => {
  const strip = (t: string) => stripLeadingMentions(stripBotMentions(t, ['luckbot']));
  it('removes the bot mention anywhere, case-insensitively', () => {
    expect(strip('[引用消息]\n> [图片]\n\n这个图片@Luckbot')).toBe('[引用消息]\n> [图片]\n\n这个图片');
    expect(strip('@Luckbot 你好')).toBe('你好');
    expect(strip('@luckbot 看下 @张三 的方案')).toBe('看下 @张三 的方案');
  });
  it('leaves emails, longer names and other people alone', () => {
    expect(strip('发给@luckbotx')).toBe('发给@luckbotx');
    expect(strip('邮件 a@luckbot.com')).toBe('邮件 a@luckbot.com');
  });
});

describe('ensureWorkspaceCliEnv', () => {
  it('creates settings.json, preserves other keys and is idempotent', () => {
    const file = path.join(dir, '.claude', 'settings.json');
    expect(ensureWorkspaceCliEnv(dir, '/cfg/a')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ env: { WECOM_CLI_CONFIG_DIR: '/cfg/a' } });
    fs.writeFileSync(file, JSON.stringify({ model: 'x', env: { FOO: '1', WECOM_CLI_CONFIG_DIR: '/cfg/a' } }));
    expect(ensureWorkspaceCliEnv(dir, '/cfg/a')).toBe(false);
    expect(ensureWorkspaceCliEnv(dir, '/cfg/b')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ model: 'x', env: { FOO: '1', WECOM_CLI_CONFIG_DIR: '/cfg/b' } });
  });
  it('refuses to clobber an unparsable settings.json', () => {
    fs.mkdirSync(path.join(dir, '.claude'));
    fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), '{oops');
    expect(() => ensureWorkspaceCliEnv(dir, '/cfg')).toThrow(/cannot parse/);
  });
  it('puts each bot in its own config dir', () => {
    expect(wecomCliConfigDir('a', { SESSION_STORE_DIR: '/s' })).toBe('/s/wecom-cli/a');
  });
});

describe('authorizeWecomCli', () => {
  function fakePty(script: (p: { emit(d: string): void; exit(code: number): void; written: string[] }) => void) {
    let dataCb: (d: string) => void = () => {};
    let exitCb: (e: { exitCode: number }) => void = () => {};
    const written: string[] = [];
    let spawnedEnv: NodeJS.ProcessEnv | undefined;
    const spawn = (_f: string, _a: string[], o: { env: NodeJS.ProcessEnv }): PtyLike => {
      spawnedEnv = o.env;
      setTimeout(() => script({ emit: (d) => dataCb(d), exit: (c) => exitCb({ exitCode: c }), written }), 0);
      return { onData: (cb) => { dataCb = cb; }, onExit: (cb) => { exitCb = cb; }, write: (d) => written.push(d), kill: () => {} };
    };
    return { spawn, written, env: () => spawnedEnv };
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('answers the Bot ID and Secret prompts and reports success', async () => {
    const f = fakePty(async (p) => {
      p.emit('◆  Bot ID\r\n│  请输入企业微信机器人 Bot ID\r\n');
      await wait(300);
      p.emit('◆  Secret\r\n');
      await wait(300);
      p.emit('◇  企业微信机器人凭证验证成功\r\n└  初始化完成 ✅');
      p.exit(0);
    });
    const r = await authorizeWecomCli({ botId: 'BID', secret: 'SEC', configDir: path.join(dir, 'c') }, f.spawn);
    expect(r).toEqual({ ok: true, msg: '授权成功' });
    expect(f.written).toEqual(['BID\r', 'SEC\r']);
    expect(f.env()?.WECOM_CLI_CONFIG_DIR).toBe(path.join(dir, 'c'));
  });

  it('never leaks the credentials into the failure message', async () => {
    const f = fakePty(async (p) => {
      p.emit('Bot ID\r\n');
      await wait(300);
      p.emit('Secret\r\n');
      await wait(300);
      p.emit('BID SEC 凭证无效');
      p.exit(1);
    });
    const r = await authorizeWecomCli({ botId: 'BID', secret: 'SEC', configDir: path.join(dir, 'c') }, f.spawn);
    expect(r.ok).toBe(false);
    expect(r.msg).not.toMatch(/BID|SEC/);
    expect(r.msg).toContain('<secret>');
  });

  it('times out', async () => {
    const f = fakePty(() => {});
    const r = await authorizeWecomCli({ botId: 'b', secret: 's', configDir: path.join(dir, 'c'), timeoutMs: 50 }, f.spawn);
    expect(r.msg).toContain('超时');
  });
});

describe('parseWecomCliJson', () => {
  it('tolerates raw newlines inside string values', async () => {
    const { parseWecomCliJson } = await import('../src/wecom/wecom-cli.js');
    const raw = '{\n  "security_notice": "line1\nline2",\n  "users": [{"userid": "u1", "name": "张三"}],\n  "q": "a\\"b"\n}';
    expect(parseWecomCliJson(raw)).toEqual({ security_notice: 'line1\nline2', users: [{ userid: 'u1', name: '张三' }], q: 'a"b' });
  });
});

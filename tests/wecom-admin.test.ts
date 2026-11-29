import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { addBot, getBotEntry, readBotsConfig, removeBot, updateBot } from '../src/api/bots-config-writer.js';
import { handleBotRoutes } from '../src/api/routes/bot-routes.js';
import { handleAdminRoutes } from '../src/api/routes/admin-routes.js';
import type { RouteContext } from '../src/api/routes/types.js';
import { allBotJsonEntries, botEntryPlatform } from '../src/config.js';
import { connectionUsers } from '../src/model-connections.js';
import { testWecomCredentials } from '../src/wecom/test-connection.js';
import { WecomSenderAdapter } from '../src/wecom/wecom-sender.js';

const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => logger } as any;

let dir: string;
let file: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wecom-admin-'));
  file = path.join(dir, 'bots.json');
  fs.writeFileSync(file, JSON.stringify({
    feishuBots: [{ name: 'f1', feishuAppId: 'cli_a', feishuAppSecret: 'fsecret1234', defaultWorkingDirectory: path.join(dir, 'f1') }],
  }));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

async function call(
  handler: typeof handleBotRoutes,
  ctx: Partial<RouteContext>,
  method: string,
  url: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const req = Object.assign(new PassThrough(), { headers: { host: 'localhost' } });
  let status = 0;
  let out = '';
  const res = { writeHead(code: number) { status = code; }, end(v: string) { out = v; } };
  const work = handler(
    { logger, registry: { get: () => undefined, list: () => [], listRegistered: () => [], deregister: () => false }, ...ctx } as unknown as RouteContext,
    req as unknown as IncomingMessage,
    res as unknown as ServerResponse,
    method,
    url,
  );
  req.end(body === undefined ? '' : JSON.stringify(body));
  await work;
  return { status, json: out ? JSON.parse(out) : undefined };
}

const wecomEntry = { name: 'w1', wecomBotId: 'aib_1', wecomSecret: 'wsecret5678', defaultWorkingDirectory: '/tmp/w1' };

describe('bots-config-writer with wecomBots', () => {
  it('adds, finds, updates and removes WeCom bots without touching Feishu ones', () => {
    addBot(file, 'wecom', wecomEntry);
    expect(getBotEntry(file, 'w1')).toMatchObject({ platform: 'wecom', entry: { wecomBotId: 'aib_1' } });
    expect(getBotEntry(file, 'f1')?.platform).toBe('feishu');

    expect(updateBot(file, 'w1', { description: 'hello', allowUsers: ['u1'] })).toBe(true);
    expect(readBotsConfig(file).wecomBots?.[0]).toMatchObject({ description: 'hello', allowUsers: ['u1'], wecomSecret: 'wsecret5678' });

    expect(removeBot(file, 'w1')).toBe(true);
    const cfg = readBotsConfig(file);
    expect(cfg.wecomBots).toEqual([]);
    expect(cfg.feishuBots).toHaveLength(1);
  });

  it('enforces unique names across platforms', () => {
    expect(() => addBot(file, 'wecom', { ...wecomEntry, name: 'f1' })).toThrow(/already exists/);
    addBot(file, 'wecom', wecomEntry);
    expect(() => addBot(file, 'feishu', { name: 'w1', feishuAppId: 'x', feishuAppSecret: 'y', defaultWorkingDirectory: '/tmp' })).toThrow(/already exists/);
  });

  it('allBotJsonEntries / connectionUsers see both platforms', () => {
    addBot(file, 'wecom', { ...wecomEntry, modelConnection: 'gw' } as any);
    const cfg = readBotsConfig(file);
    expect(allBotJsonEntries(cfg).map((b) => [b.name, botEntryPlatform(b)])).toEqual([['f1', 'feishu'], ['w1', 'wecom']]);
    expect(connectionUsers(cfg, 'gw')).toEqual(['w1']);
  });
});

describe('bot routes for WeCom', () => {
  it('creates a WeCom bot with workspace + WeCom CLAUDE.md template', async () => {
    const workDir = path.join(dir, 'w2');
    const r = await call(handleBotRoutes, { botsConfigPath: file }, 'POST', '/api/bots', {
      platform: 'wecom', name: 'w2', wecomBotId: ' aib_2 ', wecomSecret: 'sec_2', defaultWorkingDirectory: workDir,
      allowUsers: ['u1', ' '], groupOnly: true, installSkills: true,
      groupNoMention: true, // Feishu-only: must not leak into a WeCom entry
    });
    expect(r.status).toBe(201);
    const entry = readBotsConfig(file).wecomBots?.[0] as any;
    expect(entry).toMatchObject({ name: 'w2', wecomBotId: 'aib_2', wecomSecret: 'sec_2', allowUsers: ['u1'], groupOnly: true });
    expect(entry.groupNoMention).toBeUndefined();
    expect(entry.feishuAppId).toBeUndefined();
    expect(fs.existsSync(path.join(workDir, 'inputs'))).toBe(true);
    const md = fs.readFileSync(path.join(workDir, 'CLAUDE.md'), 'utf8');
    expect(md).toContain('企业微信');
    expect(md).not.toContain('lark-cli profile 是');
  });

  it('rejects a WeCom bot without credentials and unknown platforms', async () => {
    expect((await call(handleBotRoutes, { botsConfigPath: file }, 'POST', '/api/bots', { platform: 'wecom', name: 'x' })).status).toBe(400);
    expect((await call(handleBotRoutes, { botsConfigPath: file }, 'POST', '/api/bots', { platform: 'slack', name: 'x' })).status).toBe(400);
  });

  it('masks wecomSecret on read and keeps it when the mask is echoed back', async () => {
    addBot(file, 'wecom', wecomEntry);
    const got = await call(handleBotRoutes, { botsConfigPath: file }, 'GET', '/api/bots/w1');
    expect(got.json.platform).toBe('wecom');
    expect(got.json.config.wecomSecret).toBe('••••5678');
    expect(JSON.stringify(got.json)).not.toContain('wsecret5678');

    const put = await call(handleBotRoutes, { botsConfigPath: file }, 'PUT', '/api/bots/w1', { wecomSecret: '••••5678', description: 'd' });
    expect(put.status).toBe(200);
    expect(readBotsConfig(file).wecomBots?.[0]).toMatchObject({ wecomSecret: 'wsecret5678', description: 'd' });
  });
});

describe('admin routes for WeCom', () => {
  it('lists WeCom bots in the overview with platform + connection state', async () => {
    addBot(file, 'wecom', wecomEntry);
    const registry = {
      list: () => [{ name: 'w1', model: null }],
      listRegistered: () => [],
      get: (n: string) => (n === 'w1'
        ? { name: 'w1', platform: 'wecom', config: { claude: {} }, bridge: { costTracker: { getStats: () => ({ byBot: {} }) } }, wecom: { isConnected: () => false, knownChats: () => [] } }
        : undefined),
    };
    const r = await call(handleAdminRoutes as any, { botsConfigPath: file, registry: registry as any, scheduler: { listRecurringTasks: () => [], taskCount: () => 0, recurringTaskCount: () => 0 } as any }, 'GET', '/admin/api/overview');
    expect(r.status).toBe(200);
    const w = r.json.bots.find((b: any) => b.name === 'w1');
    expect(w).toMatchObject({ platform: 'wecom', running: true, connected: false });
    expect(r.json.bots.find((b: any) => b.name === 'f1')).toMatchObject({ platform: 'feishu', running: false });
  });

  it('test-connection reports a running bot\'s live state instead of opening a second connection', async () => {
    const running = { name: 'w1', platform: 'wecom', config: { wecom: { botId: 'aib_1' } }, wecom: { isConnected: () => true, knownChats: () => [] } };
    const registry = { get: (n: string) => (n === 'w1' ? running : undefined), list: () => [], listRegistered: () => [running] };
    const byName = await call(handleAdminRoutes as any, { botsConfigPath: file, registry: registry as any }, 'POST', '/admin/api/wecom/test-connection', { botName: 'w1' });
    expect(byName.json).toMatchObject({ ok: true });
    const byCreds = await call(handleAdminRoutes as any, { botsConfigPath: file, registry: registry as any }, 'POST', '/admin/api/wecom/test-connection', { botId: 'aib_1', secret: 'whatever' });
    expect(byCreds.json.msg).toContain('w1');
  });

  it('serves known chats for a WeCom bot', async () => {
    const chats = [{ chatId: 'g1', chatType: 'group', lastUserId: 'u', lastAt: 1 }];
    const registry = { get: () => ({ name: 'w1', platform: 'wecom', wecom: { isConnected: () => true, knownChats: () => chats } }), list: () => [], listRegistered: () => [] };
    const r = await call(handleAdminRoutes as any, { registry: registry as any }, 'GET', '/admin/api/wecom/chats?bot=w1');
    expect(r.json.chats).toEqual(chats);
  });
});

describe('testWecomCredentials', () => {
  function fake(behaviour: (c: EventEmitter) => void) {
    const c = new EventEmitter() as EventEmitter & { connect(): void; disconnect: ReturnType<typeof vi.fn> };
    c.connect = () => behaviour(c);
    c.disconnect = vi.fn();
    return c;
  }

  it('reports success on authenticated and always disconnects', async () => {
    const c = fake((e) => setTimeout(() => e.emit('authenticated'), 5));
    const r = await testWecomCredentials({ botId: 'b', secret: 's' }, () => c);
    expect(r.ok).toBe(true);
    expect(c.disconnect).toHaveBeenCalled();
  });

  it('reports auth failures and timeouts', async () => {
    const bad = fake((e) => setTimeout(() => e.emit('error', new Error('Authentication failed: invalid secret (code: 40001)')), 5));
    expect(await testWecomCredentials({ botId: 'b', secret: 's' }, () => bad)).toMatchObject({ ok: false, msg: expect.stringContaining('认证失败') });
    const silent = fake(() => {});
    expect(await testWecomCredentials({ botId: 'b', secret: 's', timeoutMs: 20 }, () => silent)).toMatchObject({ ok: false, msg: expect.stringContaining('超时') });
  });
});

describe('WecomSenderAdapter known chats', () => {
  it('tracks most-recent chats and persists them across instances', async () => {
    vi.useFakeTimers();
    try {
      const chatsFile = path.join(dir, 'chats.json');
      const client = {} as any;
      const a = new WecomSenderAdapter(client, logger, { mediaDir: dir, chatsFile });
      a.noteChat('g1', 'group', 'u1');
      a.noteChat('u2', 'single', 'u2');
      a.noteChat('g1', 'group', 'u3');
      expect(a.knownChats().map((c) => [c.chatId, c.lastUserId])).toEqual([['g1', 'u3'], ['u2', 'u2']]);
      vi.advanceTimersByTime(2500);
      const b = new WecomSenderAdapter(client, logger, { mediaDir: dir, chatsFile });
      expect(b.knownChats().map((c) => c.chatId).sort()).toEqual(['g1', 'u2']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('housekeeping alerts via a WeCom bot', () => {
  it('accepts WeCom userids / chatids only when the bot is a WeCom bot', async () => {
    const { validateConfig, defaultConfig } = await import('../src/housekeeping/config.js');
    const base = defaultConfig();
    const wecomAlert = { enabled: true, bot: 'w1', platform: 'wecom', recipients: [{ type: 'user', id: 'ZhangSan' }, { type: 'chat', id: 'wrkSFfCgAA' }], minFreeGB: 10 };
    const ok = validateConfig({ ...base, alert: wecomAlert });
    expect(ok.ok && ok.config.alert).toMatchObject({ platform: 'wecom', recipients: [{ id: 'ZhangSan' }, { id: 'wrkSFfCgAA' }] });
    expect(validateConfig({ ...base, alert: { ...wecomAlert, platform: undefined } }).ok).toBe(false);
    expect(validateConfig({ ...base, alert: { ...wecomAlert, recipients: [{ type: 'user', id: 'bad id' }] } }).ok).toBe(false);
  });

  it('the route decides the platform from the registry, not the client', async () => {
    const { handleHousekeepingRoutes } = await import('../src/api/routes/housekeeping-routes.js');
    const saved: any[] = [];
    vi.spyOn(await import('../src/housekeeping/service.js'), 'housekeepingService').mockReturnValue({
      saveConfig: (c: any) => saved.push(c), getNextRunAt: () => null,
    } as any);
    const { defaultConfig } = await import('../src/housekeeping/config.js');
    const registry = { get: (n: string) => (n === 'w1' ? { platform: 'wecom' } : n === 'f1' ? { platform: 'feishu' } : undefined), list: () => [], listRegistered: () => [] };
    const body = { ...defaultConfig(), alert: { enabled: true, bot: 'w1', recipients: [{ type: 'user', id: 'ZhangSan' }], minFreeGB: 10 } };
    const r = await call(handleHousekeepingRoutes as any, { registry: registry as any }, 'PUT', '/admin/api/housekeeping/config', body);
    expect(r.status).toBe(200);
    expect(saved[0].alert.platform).toBe('wecom');
    // A Feishu bot with a spoofed platform flag still gets Feishu validation.
    const spoof = { ...body, alert: { ...body.alert, bot: 'f1', platform: 'wecom' } };
    expect((await call(handleHousekeepingRoutes as any, { registry: registry as any }, 'PUT', '/admin/api/housekeeping/config', spoof)).status).toBe(400);
  });
});

describe('WecomSenderAdapter.sendAlert', () => {
  it('throws when the push fails so the caller can report it', async () => {
    const client = { sendMessage: vi.fn().mockRejectedValue(new Error('no session')) } as any;
    const a = new WecomSenderAdapter(client, logger, { mediaDir: dir });
    await expect(a.sendAlert('u1', 't', 'c')).rejects.toThrow(/推送失败/);
    const okClient = { sendMessage: vi.fn().mockResolvedValue({}) } as any;
    await new WecomSenderAdapter(okClient, logger, { mediaDir: dir }).sendAlert('u1', '标题', '内容');
    expect(okClient.sendMessage).toHaveBeenCalledWith('u1', expect.objectContaining({ msgtype: 'markdown' }));
  });
});

describe('WecomSenderAdapter strips Feishu mention tags', () => {
  it('does not leak <at user_id> markup into WeCom messages', async () => {
    const client = { sendMessage: vi.fn().mockResolvedValue({}) } as any;
    await new WecomSenderAdapter(client, logger, { mediaDir: dir }).sendText('g1', '<at user_id="u1"></at> 需要你选择一下 👆');
    expect(client.sendMessage.mock.calls[0][1].markdown.content).toBe('需要你选择一下 👆');
  });
});

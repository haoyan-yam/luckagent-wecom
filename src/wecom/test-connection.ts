import AiBot from '@wecom/aibot-node-sdk';

/**
 * Verify WeCom 智能机器人 credentials by opening a throwaway long connection
 * and waiting for the subscribe (auth) ack. Never throws.
 *
 * ⚠️ Callers must not use this for credentials a running bot already holds —
 * a second connection with the same BotID can kick the live one offline.
 */
export async function testWecomCredentials(
  opts: { botId: string; secret: string; wsUrl?: string; timeoutMs?: number },
  createClient: (o: Record<string, unknown>) => {
    on(event: string, fn: (...args: any[]) => void): unknown;
    connect(): unknown;
    disconnect(): void;
  } = (o) => new AiBot.WSClient(o as any),
): Promise<{ ok: boolean; msg: string }> {
  const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
  let client: ReturnType<typeof createClient>;
  try {
    client = createClient({
      botId: opts.botId,
      secret: opts.secret,
      maxReconnectAttempts: 0,
      logger: silent,
      ...(opts.wsUrl ? { wsUrl: opts.wsUrl } : {}),
    });
  } catch (err: any) {
    return { ok: false, msg: `初始化失败：${err?.message || err}` };
  }

  const result = await new Promise<{ ok: boolean; msg: string }>((resolve) => {
    let settled = false;
    const done = (r: { ok: boolean; msg: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(
      () => done({ ok: false, msg: '连接超时：检查网络能否访问 openws.work.weixin.qq.com，以及机器人是否已切到「API 模式 → 长连接」' }),
      opts.timeoutMs ?? 10_000,
    );
    client.on('authenticated', () => done({ ok: true, msg: '凭证有效，长连接认证成功' }));
    client.on('error', (err: Error) => {
      const m = err?.message || String(err);
      done({ ok: false, msg: /auth/i.test(m) ? `认证失败：BotID 或 Secret 不正确（${m}）` : `连接失败：${m}` });
    });
    try {
      client.connect();
    } catch (err: any) {
      done({ ok: false, msg: `连接失败：${err?.message || err}` });
    }
  });

  try {
    client.disconnect();
  } catch {
    /* ignore */
  }
  return result;
}

import * as fs from 'node:fs';
import * as path from 'node:path';
import { allBotJsonEntries, type BotPlatformName, type BotsJsonNewFormat, type FeishuBotJsonEntry, type PeerJsonEntry, type WecomBotJsonEntry } from '../config.js';

export function readBotsConfig(configPath: string): BotsJsonNewFormat {
  const raw = fs.readFileSync(configPath, 'utf-8');
  const parsed = JSON.parse(raw);

  // Handle old array format (backward compat)
  if (Array.isArray(parsed)) {
    return { feishuBots: parsed as FeishuBotJsonEntry[] };
  }

  return parsed as BotsJsonNewFormat;
}

export function writeBotsConfig(configPath: string, config: BotsJsonNewFormat): void {
  const json = JSON.stringify(config, null, 2) + '\n';
  const tmpPath = path.join(path.dirname(configPath), '.bots.json.tmp');
  fs.writeFileSync(tmpPath, json, { mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
}

/** Collect all bot names (names are unique across platforms). */
function allBotNames(config: BotsJsonNewFormat): string[] {
  return allBotJsonEntries(config).map((b) => b.name);
}

/** The bots.json array that holds a platform's entries. */
function platformList(config: BotsJsonNewFormat, platform: BotPlatformName): Array<{ name: string }> {
  if (platform === 'wecom') return (config.wecomBots ||= []);
  return (config.feishuBots ||= []);
}

export function addBot(configPath: string, platform: 'feishu', entry: FeishuBotJsonEntry): void;
export function addBot(configPath: string, platform: 'wecom', entry: WecomBotJsonEntry): void;
export function addBot(
  configPath: string,
  platform: BotPlatformName,
  entry: FeishuBotJsonEntry | WecomBotJsonEntry,
): void {
  const config = readBotsConfig(configPath);

  if (allBotNames(config).includes(entry.name)) {
    throw new Error(`Bot with name "${entry.name}" already exists`);
  }

  platformList(config, platform).push(entry);
  writeBotsConfig(configPath, config);
}

/** Locate a bot entry by name in whichever platform array holds it. */
function findEntry(config: BotsJsonNewFormat, name: string): { list: Array<{ name: string }>; idx: number } | null {
  for (const list of [config.feishuBots, config.wecomBots] as Array<Array<{ name: string }> | undefined>) {
    if (!list) continue;
    const idx = list.findIndex((b) => b.name === name);
    if (idx !== -1) return { list, idx };
  }
  return null;
}

export function removeBot(configPath: string, name: string): boolean {
  const config = readBotsConfig(configPath);
  const found = findEntry(config, name);
  if (!found) return false;
  found.list.splice(found.idx, 1);
  writeBotsConfig(configPath, config);
  return true;
}

export function updateBot(configPath: string, name: string, updates: Record<string, unknown>): boolean {
  const config = readBotsConfig(configPath);
  const found = findEntry(config, name);
  if (!found) return false;

  // Merge updates into existing entry (name and platform are immutable)
  const entry = found.list[found.idx] as unknown as Record<string, unknown>;
  mergeInto(entry, updates);
  writeBotsConfig(configPath, config);
  return true;
}

/**
 * Merge `updates` into `target` with the ''/null = delete-key convention.
 * Plain-object values are DEEP-merged instead of overwritten — an engine
 * sub-block like `deepseek: { model }` arriving without its (masked-and-
 * stripped) `apiKey` must not wipe the stored secret. Arrays and scalars
 * replace wholesale.
 */
function mergeInto(target: Record<string, unknown>, updates: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(updates)) {
    if (key === 'name' || key === 'platform') continue; // immutable
    if (value === undefined || value === null || value === '') {
      delete target[key];
    } else if (
      value && typeof value === 'object' && !Array.isArray(value)
      && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])
    ) {
      mergeInto(target[key] as Record<string, unknown>, value as Record<string, unknown>);
      if (Object.keys(target[key] as object).length === 0) delete target[key];
    } else {
      target[key] = value;
    }
  }
}

/**
 * Add (or update by name) a static peer in the bots.json `peers[]` array so it
 * survives a bridge restart. Idempotent — re-adding an existing name updates
 * its url/secret rather than duplicating.
 */
export function addPeer(configPath: string, entry: PeerJsonEntry): void {
  const config = readBotsConfig(configPath);
  if (!config.peers) config.peers = [];
  const idx = config.peers.findIndex((p) => p.name === entry.name);
  const normalized: PeerJsonEntry = {
    name: entry.name,
    url: entry.url.replace(/\/+$/, ''),
    ...(entry.secret ? { secret: entry.secret } : {}),
  };
  if (idx !== -1) {
    config.peers[idx] = normalized;
  } else {
    config.peers.push(normalized);
  }
  writeBotsConfig(configPath, config);
}

/** Remove a peer from bots.json `peers[]` by name. Returns true if removed. */
export function removePeer(configPath: string, name: string): boolean {
  const config = readBotsConfig(configPath);
  if (!config.peers) return false;
  const idx = config.peers.findIndex((p) => p.name === name);
  if (idx === -1) return false;
  config.peers.splice(idx, 1);
  writeBotsConfig(configPath, config);
  return true;
}

export function getBotEntry(
  configPath: string,
  name: string,
): { platform: 'feishu'; entry: FeishuBotJsonEntry } | { platform: 'wecom'; entry: WecomBotJsonEntry } | null {
  const config = readBotsConfig(configPath);

  const feishu = config.feishuBots?.find((b) => b.name === name);
  if (feishu) return { platform: 'feishu', entry: feishu };

  const wecom = config.wecomBots?.find((b) => b.name === name);
  if (wecom) return { platform: 'wecom', entry: wecom };

  return null;
}

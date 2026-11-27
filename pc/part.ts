import './env';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { connect, type PartHostApi } from '@quadrohub/pc-sdk';
import { INBOX, Inbox } from './inbox';
import { mtprotoFactory } from './mtproto';
import { TelegramService, type PartFiles } from './service';
import { publisherKeysOf } from './publisher';
import { Store } from './store';
import type { TgFactory } from './types';

// «Telegram»'s part on the PC (a package of the catalog like any author's): the person's MTProto client. Its screen signs in and
// chooses chats (host.rpc.handle — only its screen calls these); the AI works through Hub's MCP (host.mcp.handle — only the AI
// calls these, and they never sign in, never see the phone, code or password, read only the chats the person opened to it and
// write only through telegram_send: by itself where the person allowed «ИИ может писать», else a draft the person sends).

export { AI_TOOLS, SCREEN_METHODS } from './methods';
export { publisherKeysOf };

type Host = Pick<PartHostApi, 'app' | 'rpc' | 'lifecycle' | 'events'> & Partial<Pick<PartHostApi, 'mcp' | 'secrets' | 'net' | 'files'>>;

/** The person's files through the program: the export they pick is read where it lies (pc.files.pick). */
function filesOf(host: Host): PartFiles | undefined {
  const f = host.files;
  if (!f) return undefined;
  return {
    pick: (o) => f.pick(o),
    read: (path, o) => (typeof f.read === 'function' ? f.read(path, o) : Promise.reject(new Error('Нет такого действия: files.read'))),
    list: (path, o) => (typeof f.list === 'function' ? f.list(path, o) : Promise.reject(new Error('Нет такого действия: files.list'))),
    ...(typeof f.stat === 'function' ? { stat: (path: string) => f.stat(path) } : {}),
  };
}

/**
 * «ИИ на связи»: listen.mjs of this version (bundled next to the part) into the data folder, where the AI starts it — copied on
 * every start, so it always matches the part that writes the inbox. `from` — the part's own folder.
 */
export function installListener(dataDir: string, from: string = typeof __dirname === 'string' ? __dirname : ''): boolean {
  const src = join(from, INBOX.listener);
  if (!from || !existsSync(src)) return false;
  try {
    copyFileSync(src, join(dataDir, INBOX.listener));
    return true;
  } catch (e) {
    console.error(`[ИИ на связи] listen.mjs не скопировать: ${(e as Error).message}`);
    return false;
  }
}

/** `sealer` — Windows' sealing if this program has it (by default the host's, if any). */
export function serveTelegram(host: Host, factory?: TgFactory, sealer: Host['secrets'] | null = host.secrets ?? null): TelegramService {
  const store = new Store(host.app.dataDir, sealer);
  const open = host.net?.websocket;
  installListener(host.app.dataDir);
  const service = new TelegramService({
    store,
    inbox: new Inbox(host.app.dataDir),
    log: (text) => console.error(text),
    files: filesOf(host),
    publisherKeys: () => publisherKeysOf(host.app.config),
    onRead: (entry) => host.events.emit('read', entry),
    onLogin: (state) => host.events.emit('login', state),
    factory:
      factory ??
      (open
        ? mtprotoFactory((url, protocols) => open(url, protocols))
        : async () => {
            throw new Error('Программа Quadro Hub не умеет открывать соединение для Telegram: обновите программу');
          }),
  });
  const obj = (x: unknown) => (x && typeof x === 'object' ? x : {});
  host.rpc.handle('status', () => service.status());
  host.rpc.handle('setKeys', (x) => service.setKeys(obj(x)));
  host.rpc.handle('useQuadroKeys', () => service.useQuadroKeys());
  host.rpc.handle('sendCode', (x) => service.sendCode(obj(x)));
  host.rpc.handle('signIn', (x) => service.signIn(obj(x)));
  host.rpc.handle('password', (x) => service.password(obj(x)));
  host.rpc.handle('qrStart', () => service.qrStart());
  host.rpc.handle('qrCancel', () => service.qrCancel());
  host.rpc.handle('logout', (x) => service.logout(obj(x)));
  host.rpc.handle('chats', (x) => service.chats(obj(x)));
  host.rpc.handle('setAccess', (x) => service.setAccess(obj(x)));
  host.rpc.handle('setAllChats', (x) => service.setAllChats(obj(x)));
  host.rpc.handle('access', () => service.access());
  host.rpc.handle('journal', (x) => service.journal(obj(x)));
  host.rpc.handle('clearJournal', () => service.clearJournal());
  // The screen «Работы и оплата» in Hub: quadro.tools.call('search') comes here (the person searches, not the AI).
  host.rpc.handle('search', (x) => service.personSearch(x));
  // «Выгрузка из Telegram Desktop»: the person picks its folder (or result.json) in Windows' window, the part reads it where it lies;
  // the screen follows the reading. An older program: the screen reads result.json and hands its text here in pieces.
  host.rpc.handle('importPick', (x) => service.importPick(x));
  host.rpc.handle('importState', () => service.importState());
  host.rpc.handle('importStart', (x) => service.importStart(x));
  host.rpc.handle('importChunk', (x) => service.importChunk(x));
  host.rpc.handle('importEnd', (x) => service.importEnd(x));
  host.rpc.handle('exportsList', () => service.exportsList());
  host.rpc.handle('removeExport', (x) => service.removeExport(x));
  // «Учёт работ»: the person's side — the list, their marks (a person's mark always wins over the AI's) and the text to copy.
  // There is no screen method to write the AI's conclusions: only the AI writes them (worksNote below), only the person marks.
  host.rpc.handle('works', (x) => service.personWorks(x));
  host.rpc.handle('worksList', (x) => service.worksList(x));
  host.rpc.handle('worksMark', (x) => service.worksMark(x));
  host.rpc.handle('worksText', () => service.worksText());
  if (host.mcp) {
    host.mcp.handle('chats', () => service.aiChats());
    host.mcp.handle('messages', (x, ctx) => service.aiMessages(x, ctx?.signal));
    host.mcp.handle('search', (x, ctx) => service.aiSearch(x, ctx?.signal));
    host.mcp.handle('file', (x, ctx) => service.aiFile(x, ctx?.signal));
    host.mcp.handle('worksNote', (x, ctx) => service.aiWorksNote(x, ctx?.signal));
    host.mcp.handle('works', (x) => service.aiWorks(x));
    host.mcp.handle('send', (x, ctx) => service.aiSend(x, ctx?.signal));
    host.mcp.handle('listen', () => service.aiListen());
  }
  host.lifecycle.onStop(async () => {
    service.stopWatching();
    await service.stop();
  });
  return service;
}

async function main(): Promise<void> {
  const host = await connect({ manualReady: true });
  // A program before host.secrets answers «нет такого действия»: then nothing of Telegram is kept, the screen says to update.
  const sealOk = await host.secrets.seal('quadro').then(
    () => true,
    () => false,
  );
  const service = serveTelegram(host, undefined, sealOk ? host.secrets : null);
  host.lifecycle.ready();
  // «ИИ на связи»: with a saved session the chats with «ИИ может писать» are watched from the start (pc.background keeps the part).
  void service.startWatching().catch((e: unknown) => console.error(`[ИИ на связи] не запустить: ${(e as Error).message}`));
}

// Started by the program (Node's IPC channel); imported by tests — nothing runs.
if (typeof process.send === 'function' || (process as unknown as { parentPort?: unknown }).parentPort) void main();

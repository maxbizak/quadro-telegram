import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Inbox, INBOX, inboxLine, type InboxLine } from '../pc/inbox';
import { TelegramService } from '../pc/service';
import { Store } from '../pc/store';
import { fakeSealer, msg, push, stubFactory, stubWorld, type StubChat } from './stub-tg';

// «ИИ на связи» (1.7.0), the part's side: new incoming messages of the chats with «ИИ может писать» (and only those the AI may
// read) go into ai-inbox.jsonl — from Telegram's updates and from the minute's check, each once; a chat starts at its last
// message; ai-inbox.jsonl rotates at 1 MB; ai-inbox.alive is kept while watching. Telegram is the stand-in of stub-tg.ts.

const NOW = Date.parse('2026-11-20T12:00:00Z');
const UGC = '-1001234';
const IVAN = '555';
const MOM = '777';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qh-tg-inbox-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(world: StubChat[] = stubWorld(), state?: Parameters<typeof stubFactory>[1]) {
  const stub = stubFactory(world, state);
  const store = new Store(dir, fakeSealer);
  const clock = { now: NOW };
  const logs: string[] = [];
  const inbox = new Inbox(dir, () => clock.now);
  const service = new TelegramService({ store, factory: stub.factory, now: () => clock.now, offsetMin: 180, inbox, manualWatch: true, log: (t) => logs.push(t) });
  return { ...stub, store, service, clock, inbox, logs };
}

async function signedIn(world?: StubChat[]) {
  const s = setup(world);
  await s.service.setKeys({ apiId: '123456', apiHash: '0123456789abcdef0123456789abcdef' });
  await s.service.sendCode({ phone: '+79991234567' });
  await s.service.signIn({ code: '12345' });
  await s.service.password({ password: 'secret' });
  return s;
}

type S = Awaited<ReturnType<typeof signedIn>>;

/** UGC: read and «ИИ может писать»; Иван: read only; Мама: closed. */
async function watching(world?: StubChat[]) {
  const s = await signedIn(world);
  await s.service.setAccess({ id: UGC, allowed: true });
  await s.service.setAccess({ id: UGC, write: true });
  await s.service.setAccess({ id: IVAN, allowed: true });
  await s.service.startWatching();
  const w = s.service.inboxWatcher!;
  await w.check();
  return { ...s, w };
}

const lines = (): InboxLine[] => {
  const f = join(dir, INBOX.file);
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as InboxLine) : [];
};
const state = () => JSON.parse(readFileSync(join(dir, INBOX.state), 'utf8')) as { v: number; last: Record<string, number> };
const alive = () => JSON.parse(readFileSync(join(dir, INBOX.alive), 'utf8')) as { at: string; chats: number };

describe('«ИИ на связи»: the inbox of the part', () => {
  it('starts at each watched chat’s last message — no history replayed; ai-inbox.alive says how many chats', async () => {
    const s = await watching();
    expect(lines()).toEqual([]);
    expect(state()).toEqual({ v: 1, last: { [UGC]: 250 } });
    expect(alive()).toEqual({ at: new Date(NOW).toISOString(), chats: 1 });
    expect(existsSync(join(dir, `${INBOX.alive}.tmp`))).toBe(false); // written whole, by a rename (1.7.2)
    expect(s.state.calls).toContain('onMessage');
    expect(s.state.calls).toContain('tops 1');
  });

  it('writes incoming messages of write chats only: not the account’s own, not service messages, not read-only or closed chats', async () => {
    const s = await watching();
    push(s.world, s.state, UGC, 'Готово, скинул шапку', { attachments: [{ kind: 'photo', downloadable: true }], replyTo: 249 });
    push(s.world, s.state, UGC, 'моё же сообщение', { out: true });
    push(s.world, s.state, UGC, 'с другого устройства владельца', { from: { id: '1', name: 'Владелец' } });
    push(s.world, s.state, UGC, '', { service: 'закрепил сообщение' });
    push(s.world, s.state, IVAN, 'Иван: чат только для чтения');
    push(s.world, s.state, MOM, 'Мама: закрытый чат');
    expect(lines()).toEqual([
      { v: 1, at: '2026-11-20T12:00:05.000Z', chat: { id: UGC, title: 'UGC работа', kind: 'group' }, write: true, from: { name: 'Заказчик', username: 'client' }, id: 251, text: 'Готово, скинул шапку', attachments: ['photo'], replyTo: 249, say: expect.stringMatching(/^Telegram · «UGC работа» \(chat=-?\d+\) · Заказчик \(@client\) \(сообщение 251, ответ на 249, \d\d:\d\d\): «Готово, скинул шапку» \+ фото — ИИ пишет сюда сам/) },
    ]);
    // Every UGC id counted (no line twice later), the other chats not watched at all.
    expect(state().last).toEqual({ [UGC]: 254 });
    await s.w.check();
    expect(lines()).toHaveLength(1);
  });

  it('a lost update still comes with the minute’s check — once; an update after it is not written twice', async () => {
    const s = await watching();
    push(s.world, s.state, UGC, 'первое', { silent: true });
    push(s.world, s.state, UGC, 'второе', { silent: true });
    push(s.world, s.state, UGC, 'своё', { silent: true, from: { id: '1', name: 'Владелец' } });
    await s.w.check();
    expect(lines().map((l) => [l.id, l.text])).toEqual([
      [251, 'первое'],
      [252, 'второе'],
    ]);
    // The same message by update and by check: one line.
    const m = push(s.world, s.state, UGC, 'третье', { silent: true });
    await s.w.check();
    for (const fn of s.state.listeners!) fn(UGC, m, false);
    await s.w.check();
    expect(lines().map((l) => l.id)).toEqual([251, 252, 254]);
  });

  it('after a restart: what came meanwhile is written (the saved place), nothing before it', async () => {
    const s = await watching();
    push(s.world, s.state, UGC, 'до остановки');
    s.service.stopWatching();
    expect(existsSync(join(dir, INBOX.alive))).toBe(false);
    push(s.world, s.state, UGC, 'пока часть не работала', { silent: true });
    const again = setup(s.world, { calls: [], sessions: [], authorized: false, loggedOut: false });
    await again.service.startWatching();
    await again.service.inboxWatcher!.check();
    expect(lines().map((l) => l.text)).toEqual(['до остановки', 'пока часть не работала']);
  });

  it('a change of «Доступ для ИИ» counts without a restart: a new write chat starts at its last message; a removed one is forgotten', async () => {
    const s = await watching();
    await s.service.setAccess({ id: IVAN, write: true });
    await s.w.check();
    expect(state().last).toEqual({ [UGC]: 250, [IVAN]: 2 });
    push(s.world, s.state, IVAN, 'Когда созвон?');
    await s.service.setAccess({ id: UGC, write: false });
    push(s.world, s.state, UGC, 'уже не слушаем');
    await s.w.check();
    expect(lines().map((l) => l.text)).toEqual(['Когда созвон?']);
    expect(state().last).toEqual({ [IVAN]: 3 });
    // Closing the chat takes «ИИ может писать» away: nothing more of it.
    await s.service.setAccess({ id: IVAN, allowed: false });
    push(s.world, s.state, IVAN, 'после закрытия');
    await s.w.check();
    expect(lines()).toHaveLength(1);
    expect(alive().chats).toBe(0);
  });

  it('a write chat the AI may not read (an old file, an export) is not watched', async () => {
    const s = await signedIn();
    const ugc = { id: UGC, kind: 'group', title: 'UGC работа', peer: { type: 'channel', id: '1234', accessHash: '99' }, since: '' };
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ chats: [ugc], all: false, except: [], write: [UGC, MOM] }));
    await s.service.startWatching();
    await s.service.inboxWatcher!.check();
    push(s.world, s.state, MOM, 'не для ИИ');
    push(s.world, s.state, UGC, 'для ИИ');
    expect(lines().map((l) => l.text)).toEqual(['для ИИ']);
    // «ИИ видит все чаты» with the chat closed: not watched either.
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ chats: [ugc], all: true, except: [UGC], write: [UGC] }));
    push(s.world, s.state, UGC, 'закрыт');
    expect(lines()).toHaveLength(1);
  });

  it('Telegram unreachable: the check fails (logged by the timer loop), the other tools still answer; alive goes stale', async () => {
    const s = await watching();
    s.state.topsFails = true;
    await expect(s.w.check()).rejects.toThrow(/Нет связи/);
    expect((await s.service.aiMessages({ chat: UGC, from: '2026-11-01' })).text).toContain('UGC работа');
    // Fresh for 150 s after the last good check, then not refreshed: listen.mjs warns the AI.
    rmSync(join(dir, INBOX.alive));
    s.clock.now += 60_000;
    s.w.heartbeat();
    expect(existsSync(join(dir, INBOX.alive))).toBe(true);
    rmSync(join(dir, INBOX.alive));
    s.clock.now += 120_000;
    s.w.heartbeat();
    expect(existsSync(join(dir, INBOX.alive))).toBe(false);
    s.state.topsFails = false;
    await s.w.check();
    expect(alive().at).toBe(new Date(s.clock.now).toISOString());
  });

  it('logout stops watching and removes ai-inbox.alive; no session — nothing starts', async () => {
    const s = await watching();
    await s.service.logout({});
    expect(s.service.inboxWatcher).toBeNull();
    expect(existsSync(join(dir, INBOX.alive))).toBe(false);
    await s.service.startWatching();
    expect(s.service.inboxWatcher).toBeNull();
    expect(s.state.listeners).toEqual([]);
  });

  it('starts by itself after sign-in', async () => {
    const s = await signedIn();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.service.inboxWatcher?.active).toBe(true);
  });
});

describe('telegram_listen', () => {
  it('gives the command of listen.mjs in the data folder, the watched chats and the rules; journals it', async () => {
    const s = await watching();
    writeFileSync(join(dir, INBOX.listener), '// listener');
    const r = await s.service.aiListen();
    expect(r.text).toContain(`node "${join(dir, 'listen.mjs')}"`);
    expect(r.text).toMatch(/run_in_background/);
    expect(r.text).toContain('«UGC работа»');
    expect(r.text).not.toContain('Иван');
    expect(r.text).toMatch(/не пишите в другие чаты/);
    expect(r.data).toMatchObject({ command: `node "${join(dir, 'listen.mjs')}"`, chats: [{ id: UGC, title: 'UGC работа', kind: 'group' }], signedIn: true });
    expect(s.store.journal()[0]).toMatchObject({ tool: 'listen', chats: ['UGC работа'], messages: 0 });
  });

  it('no chat with «ИИ может писать» — says so and where the owner turns it on; no listener file — refused', async () => {
    const s = await signedIn();
    await expect(s.service.aiListen()).rejects.toThrow(/Нет файла слушателя/);
    writeFileSync(join(dir, INBOX.listener), '// listener');
    const r = await s.service.aiListen();
    expect(r.text).toMatch(/ещё не включил ни в одном чате «ИИ может писать» или «ИИ видит новые сообщения»/);
    expect(r.text).toMatch(/«Доступ для ИИ»/);
  });
});

describe('the inbox file', () => {
  it('a line: the text cut to 2000 characters, the attachments by kind, the chat’s title when there is no author', () => {
    const chat = { id: '-100999', title: 'Канал', kind: 'channel' as const };
    const l = inboxLine(chat, msg(5, 0, 'я'.repeat(2500), { from: null, attachments: [{ kind: 'document', name: 'a.pdf', downloadable: true }] }));
    expect(l.text).toHaveLength(2001);
    expect(l.text.endsWith('…')).toBe(true);
    expect(l.from).toEqual({ name: 'Канал' });
    expect(l.attachments).toEqual(['document']);
    expect(l.replyTo).toBeUndefined();
  });

  it('rotates at 1 MB: the full file becomes ai-inbox.1.jsonl (the older one dropped), the new line starts a new file', () => {
    const inbox = new Inbox(dir);
    const line = inboxLine({ id: '1', title: 'x', kind: 'user' }, msg(1, 0, 'привет'));
    writeFileSync(join(dir, INBOX.rotated), 'old\n');
    writeFileSync(join(dir, INBOX.file), `${'x'.repeat(INBOX.rotateBytes)}\n`);
    inbox.append([line]);
    expect(readFileSync(join(dir, INBOX.rotated), 'utf8').length).toBe(INBOX.rotateBytes + 1);
    expect(readFileSync(join(dir, INBOX.file), 'utf8')).toBe(`${JSON.stringify(line)}\n`);
    inbox.append([line]);
    expect(readFileSync(join(dir, INBOX.file), 'utf8').split('\n')).toHaveLength(3);
  });

  it('a damaged state file reads as empty; alive and dead', () => {
    const inbox = new Inbox(dir, () => NOW);
    writeFileSync(join(dir, INBOX.state), '{oops');
    expect(inbox.state().size).toBe(0);
    inbox.saveState(new Map([['5', 10]]));
    renameSync(join(dir, INBOX.state), join(dir, 'copy.json'));
    renameSync(join(dir, 'copy.json'), join(dir, INBOX.state));
    expect([...inbox.state()]).toEqual([['5', 10]]);
    inbox.alive(3);
    expect(alive()).toEqual({ at: new Date(NOW).toISOString(), chats: 3 });
    inbox.dead();
    inbox.dead();
    expect(existsSync(join(dir, INBOX.alive))).toBe(false);
  });
});

export type { S };

describe('«ИИ видит новые сообщения» (1.7.1): new messages without the right to write', () => {
  it('a watch chat goes into the inbox with write: false; «ИИ может писать» is not needed; telegram_send there stays a draft', async () => {
    const s = await watching();
    await s.service.setAccess({ id: IVAN, watch: true });
    expect(s.store.access()).toMatchObject({ write: [UGC], watch: [IVAN] });
    await s.w.check();
    expect(state().last).toEqual({ [UGC]: 250, [IVAN]: 2 });
    push(s.world, s.state, IVAN, 'Когда будет модель?');
    push(s.world, s.state, UGC, 'И тут новое');
    expect(lines().map((l) => [l.chat.id, l.write, l.text])).toEqual([
      [IVAN, false, 'Когда будет модель?'],
      [UGC, true, 'И тут новое'],
    ]);
    // `say` (1.7.3) — what Quadro Hub 1.0.115 hands the duty chat: where the AI does not write, it says how to answer.
    expect(lines()[0]!.say).toMatch(/«Когда будет модель\?» — ИИ сюда не пишет: пересказ владельцу или черновик$/);
    expect(lines()[1]!.say).toMatch(/— ИИ пишет сюда сам \(telegram_send\)$/);
    await s.w.check();
    expect(alive().chats).toBe(2);
    expect((await s.service.aiSend({ chat: IVAN, text: 'Завтра' })).text).toMatch(/^Черновик/);
    expect(s.state.sent).toEqual([]);
    // The screen and the AI see the mark.
    expect(await s.service.status()).toMatchObject({ writable: 1, watching: 1 });
    expect((await s.service.chats({})).find((c) => c.id === IVAN)).toMatchObject({ allowed: true, write: false, watch: true });
    const chats = await s.service.aiChats();
    expect(chats.text).toMatch(/Иван Петров — личный, chat=555, @ivan_p, ИИ видит новые/);
    expect(chats.text).toMatch(/UGC работа — группа, chat=-1001234, ИИ пишет сам\n/);
    writeFileSync(join(dir, INBOX.listener), '// listener');
    const listen = await s.service.aiListen();
    expect(listen.text).toContain('ИИ пишет сам (1): «UGC работа»');
    expect(listen.text).toContain('ИИ только видит новые (1): «Иван Петров»');
    expect(listen.data).toMatchObject({ chats: [{ id: UGC, write: true }, { id: IVAN, write: false }] });
  });

  it('closing the chat takes «ИИ видит новые сообщения» away; all chats off drops it for the unticked; a closed chat is refused', async () => {
    const s = await watching();
    await s.service.setAccess({ id: IVAN, watch: true });
    await s.service.setAccess({ id: IVAN, allowed: false });
    expect(s.store.access().watch).toEqual([]);
    await expect(s.service.setAccess({ id: MOM, watch: true })).rejects.toThrow(/Сначала откройте ИИ этот чат/);
    // All chats: a watched chat that is not ticked goes when all is switched off.
    await s.service.setAllChats({ on: true });
    const a = s.store.access();
    s.store.setAccess({ ...a, watch: [MOM] });
    await s.service.setAllChats({ on: false });
    expect(s.store.access().watch).toEqual([]);
    // Off by its own switch: gone from the list and from the watcher.
    await s.service.setAccess({ id: UGC, watch: true });
    await s.service.setAccess({ id: UGC, watch: false });
    expect(s.store.access()).toMatchObject({ write: [UGC], watch: [] });
  });

  it('an access.json of 1.7.0 (no watch) reads as before: only the write chats are watched', async () => {
    const s = await signedIn();
    const ugc = { id: UGC, kind: 'group', title: 'UGC работа', peer: { type: 'channel', id: '1234', accessHash: '99' }, since: '' };
    const ivan = { id: IVAN, kind: 'user', title: 'Иван Петров', peer: { type: 'user', id: IVAN, accessHash: '42' }, since: '' };
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ chats: [ugc, ivan], all: false, except: [], write: [UGC] }));
    expect(s.store.access().watch).toEqual([]);
    await s.service.startWatching();
    await s.service.inboxWatcher!.check();
    push(s.world, s.state, IVAN, 'не слушаем');
    push(s.world, s.state, UGC, 'слушаем');
    expect(lines().map((l) => [l.text, l.write])).toEqual([['слушаем', true]]);
  });
});

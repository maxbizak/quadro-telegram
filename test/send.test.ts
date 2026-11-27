import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LIMITS, TelegramService } from '../pc/service';
import { Store, type JournalEntry } from '../pc/store';
import { fakeSealer, SENT_AT, stubFactory, type StubChat } from './stub-tg';

// 1.6.0: «ИИ видит все чаты» (every chat but the closed ones) and telegram_send — by itself in a chat with «ИИ может писать»,
// a draft in any other chat the AI reads, a refusal anywhere else; the limits of this PC; the journal and the notices. Telegram
// is the stand-in of stub-tg.ts: nothing reaches a real account.

const NOW = Date.parse('2026-11-20T12:00:00Z');
const CHAT = readFileSync(join(__dirname, 'fixtures', 'result-chat.json'), 'utf8');
const EXPORTED = '2026-11-20T09:30:00.000Z';
const EXPORT_ID = '-1001987654321';
const UGC = '-1001234';
const IVAN = '555';
const MOM = '777';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'qh-tg-send-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(world?: StubChat[]) {
  const stub = stubFactory(world);
  const store = new Store(dir, fakeSealer);
  const clock = { now: NOW };
  const seen: JournalEntry[] = [];
  const service = new TelegramService({ store, factory: stub.factory, now: () => clock.now, offsetMin: 180, onRead: (e) => seen.push(e) });
  return { ...stub, store, service, clock, seen };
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

async function loadExport(s: S) {
  const { id } = s.service.importStart({ size: CHAT.length, exportedAt: Date.parse(EXPORTED) });
  s.service.importChunk({ id, text: CHAT });
  await s.service.importEnd({ id });
}

const telegramCalls = (s: S, verbs: RegExp) => s.state.calls.filter((c) => verbs.test(c));

describe('«ИИ видит все чаты»', () => {
  it('a file of 1.5 (only the ticked chats) works as before: all off, nothing written by itself', async () => {
    const s = await signedIn();
    const ivan = { id: IVAN, kind: 'user', title: 'Иван Петров', username: 'ivan_p', peer: { type: 'user', id: IVAN, accessHash: '42' }, since: '2026-11-19T10:00:00.000Z' };
    writeFileSync(join(dir, 'access.json'), JSON.stringify({ chats: [ivan] }, null, 1));
    expect(s.store.access()).toEqual({ chats: [ivan], all: false, except: [], write: [], watch: [] });
    expect(await s.service.status()).toMatchObject({ allowed: 1, allChats: false, closed: 0, writable: 0 });
    const chats = await s.service.aiChats();
    expect(chats.text).toContain('Иван Петров');
    expect(chats.text).not.toMatch(/UGC работа|Мама/);
    expect((await s.service.aiMessages({ chat: '@ivan_p', from: '2026-11-01' })).text).toContain('Оплачу в пятницу');
    await expect(s.service.aiMessages({ chat: UGC })).rejects.toThrow(/не разрешён/);
    expect((await s.service.aiSearch({ query: 'опла', from: '2026-10-01' })).text).not.toContain('Личное');
    expect(telegramCalls(s, /^searchAll/)).toEqual([]);
    // Not «ИИ может писать»: a draft, never a message.
    expect((await s.service.aiSend({ chat: IVAN, text: 'Модель будет завтра' })).text).toMatch(/^Черновик/);
    expect(s.state.sent).toEqual([]);
    // A new switch keeps the chat and adds the new fields.
    await s.service.setAccess({ id: UGC, allowed: true });
    expect(JSON.parse(readFileSync(join(dir, 'access.json'), 'utf8'))).toMatchObject({ chats: [{ id: IVAN }, { id: UGC }], all: false, except: [], write: [], watch: [] });
  });

  it('on: every read tool reaches every chat — chats, messages, search (Telegram’s own, once), file, the ledger', async () => {
    const s = await signedIn();
    await s.service.setAllChats({ on: true });
    expect(await s.service.status()).toMatchObject({ allChats: true, allowed: 0 });
    const chats = await s.service.aiChats();
    for (const t of ['UGC работа', 'Иван Петров', 'Мама']) expect(chats.text).toContain(t);
    expect(chats.data).toMatchObject({ all: true });
    expect((await s.service.aiMessages({ chat: 'Мама', from: '2026-11-01' })).text).toContain('Личное');
    expect((await s.service.aiFile({ chat: UGC, message: 30 })).text).toContain('Сделать 3 шапки');
    const found = await s.service.aiSearch({ query: 'опла', from: '2026-10-01' });
    expect(found.text).toMatch(/^Поиск «опла» во всех чатах: 3 сообщ\./);
    for (const t of ['Оплачу в пятницу', 'Оплатил за прошлую неделю', 'Личное']) expect(found.text).toContain(t);
    expect(found.notice).toBe('ИИ искал «опла» во всех чатах');
    expect(telegramCalls(s, /^(searchAll|search )/)).toEqual(['searchAll']);
    const note = await s.service.aiWorksNote({ items: [{ chat: MOM, message: 1, what: 'работа', status: 'unknown' }] });
    expect(note.text).toMatch(/записал 1/);
    expect((await s.service.aiWorks({ status: 'all' })).text).toContain('«Мама»');
    // The screen sees the same marks.
    expect((await s.service.chats({})).map((c) => [c.title, c.allowed, c.write])).toEqual([
      ['UGC работа', true, false],
      ['Иван Петров', true, false],
      ['Мама', true, false],
    ]);
  });

  it('a closed chat is unseen by every tool — even its name, even by the account-wide search', async () => {
    const s = await signedIn();
    await s.service.setAllChats({ on: true });
    await s.service.aiWorksNote({ items: [{ chat: MOM, message: 1, what: 'работа', status: 'unknown' }] });
    await s.service.setAccess({ id: MOM, allowed: false });
    expect(await s.service.status()).toMatchObject({ allChats: true, closed: 1 });
    const chats = await s.service.aiChats();
    expect(chats.text).toContain('кроме закрытых им');
    expect(chats.text).not.toContain('Мама');
    for (const ref of [MOM, 'Мама']) await expect(s.service.aiMessages({ chat: ref })).rejects.toThrow(/не разрешён/);
    await expect(s.service.aiFile({ chat: MOM, message: 1 })).rejects.toThrow(/не разрешён/);
    await expect(s.service.aiSearch({ query: 'опла', chat: MOM })).rejects.toThrow(/не разрешён/);
    const found = await s.service.aiSearch({ query: 'опла', from: '2026-10-01' });
    expect(found.text).not.toMatch(/Личное|Мама/);
    expect(JSON.stringify(found.data)).not.toContain('Мама');
    expect((await s.service.personSearch({ query: 'опла', from: '2026-10-01' })).text).not.toContain('Личное');
    const note = await s.service.aiWorksNote({ items: [{ chat: MOM, message: 1, what: 'работа', status: 'unknown' }] });
    expect(note.text).toMatch(/отказ 1/);
    expect((await s.service.aiWorks({ status: 'all' })).text).not.toContain('Мама');
    // The person still sees the row on the screen.
    expect((await s.service.worksList({})).rows.map((r) => r.chat)).toContain('Мама');
    expect((await s.service.chats({})).find((c) => c.id === MOM)).toMatchObject({ allowed: false, write: false });
    expect((await s.service.access()).map((c) => c.title)).toEqual(['UGC работа', 'Иван Петров']);
    // The AI never reached the closed chat in Telegram.
    expect(s.state.calls.filter((c) => c.endsWith(` ${MOM}`) && !c.startsWith('message'))).toEqual([]);
  });

  it('off again: only the ticked chats; a chat closed or ticked keeps that mark in both modes', async () => {
    const s = await signedIn();
    await s.service.setAccess({ id: IVAN, allowed: true });
    await s.service.setAllChats({ on: true });
    await s.service.setAccess({ id: MOM, allowed: false });
    await s.service.setAllChats({ on: false });
    expect((await s.service.aiChats()).text).not.toMatch(/UGC работа|Мама/);
    expect((await s.service.aiChats()).text).toContain('Иван Петров');
    await s.service.setAllChats({ on: true });
    expect((await s.service.aiChats()).text).not.toContain('Мама');
    // Ticking it again (in either mode) opens it again.
    await s.service.setAllChats({ on: false });
    await s.service.setAccess({ id: MOM, allowed: true });
    await s.service.setAllChats({ on: true });
    expect((await s.service.aiChats()).text).toContain('Мама');
    // Closing a ticked chat while all is on unticks it.
    await s.service.setAccess({ id: IVAN, allowed: false });
    await s.service.setAllChats({ on: false });
    expect((await s.service.aiChats()).text).not.toContain('Иван Петров');
  });

  it('exports’ chats are readable too, with their date; they are never written to', async () => {
    const s = await signedIn();
    await loadExport(s);
    await s.service.setAllChats({ on: true });
    expect((await s.service.aiChats()).text).toMatch(/UGC команда — группа, chat=-1001987654321 \(по выгрузке от 20\.11\.2026/);
    const found = await s.service.aiSearch({ query: 'оплат' });
    expect(found.text).toContain('Чат «UGC команда» (chat=-1001987654321, по выгрузке от 20.11.2026)');
    expect(found.text).toContain('Оплатил, проверь');
    await expect(s.service.setAccess({ id: EXPORT_ID, write: true })).rejects.toThrow(/только в выгрузке/);
    await expect(s.service.aiSend({ chat: EXPORT_ID, text: 'Привет' })).rejects.toMatchObject({ code: 'NOT_WRITABLE' });
    expect(telegramCalls(s, /^(send|saveDraft|draft) /)).toEqual([]);
    expect((await s.service.chats({})).find((c) => c.id === EXPORT_ID)).toMatchObject({ source: 'export', allowed: true, write: false });
  });

  it('without a sign-in: the exports only, and nothing to send', async () => {
    const s = setup();
    await loadExport(s as unknown as S);
    await s.service.setAllChats({ on: true });
    expect((await s.service.aiChats()).text).toContain('UGC команда');
    expect((await s.service.aiSearch({ query: 'оплат' })).text).toContain('UGC команда');
    await expect(s.service.aiSend({ chat: 'UGC команда', text: 'Привет' })).rejects.toThrow(/только в выгрузке/);
  });
});

describe('telegram_send', () => {
  async function writable(s: S, id: string) {
    await s.service.setAccess({ id, allowed: true });
    await s.service.setAccess({ id, write: true });
  }

  it('«ИИ может писать»: sent at once — its number and time back, the notice, the journal (without the text)', async () => {
    const s = await signedIn();
    await writable(s, IVAN);
    expect(await s.service.status()).toMatchObject({ writable: 1 });
    expect((await s.service.aiChats()).text).toContain('Иван Петров — личный, chat=555, @ivan_p, ИИ пишет сам');
    const a = await s.service.aiSend({ chat: '@ivan_p', text: 'Модель будет завтра к вечеру', replyTo: 1 });
    expect(s.state.sent).toEqual([{ chat: IVAN, text: 'Модель будет завтра к вечеру', replyTo: 1 }]);
    expect(a.text).toBe('Отправлено в чат «Иван Петров» (chat=555): сообщение #3, ответ на #1, 2026-11-20 15:00 (UTC+3).');
    expect(a.data).toEqual({ chat: IVAN, sent: true, message: 3, date: SENT_AT });
    expect(a.notice).toBe('ИИ отправил сообщение в «Иван Петров»');
    expect(s.state.calls).not.toContain(`saveDraft ${IVAN}`);
    const j = s.service.journal({})[0]!;
    expect(j).toMatchObject({ tool: 'send', sent: 'message', chats: ['Иван Петров'], chars: 28 });
    expect(s.seen.at(-1)).toMatchObject({ tool: 'send', sent: 'message' });
    for (const f of ['journal.json', 'sends.json']) expect(readFileSync(join(dir, f), 'utf8')).not.toContain('Модель будет');
    // The AI reads its own message back.
    expect((await s.service.aiMessages({ chat: IVAN, from: '2026-11-01', to: '2026-11-21' })).text).toContain('#3 Владелец (@owner) ↩#1: Модель будет завтра к вечеру');
  });

  it('any other chat the AI reads: a draft for the person — never over the person’s own unsent text', async () => {
    const s = await signedIn();
    await s.service.setAccess({ id: IVAN, allowed: true });
    const a = await s.service.aiSend({ chat: 'Иван Петров', text: 'Здравствуйте! Модель готова.' });
    expect(a.text).toMatch(/^Черновик в чате «Иван Петров» — отправьте сами\./);
    expect(a.data).toEqual({ chat: IVAN, sent: false, draft: true });
    expect(a.notice).toBe('ИИ оставил черновик в «Иван Петров»');
    expect(s.state.sent).toEqual([]);
    expect(s.state.drafts).toEqual({ [IVAN]: 'Здравствуйте! Модель готова.' });
    expect(s.service.journal({})[0]).toMatchObject({ tool: 'send', sent: 'draft', chats: ['Иван Петров'] });
    // Its own draft it may replace…
    await s.service.aiSend({ chat: IVAN, text: 'Здравствуйте! Модель готова, ссылка ниже.' });
    expect(s.state.drafts![IVAN]).toBe('Здравствуйте! Модель готова, ссылка ниже.');
    // …the person's own unsent text — never.
    s.state.drafts![IVAN] = 'Мой недописанный ответ';
    await expect(s.service.aiSend({ chat: IVAN, text: 'Другое' })).rejects.toMatchObject({ code: 'DRAFT_BUSY', message: expect.stringMatching(/черновик владельца — не перезаписываю/) });
    expect(s.state.drafts![IVAN]).toBe('Мой недописанный ответ');
  });

  it('a chat the AI may not read: refused like a read, Telegram not asked', async () => {
    const s = await signedIn();
    await s.service.setAccess({ id: IVAN, allowed: true });
    for (const ref of [MOM, 'Мама', 'нет такого']) await expect(s.service.aiSend({ chat: ref, text: 'Привет' })).rejects.toMatchObject({ code: 'NOT_ALLOWED' });
    await s.service.setAllChats({ on: true });
    await s.service.setAccess({ id: MOM, allowed: false });
    await expect(s.service.aiSend({ chat: MOM, text: 'Привет' })).rejects.toThrow(/не разрешён/);
    expect(telegramCalls(s, /^(send|saveDraft|draft) /)).toEqual([]);
    expect(s.service.journal({})[0]).toMatchObject({ tool: 'send', error: expect.stringMatching(/не разрешён/) });
  });

  it('«ИИ может писать» only where the AI reads; closing a chat takes it away; all chats on — writing ticks the chat', async () => {
    const s = await signedIn();
    await expect(s.service.setAccess({ id: MOM, write: true })).rejects.toThrow(/Сначала откройте ИИ этот чат/);
    await writable(s, IVAN);
    await s.service.setAccess({ id: IVAN, allowed: false });
    expect(s.store.access().write).toEqual([]);
    await s.service.setAllChats({ on: true });
    await s.service.setAccess({ id: UGC, write: true });
    expect(s.store.access()).toMatchObject({ write: [UGC], chats: [expect.objectContaining({ id: UGC })] });
    await s.service.setAllChats({ on: false });
    expect(s.store.access().write).toEqual([UGC]);
    await s.service.aiSend({ chat: UGC, text: 'Принято' });
    expect(s.state.sent).toEqual([{ chat: '1234', text: 'Принято' }]);
    await s.service.setAccess({ id: UGC, write: false });
    await s.service.aiSend({ chat: UGC, text: 'Ещё' });
    expect(s.state.sent).toHaveLength(1);
    expect(s.state.drafts!['1234']).toBe('Ещё');
  });

  it('checks the text and the message it answers', async () => {
    const s = await signedIn();
    await writable(s, IVAN);
    for (const text of ['', '   ', undefined, 5]) await expect(s.service.aiSend({ chat: IVAN, text })).rejects.toThrow(/от 1 до 4096/);
    await expect(s.service.aiSend({ chat: IVAN, text: 'я'.repeat(LIMITS.sendChars + 1) })).rejects.toThrow(/до 4096 знаков \(сейчас 4097\)/);
    await expect(s.service.aiSend({ chat: IVAN, text: 'ок', replyTo: 99 })).rejects.toThrow(/Нет сообщения #99/);
    await expect(s.service.aiSend({ chat: IVAN, text: 'ок', replyTo: -1 })).rejects.toThrow(/replyTo/);
    expect(s.state.sent).toEqual([]);
    await s.service.aiSend({ chat: IVAN, text: 'я'.repeat(LIMITS.sendChars) });
    expect(s.state.sent).toHaveLength(1);
  });

  it('a link lost while sending: «могло уйти» — counted, and the AI is told to look before sending again', async () => {
    const s = await signedIn();
    await writable(s, IVAN);
    s.state.sendFails = 'TIMEOUT';
    await expect(s.service.aiSend({ chat: IVAN, text: 'Привет' })).rejects.toMatchObject({ code: 'MAYBE_SENT', message: expect.stringMatching(/могло уйти.*telegram_messages/) });
    expect(s.store.sends(s.clock.now)).toHaveLength(1);
  });
});

describe('the limits of telegram_send on this PC', () => {
  it('5 in one chat a minute (drafts too); another chat still goes; a minute later — again', async () => {
    const s = await signedIn();
    await s.service.setAccess({ id: IVAN, allowed: true });
    await s.service.setAccess({ id: IVAN, write: true });
    await s.service.setAccess({ id: UGC, allowed: true });
    for (let i = 0; i < 4; i++) {
      await s.service.aiSend({ chat: IVAN, text: `сообщение ${i}` });
      s.clock.now += 5_000;
    }
    await s.service.setAccess({ id: IVAN, write: false });
    await s.service.aiSend({ chat: IVAN, text: 'черновик' });
    await expect(s.service.aiSend({ chat: IVAN, text: 'ещё' })).rejects.toMatchObject({ code: 'RATE_LIMIT', message: 'Предел отправки на этом ПК: не больше 5 в один чат за минуту (сообщения и черновики вместе). Следующее можно через 40 с.' });
    // A refusal is not counted; another chat is not held.
    expect(s.store.sends(s.clock.now)).toHaveLength(5);
    await s.service.aiSend({ chat: UGC, text: 'в другой чат' });
    s.clock.now += 40_000;
    await s.service.aiSend({ chat: IVAN, text: 'снова можно' });
    expect(s.state.sent).toHaveLength(4);
  });

  it('20 an hour across chats — it says when the next one frees up', async () => {
    const s = await signedIn();
    await s.service.setAllChats({ on: true });
    for (let i = 0; i < 20; i++) {
      await s.service.aiSend({ chat: [UGC, IVAN, MOM][i % 3], text: `№${i}` });
      s.clock.now += 60_000;
    }
    // The first went at 12:00 UTC (15:00 on the PC), now it is 12:20 UTC: the 21st may go at 13:00 UTC — in 40 minutes.
    await expect(s.service.aiSend({ chat: UGC, text: 'ещё' })).rejects.toThrow('Предел отправки на этом ПК: не больше 20 за час (сообщения и черновики вместе). Следующее можно через 40 мин (в 16:00).');
  });

  it('100 a day, kept on the PC across restarts', async () => {
    const s = await signedIn();
    await s.service.setAccess({ id: IVAN, allowed: true });
    // 100 over the last 22 hours (5 an hour at most), the oldest 22 h ago.
    for (let i = 0; i < 100; i++) s.store.addSend({ at: NOW - 22 * 3_600_000 + i * 13 * 60_000, chat: i % 2 ? UGC : MOM });
    s.clock.now = NOW + 30 * 60_000;
    await expect(s.service.aiSend({ chat: IVAN, text: 'ещё' })).rejects.toThrow(/не больше 100 за сутки .* через 1 ч 30 мин \(2026-11-20 17:00\)/);
    const again = new TelegramService({ store: new Store(dir, fakeSealer), factory: stubFactory().factory, now: () => NOW + 30 * 60_000, offsetMin: 180 });
    await expect(again.aiSend({ chat: IVAN, text: 'ещё' })).rejects.toMatchObject({ code: 'RATE_LIMIT' });
    // The marks keep ids and times only, a day at most; «Выйти и удалить ключи» removes them.
    expect(readFileSync(join(dir, 'sends.json'), 'utf8')).not.toMatch(/ещё|Иван/);
    await s.service.logout({ keys: true });
    expect(existsSync(join(dir, 'sends.json'))).toBe(false);
  });
});

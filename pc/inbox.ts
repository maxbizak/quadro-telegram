import { appendFileSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChatKind, TgMessage } from './types';

// «ИИ на связи» (1.7.0): new incoming messages of the chats where the person allowed «ИИ может писать» (or, 1.7.1, «ИИ видит новые
// сообщения» without writing), one JSON line each, in the
// part's own data folder — listen.mjs (started by the AI in its chat) reads them and wakes the AI's session. Nothing goes to Hub.
//   ai-inbox.jsonl         the lines (renamed to ai-inbox.1.jsonl at 1 MB, the older one dropped)
//   ai-inbox-state.json    the last message id seen per watched chat (no replay after a restart, no line twice)
//   ai-inbox.alive         the part watches: when it last checked and how many chats (listen.mjs warns when it is old or gone)

export const INBOX = {
  file: 'ai-inbox.jsonl',
  rotated: 'ai-inbox.1.jsonl',
  state: 'ai-inbox-state.json',
  alive: 'ai-inbox.alive',
  /** The listener's copy (bundled next to the part, copied on every start). */
  listener: 'listen.mjs',
  rotateBytes: 1024 * 1024,
  textChars: 2000,
} as const;

export interface InboxLine {
  v: 1;
  /** When the message was written (ISO). */
  at: string;
  chat: { id: string; title: string; kind: ChatKind };
  /** The AI sends there by itself (1.7.1); else telegram_send leaves a draft. A line of 1.7.0 has none — it was a write chat. */
  write: boolean;
  from: { name: string; username?: string };
  id: number;
  text: string;
  /** Kinds of its attachments (photo, document…), never their content. */
  attachments: string[];
  replyTo?: number;
  /**
   * The line as the person's program says it to the AI (1.7.3): Quadro Hub 1.0.115 («ИИ на связи») reads `say` of any app's
   * ai-inbox.jsonl and wakes the duty chat with it — no listener in the chat. People's words are quoted and cleaned.
   */
  say: string;
}

const KIND_WORD: Record<string, string> = { photo: 'фото', image: 'картинка', video: 'видео', audio: 'аудио', voice: 'голосовое', document: 'файл', sticker: 'стикер', webpage: 'ссылка', contact: 'контакт', location: 'место', poll: 'опрос' };

/** People's words on one line: no control or direction-changing characters, no «» that would close ours. */
export function cleanWords(text: string): string {
  return String(text ?? '')
    .replace(/\r\n|\r|\n|\u2028|\u2029/g, ' / ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, ' ')
    .replace(/«/g, '‹')
    .replace(/»/g, '›')
    .replace(/ {2,}/g, ' ')
    .trim();
}

/** «14:03» in the PC's time. */
function hhmm(iso: string): string {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '--:--';
}

/** What the AI reads: the chat, who, when, the words — and, where it may not write, how it answers there. */
export function sayOf(line: Omit<InboxLine, 'say'>): string {
  const who = `${cleanWords(line.from.name) || 'без имени'}${line.from.username ? ` (@${cleanWords(line.from.username)})` : ''}`;
  const att = line.attachments.length ? ` + ${line.attachments.map((k) => KIND_WORD[k] ?? 'вложение').join(', ')}` : '';
  const reply = line.replyTo ? `, ответ на ${line.replyTo}` : '';
  const how = line.write ? ' — ИИ пишет сюда сам (telegram_send)' : ' — ИИ сюда не пишет: пересказ владельцу или черновик';
  return `Telegram · «${cleanWords(line.chat.title)}» (chat=${line.chat.id}) · ${who} (сообщение ${line.id}${reply}, ${hhmm(line.at)}): «${cleanWords(line.text)}»${att}${how}`;
}

/** One message as a line of the inbox: its text cut to 2000 characters. */
export function inboxLine(chat: { id: string; title: string; kind: ChatKind; write?: boolean }, m: TgMessage): InboxLine {
  const text = m.text.length > INBOX.textChars ? `${m.text.slice(0, INBOX.textChars)}…` : m.text;
  const from = m.from ? { name: m.from.name, ...(m.from.username ? { username: m.from.username } : {}) } : { name: chat.title };
  const line = { v: 1 as const, at: m.date, chat: { id: chat.id, title: chat.title, kind: chat.kind }, write: chat.write !== false, from, id: m.id, text, attachments: m.attachments.map((a) => a.kind), ...(m.replyTo ? { replyTo: m.replyTo } : {}) };
  return { ...line, say: sayOf(line) };
}

/** The inbox's files in the part's data folder. */
export class Inbox {
  constructor(
    readonly dir: string,
    private readonly now: () => number = Date.now,
  ) {}

  path(name: string): string {
    return join(this.dir, name);
  }

  /** The last message id seen per chat id. */
  state(): Map<string, number> {
    try {
      const f = JSON.parse(readFileSync(this.path(INBOX.state), 'utf8')) as { last?: Record<string, unknown> };
      return new Map(Object.entries(f.last ?? {}).filter((e): e is [string, number] => Number.isInteger(e[1]) && (e[1] as number) >= 0));
    } catch {
      return new Map();
    }
  }

  saveState(last: Map<string, number>): void {
    const tmp = this.path(`${INBOX.state}.tmp`);
    writeFileSync(tmp, JSON.stringify({ v: 1, last: Object.fromEntries(last) }));
    renameSync(tmp, this.path(INBOX.state));
  }

  /** Appends lines; the file is renamed to ai-inbox.1.jsonl first when it has reached 1 MB. */
  append(lines: InboxLine[]): void {
    if (!lines.length) return;
    const file = this.path(INBOX.file);
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // none yet
    }
    if (size >= INBOX.rotateBytes) {
      rmSync(this.path(INBOX.rotated), { force: true });
      renameSync(file, this.path(INBOX.rotated));
    }
    appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
  }

  /** The part watches `chats` chats now. */
  alive(chats: number): void {
    // Whole at once (1.7.2): listen.mjs reads this file every 2 s, and a plain write (empty first, then the text) let it read an empty
    // file and warn «Telegram не запущен» while the part worked (27.11). A rename replaces it in one step; if Windows refuses the
    // rename at that moment, the plain write is better than none.
    const file = this.path(INBOX.alive);
    const text = JSON.stringify({ at: new Date(this.now()).toISOString(), chats });
    const tmp = `${file}.tmp`;
    try {
      writeFileSync(tmp, text);
      renameSync(tmp, file);
    } catch {
      rmSync(tmp, { force: true });
      writeFileSync(file, text);
    }
  }

  /** The part stopped watching (stop, logout). */
  dead(): void {
    rmSync(this.path(INBOX.alive), { force: true });
  }
}

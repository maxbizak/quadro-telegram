import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ExportChat } from './export';
import type { LedgerRow } from './ledger';
import type { ChatKind, PeerRef } from './types';

// What the part keeps, all in its own data folder on the PC (pc.files.own) — nothing goes to Hub's server:
//   secret.bin   api_id, api_hash and the Telegram session, sealed by Windows (DPAPI, bound to this app and this Windows user)
//   access.json  what the AI may read and write: the chats the person ticked (id, kind, title, how to address it); since 1.6.0 also
//                «ИИ видит все чаты» (all) with the chats closed then (except), and the chats where the AI sends by itself (write);
//                since 1.7.1 the chats whose new messages the AI learns of at once without writing there (watch)
//                A file of 1.5 has only `chats`: the same as before — only the ticked chats, nothing written by itself
//   journal.json what the AI did: when, which tool, which chats, how many messages and bytes — never the content
//   sends.json   when the AI sent a message or left a draft, and in which chat (ids and times of the last day only): the limits
//   files/       attachments the AI asked for that are not pictures or text (to read on this PC), the newest 100
//   exports.bin  chats of Telegram Desktop's exports the person loaded (no sign-in needed), sealed by Windows like the session
//   works.bin    «Учёт работ»: the works the AI noted (who, what, the sum, paid or not) and the person's marks, sealed the same way

export interface Sealer {
  seal(data: Uint8Array | string): Promise<Uint8Array>;
  unseal(sealed: Uint8Array): Promise<Uint8Array>;
}

export interface Secret {
  apiId: number;
  apiHash: string;
  session: string;
  /** Whose keys made this session: the person's own (my.telegram.org) or the publisher's («ключи Quadro»). */
  source: 'own' | 'publisher';
}

export interface AllowedChat {
  id: string;
  kind: ChatKind;
  title: string;
  username?: string;
  peer: PeerRef;
  /** When the person allowed it (ISO). */
  since: string;
  /** A chat of a loaded export (Telegram Desktop's), not of the signed-in account. */
  source?: 'export';
}

/**
 * «Доступ для ИИ» as kept in access.json. `all` off — the AI reads only `chats` (as in 1.5); on — every chat of the account and of
 * the loaded exports but those in `except`. `write` — chats where telegram_send sends by itself (only while the AI may read them);
 * in every other readable chat it leaves a draft.
 */
export interface Access {
  chats: AllowedChat[];
  all: boolean;
  except: string[];
  write: string[];
  /** «ИИ видит новые сообщения» (1.7.1): new messages reach the AI at once (listen.mjs) — no right to write; `write` implies it. */
  watch: string[];
}

/** One message or draft of telegram_send: when (ms) and where (chat id) — for the limits, never the text. */
export interface SendMark {
  at: number;
  chat: string;
}

export interface JournalEntry {
  at: string;
  tool: string;
  chats: string[];
  messages: number;
  files: number;
  bytes: number;
  /** What the AI searched for (its own words, not the chats' content). */
  query?: string;
  /** Rows of «Учёт работ» the AI wrote or read — how many only, never sums or names. */
  rows?: number;
  /** telegram_send: a message sent, or a draft left for the person; `chars` — how long the text was (never the text). */
  sent?: 'message' | 'draft';
  chars?: number;
  error?: string;
}

const JOURNAL_MAX = 500;
const DAY_MS = 86_400_000;
const ids = (v: unknown): string[] => (Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string' && x !== ''))] : []);
const FILES_MAX = 100;

export class Store {
  constructor(
    private readonly dir: string,
    private readonly sealer: Sealer | null,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Windows can protect the session (a program that gives host.secrets). */
  get canSeal(): boolean {
    return !!this.sealer;
  }

  private path(name: string): string {
    return join(this.dir, name);
  }

  private readJson<T>(name: string, fallback: T): T {
    try {
      return JSON.parse(readFileSync(this.path(name), 'utf8')) as T;
    } catch {
      return fallback;
    }
  }

  /** Written whole or not at all (a new file, then renamed over the old one). */
  private writeFile(name: string, data: string | Uint8Array): void {
    const tmp = this.path(`${name}.tmp`);
    writeFileSync(tmp, data);
    renameSync(tmp, this.path(name));
  }

  async secret(): Promise<Secret | null> {
    if (!this.sealer || !existsSync(this.path('secret.bin'))) return null;
    try {
      const raw = Buffer.from(await this.sealer.unseal(new Uint8Array(readFileSync(this.path('secret.bin'))))).toString('utf8');
      const s = JSON.parse(raw) as Partial<Secret>;
      return typeof s.apiId === 'number' && typeof s.apiHash === 'string'
        ? { apiId: s.apiId, apiHash: s.apiHash, session: typeof s.session === 'string' ? s.session : '', source: s.source === 'publisher' ? 'publisher' : 'own' }
        : null;
    } catch {
      // Sealed by another Windows user or a damaged file: as if nothing was kept.
      return null;
    }
  }

  async saveSecret(s: Secret): Promise<void> {
    if (!this.sealer) throw new Error('Программа Quadro Hub не умеет защищать сессию: обновите программу');
    this.writeFile('secret.bin', await this.sealer.seal(JSON.stringify(s)));
  }

  /** «Выйти»: the session goes; the keys stay unless `keys` (then nothing of Telegram is left on the PC). */
  async forget(keys: boolean): Promise<void> {
    const s = await this.secret();
    if (keys || !s) rmSync(this.path('secret.bin'), { force: true });
    else await this.saveSecret({ ...s, session: '' });
    rmSync(this.path('files'), { recursive: true, force: true });
    if (keys) {
      rmSync(this.path('access.json'), { force: true });
      rmSync(this.path('journal.json'), { force: true });
      rmSync(this.path('sends.json'), { force: true });
      rmSync(this.path('exports.bin'), { force: true });
      rmSync(this.path('works.bin'), { force: true });
    }
  }

  /** «Учёт работ» (sealed); none — nothing noted yet, another Windows user's file, or no sealing. */
  async works(): Promise<LedgerRow[]> {
    if (!this.sealer || !existsSync(this.path('works.bin'))) return [];
    try {
      const raw = Buffer.from(await this.sealer.unseal(new Uint8Array(readFileSync(this.path('works.bin'))))).toString('utf8');
      const list = (JSON.parse(raw) as { rows?: LedgerRow[] }).rows;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async saveWorks(rows: LedgerRow[]): Promise<void> {
    if (!rows.length) return void rmSync(this.path('works.bin'), { force: true });
    if (!this.sealer) throw new Error('Программа Quadro Hub не умеет защищать учёт работ: обновите программу');
    this.writeFile('works.bin', await this.sealer.seal(JSON.stringify({ rows })));
  }

  /** The loaded exports' chats (sealed); none — nothing loaded, another Windows user's file, or no sealing. */
  async exports(): Promise<ExportChat[]> {
    if (!this.sealer || !existsSync(this.path('exports.bin'))) return [];
    try {
      const raw = Buffer.from(await this.sealer.unseal(new Uint8Array(readFileSync(this.path('exports.bin'))))).toString('utf8');
      const list = (JSON.parse(raw) as { chats?: ExportChat[] }).chats;
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  async saveExports(chats: ExportChat[]): Promise<void> {
    if (!chats.length) return void rmSync(this.path('exports.bin'), { force: true });
    if (!this.sealer) throw new Error('Программа Quadro Hub не умеет защищать выгрузку: обновите программу');
    this.writeFile('exports.bin', await this.sealer.seal(JSON.stringify({ chats })));
  }

  /** «Доступ для ИИ»; a file of 1.5 (only `chats`) reads as before: the ticked chats, all off, nothing written by itself. */
  access(): Access {
    const f = this.readJson<Partial<Record<keyof Access, unknown>>>('access.json', {});
    return { chats: Array.isArray(f.chats) ? (f.chats as AllowedChat[]) : [], all: f.all === true, except: ids(f.except), write: ids(f.write), watch: ids(f.watch) };
  }

  setAccess(a: Access): void {
    this.writeFile('access.json', JSON.stringify({ chats: a.chats, all: a.all, except: ids(a.except), write: ids(a.write), watch: ids(a.watch) }, null, 1));
  }

  /** The chats the person ticked (what the AI reads while «ИИ видит все чаты» is off). */
  allowed(): AllowedChat[] {
    return this.access().chats;
  }

  /** New ticked chats; the rest of «Доступ для ИИ» stays (a chat no longer ticked keeps no «ИИ может писать» while all is off). */
  setAllowed(chats: AllowedChat[]): void {
    const a = this.access();
    const ticked = new Set(chats.map((c) => c.id));
    this.setAccess({ ...a, chats, write: a.all ? a.write : a.write.filter((id) => ticked.has(id)), watch: a.all ? a.watch : a.watch.filter((id) => ticked.has(id)) });
  }

  /** The AI's messages and drafts of the last day (for the limits). */
  sends(now: number): SendMark[] {
    const list = this.readJson<SendMark[]>('sends.json', []);
    return Array.isArray(list) ? list.filter((s) => s && typeof s.at === 'number' && typeof s.chat === 'string' && now - s.at < DAY_MS && s.at <= now + 60_000) : [];
  }

  addSend(mark: SendMark): void {
    this.writeFile('sends.json', JSON.stringify([...this.sends(mark.at), mark]));
  }

  journal(): JournalEntry[] {
    const list = this.readJson<JournalEntry[]>('journal.json', []);
    return Array.isArray(list) ? list : [];
  }

  addJournal(entry: JournalEntry): void {
    this.writeFile('journal.json', JSON.stringify([entry, ...this.journal()].slice(0, JOURNAL_MAX)));
  }

  clearJournal(): void {
    rmSync(this.path('journal.json'), { force: true });
  }

  /** An attachment kept for the AI on this PC; the oldest go beyond the newest 100. */
  saveFile(name: string, bytes: Buffer): string {
    const dir = this.path('files');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, bytes);
    const all = readdirSync(dir)
      .map((n) => ({ n, t: statSync(join(dir, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of all.slice(FILES_MAX)) rmSync(join(dir, old.n), { force: true });
    return file;
  }
}

import { inboxLine, type Inbox, type InboxLine } from './inbox';
import type { ChatKind, Me, PeerRef, TgApi, TgMessage } from './types';

// «ИИ на связи» (1.7.0): while the person is signed in, the part watches the chats where the AI may write by itself and writes
// each new incoming message into ai-inbox.jsonl (inbox.ts). Two ways in: Telegram's updates (at once) and a check every minute
// (one messages.getPeerDialogs, then the history after the last seen id of each chat whose top message moved) — so what an update
// lost over a reconnect still comes. A per-chat last id (ai-inbox-state.json) keeps every message to one line; a chat seen for
// the first time starts at its current last message (no history replayed). Errors are only logged: the AI's tools never wait on it.

export interface WatchedChat {
  id: string;
  title: string;
  kind: ChatKind;
  peer: PeerRef;
  /** The AI sends there by itself (else it only sees new messages, 1.7.1). */
  write: boolean;
}

export interface WatchDeps {
  inbox: Inbox;
  /** The chats watched now (read anew each time: a change of «Доступ для ИИ» counts at once). */
  chats(): WatchedChat[];
  /** The signed-in client (the service's own: the AI's tools and the watcher share it). */
  client(): Promise<TgApi>;
  me(c: TgApi): Promise<Me>;
  now?: () => number;
  log?: (text: string) => void;
  /** Tests: no timers, the checks are called by hand. */
  manual?: boolean;
}

export const WATCH = {
  checkMs: 60_000,
  aliveMs: 30_000,
  /** ai-inbox.alive is written only while the last good check is this fresh. */
  freshMs: 150_000,
  /** Retries after a failed check: 5 s, 10 s, 20 s… up to a minute. */
  retryMs: 5_000,
  /** History read after the last seen id: a page, and pages per chat per check (beyond — skipped to the newest). */
  page: 50,
  pages: 4,
} as const;

const DAY_MS = 86_400_000;

export class InboxWatcher {
  private running = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private sub: { client: TgApi; off: () => void } | null = null;
  private last = new Map<string, number>();
  private meId: string | null = null;
  private failures = 0;
  private lastOk = 0;
  private watched = 0;
  private busy: Promise<void> | null = null;
  private again = false;

  constructor(private readonly d: WatchDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  get active(): boolean {
    return this.running;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = this.d.inbox.state();
    if (this.d.manual) return;
    this.schedule(0);
    this.beat = setInterval(() => this.heartbeat(), WATCH.aliveMs);
    this.beat.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    if (this.beat) clearInterval(this.beat);
    this.timer = this.beat = null;
    this.unsubscribe();
    try {
      this.d.inbox.dead();
    } catch (e) {
      this.log(`ai-inbox.alive не удалить: ${errText(e)}`);
    }
  }

  /** «Доступ для ИИ» changed: check soon (a new chat starts at its current last message). */
  kick(): void {
    if (this.running && !this.d.manual) this.schedule(1_000);
  }

  private schedule(ms: number): void {
    if (!this.running) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.loop(), ms);
    this.timer.unref?.();
  }

  private async loop(): Promise<void> {
    this.timer = null;
    let next: number = WATCH.checkMs;
    try {
      await this.check();
      this.failures = 0;
    } catch (e) {
      this.failures++;
      next = Math.min(WATCH.checkMs, WATCH.retryMs * 2 ** (this.failures - 1));
      this.log(`проверка не удалась (${this.failures}): ${errText(e)}`);
    }
    if (this.running && !this.timer) this.schedule(next);
  }

  /** Writes ai-inbox.alive while the last good check is fresh. */
  heartbeat(): void {
    if (!this.running || this.now() - this.lastOk > WATCH.freshMs) return;
    try {
      this.d.inbox.alive(this.watched);
    } catch (e) {
      this.log(`ai-inbox.alive не записать: ${errText(e)}`);
    }
  }

  /** One check (one at a time; asked again meanwhile — once more after it). */
  async check(): Promise<void> {
    if (this.busy) {
      this.again = true;
      return this.busy;
    }
    this.busy = (async () => {
      try {
        do {
          this.again = false;
          await this.checkOnce();
        } while (this.again && this.running);
      } finally {
        this.busy = null;
      }
    })();
    return this.busy;
  }

  private async checkOnce(): Promise<void> {
    if (!this.running) return;
    const chats = this.d.chats();
    const ids = new Set(chats.map((c) => c.id));
    // A chat no longer watched forgets its place: opened again later, it starts at its last message then.
    let changed = false;
    for (const id of [...this.last.keys()]) if (!ids.has(id)) changed = this.last.delete(id) || changed;
    if (!chats.length) {
      this.unsubscribe();
      if (changed) this.d.inbox.saveState(this.last);
      this.ok(0);
      return;
    }
    const c = await this.d.client();
    this.subscribe(c);
    this.meId ??= (await this.d.me(c)).id;
    const tops = new Map<string, number>();
    for (let i = 0; i < chats.length; i += 100) for (const [id, top] of await c.tops(chats.slice(i, i + 100).map((x) => x.peer))) tops.set(id, top);
    const fresh: Array<{ chat: WatchedChat; list: TgMessage[]; top: number }> = [];
    for (const chat of chats) {
      const top = tops.get(chat.id);
      const seen = this.last.get(chat.id);
      if (top === undefined || seen === undefined || top <= seen) continue;
      const list: TgMessage[] = [];
      let after = seen;
      for (let p = 0; p < WATCH.pages; p++) {
        const got = await c.read(chat.peer, { fromMs: 0, toMs: this.now() + DAY_MS, afterId: after, limit: WATCH.page });
        list.push(...got);
        if (got.length < WATCH.page) break;
        after = got.at(-1)!.id;
      }
      fresh.push({ chat, list, top });
    }
    if (!this.running) return;
    // Applied at once (no await below): an update that came meanwhile is not written twice.
    const lines: InboxLine[] = [];
    for (const chat of chats) {
      const top = tops.get(chat.id);
      if (top !== undefined && !this.last.has(chat.id)) {
        this.last.set(chat.id, top);
        changed = true;
      }
    }
    for (const { chat, list, top } of fresh) {
      let last = this.last.get(chat.id) ?? 0;
      for (const m of [...list].sort((a, b) => a.id - b.id)) {
        if (m.id <= last) continue;
        last = m.id;
        if (this.incoming(m, false)) lines.push(inboxLine(chat, m));
      }
      // More than the pages read: the rest is skipped (the AI reads the chat itself if it needs to).
      this.last.set(chat.id, Math.max(last, list.length >= WATCH.page * WATCH.pages ? top : 0));
      changed = true;
    }
    if (lines.length) this.d.inbox.append(lines);
    if (changed) this.d.inbox.saveState(this.last);
    this.ok(chats.length);
  }

  private ok(watched: number): void {
    this.lastOk = this.now();
    this.watched = watched;
    this.heartbeat();
  }

  /** Not written by the account itself, not a service message. */
  private incoming(m: TgMessage, out: boolean): boolean {
    if (out || m.service) return false;
    return !(m.from && this.meId && m.from.id === this.meId);
  }

  /** A message pushed by Telegram: written at once if its chat is watched and it is new. */
  private onUpdate(chatId: string, m: TgMessage, out: boolean): void {
    if (!this.running) return;
    try {
      const chat = this.d.chats().find((c) => c.id === chatId);
      if (!chat) return;
      const seen = this.last.get(chatId);
      if (seen !== undefined && m.id <= seen) return;
      this.last.set(chatId, m.id);
      if (this.incoming(m, out)) this.d.inbox.append([inboxLine(chat, m)]);
      this.d.inbox.saveState(this.last);
    } catch (e) {
      this.log(`новое сообщение не записать: ${errText(e)}`);
    }
  }

  private subscribe(c: TgApi): void {
    if (this.sub?.client === c) return;
    this.unsubscribe();
    this.sub = { client: c, off: c.onMessage((chatId, m, out) => this.onUpdate(chatId, m, out)) };
  }

  private unsubscribe(): void {
    try {
      this.sub?.off();
    } catch {
      // a closed client
    }
    this.sub = null;
  }

  private log(text: string): void {
    this.d.log?.(`[ИИ на связи] ${text}`);
  }
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

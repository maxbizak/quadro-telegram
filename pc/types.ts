// What the part knows of Telegram, independent of the MTProto library: the service (service.ts) works with TgApi, the real client
// is teleproto (mtproto.ts), the tests give a stand-in (test/stub-tg.ts). Reading, and one way to write since 1.6.0: a text message
// or a draft in the chat's input field (telegram_send). Nothing here deletes, edits, forwards, reacts or marks as read.

export type ChatKind = 'user' | 'bot' | 'group' | 'channel';

/** How to address a chat again after a restart (MTProto input peer): kept on the PC only. */
export interface PeerRef {
  type: 'user' | 'chat' | 'channel';
  id: string;
  accessHash?: string;
}

export interface TgChat {
  /** Telegram's id of the dialog (as Bot API marks it: -100… channels, -… groups). */
  id: string;
  kind: ChatKind;
  title: string;
  username?: string;
  unread?: number;
  /** The last message's time, ISO. */
  lastAt?: string;
  peer: PeerRef;
}

export type AttachmentKind = 'photo' | 'image' | 'video' | 'audio' | 'voice' | 'document' | 'sticker' | 'webpage' | 'contact' | 'location' | 'poll' | 'other';

export interface TgAttachment {
  kind: AttachmentKind;
  name?: string;
  mime?: string;
  size?: number;
  /** A link preview's address, title and words. */
  url?: string;
  title?: string;
  description?: string;
  /** Can be fetched with the file tool. */
  downloadable: boolean;
  /** An export's file: where it lies inside the export's folder (and its preview picture), read only from a folder given to read. */
  path?: string;
  thumbPath?: string;
}

export interface TgMessage {
  id: number;
  /** ISO time. */
  date: string;
  editDate?: string;
  from: { id: string; name: string; username?: string } | null;
  text: string;
  links: string[];
  attachments: TgAttachment[];
  replyTo?: number;
  forwardedFrom?: string;
  /** A service message («X joined», «pinned»…), in words. */
  service?: string;
  /** Messages sent together (an album). */
  groupId?: string;
}

export interface ReadOptions {
  /** Only messages at or after this time (ms). */
  fromMs: number;
  /** Only messages at or before this time (ms). */
  toMs: number;
  /** Continue after this message id (oldest → newest). */
  afterId?: number;
  limit: number;
}

export interface SearchOptions {
  limit: number;
  fromMs?: number;
  toMs?: number;
}

export interface Downloaded {
  bytes: Buffer;
  mime: string;
  name: string;
  kind: AttachmentKind;
}

export interface LoginState {
  step: 'code' | 'qr' | 'password' | 'done' | 'error';
  /** The code went to the Telegram app (not SMS). */
  viaApp?: boolean;
  /** The 2FA password's hint, if the person set one. */
  hint?: string;
  /** The last password was wrong (asked again). */
  wrong?: boolean;
  /** QR sign-in: the code to show (tg://login?token=…) and until when it lives (ms). */
  url?: string;
  expiresMs?: number;
  /** step «error»: why the QR sign-in stopped. */
  message?: string;
}

export interface Me {
  id: string;
  name: string;
  username?: string;
}

/** A message found by the account-wide search, with its chat. */
export interface TgFound {
  chat: TgChat;
  message: TgMessage;
}

/** A connected MTProto client of the person's account: login, reading, a text message or a draft — nothing else. */
export interface TgApi {
  /** The link still works (false after a dropped connection or a call that never came back: make a new client). */
  alive(): boolean;
  /** Is the session signed in. */
  authorized(): Promise<boolean>;
  me(): Promise<Me>;
  sendCode(phone: string): Promise<LoginState>;
  signIn(code: string): Promise<LoginState>;
  checkPassword(password: string): Promise<LoginState>;
  /**
   * Sign-in by a QR code (Telegram on the phone → Settings → Devices → «Подключить устройство»): `onQr` gets each new code
   * (tg://login?token=…, a fresh one about every 30 s) until it is scanned; `password` — the cloud password, when the account has
   * one (called again after a wrong one). Resolves when signed in; `signal` stops it.
   */
  qrLogin(o: { onQr(url: string, expiresMs: number): void; password(o: { hint?: string; wrong: boolean }): Promise<string>; signal: AbortSignal }): Promise<void>;
  /** Ends this session on Telegram's side too (it disappears from «Устройства»). */
  logOut(): Promise<void>;
  /** The session to keep (sealed on the PC). */
  session(): string;
  chats(limit: number): Promise<TgChat[]>;
  /** Oldest → newest within the period. */
  read(peer: PeerRef, o: ReadOptions): Promise<TgMessage[]>;
  /** Newest first. */
  search(peer: PeerRef, query: string, o: SearchOptions): Promise<TgMessage[]>;
  /** Every chat of the account at once, newest first (Telegram's global search), each message with its chat. */
  searchAll(query: string, o: SearchOptions): Promise<TgFound[]>;
  message(peer: PeerRef, id: number): Promise<TgMessage | null>;
  /** One attachment of a message; `thumb` — its preview picture (videos, documents). Null — nothing to fetch. */
  download(peer: PeerRef, id: number, o: { maxBytes: number; thumb?: boolean; signal?: AbortSignal }): Promise<Downloaded | null>;
  /** Sends a text message as the person — the text as it is, no markup; `replyTo` — an answer to that message. Its id and time. */
  send(peer: PeerRef, text: string, o: { replyTo?: number }): Promise<{ id: number; date: string }>;
  /** The chat's unsent draft (the text in its input field); '' — none. */
  draft(peer: PeerRef): Promise<string>;
  /** Puts the text into the chat's input field as a draft: the person sends it (or not) in Telegram. */
  saveDraft(peer: PeerRef, text: string, o: { replyTo?: number }): Promise<void>;
  /**
   * New messages as Telegram pushes them (its updates), `out` — written by this account; returns how to stop. Only for «ИИ на
   * связи» (1.7.0): updates can be missed over a reconnect, the watcher also asks `tops` every minute.
   */
  onMessage(fn: (chatId: string, m: TgMessage, out: boolean) => void): () => void;
  /** The newest message id of each of these chats (one call to Telegram, up to 100 chats), by chat id. */
  tops(peers: PeerRef[]): Promise<Map<string, number>>;
  close(): Promise<void>;
}

/** Makes a client for these keys and session (empty — a new login). */
export type TgFactory = (o: { apiId: number; apiHash: string; session: string }) => Promise<TgApi>;

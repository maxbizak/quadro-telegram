import bigInt from 'big-integer';
import { Api, Logger, TelegramClient, WebSocketTransport, password } from 'teleproto';
import { NewMessage, type NewMessageEvent } from 'teleproto/events';
import { LogLevel } from 'teleproto/extensions/Logger';
import { StringSession } from 'teleproto/sessions';
import { hostWebSocket, type OpenSocket, type WebSocketLike } from './host-websocket';
import { linksOf } from './links';
import type { AttachmentKind, ChatKind, Downloaded, LoginState, Me, PeerRef, ReadOptions, SearchOptions, TgApi, TgAttachment, TgChat, TgFactory, TgFound, TgMessage } from './types';

// The person's Telegram account through teleproto (MTProto, MIT; the maintained fork of GramJS): like Telegram Web, over WebSocket
// to *.web.telegram.org, opened by the program. The calls used here: signing in (code or QR), dialogs, history, search (one chat or
// all), files — and since 1.6.0 a text message (messages.sendMessage) or a draft (messages.saveDraft). Nothing deletes, edits,
// forwards, reads-out or reacts.

/** teleproto's WebSocket route, through the program's sockets (teleproto picks Telegram Web's addresses itself). */
class ProgramWebSocket extends WebSocketTransport {
  constructor(private readonly open: OpenSocket) {
    super();
  }
  override webSocket(url: string, protocols: string | string[]): WebSocketLike {
    return hostWebSocket(this.open, url, protocols);
  }
}

const CONNECT_MS = 30_000;
/** Below the AI's 60 s for a whole call. */
const CALL_MS = 45_000;

/** The promise, or a TIMEOUT error after `ms`. */
export function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.finally(() => clearTimeout(timer)),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new TgError(`Telegram не ответил за ${Math.round(ms / 1000)} с — попробуйте ещё раз`, 'TIMEOUT')), ms);
      timer.unref?.();
    }),
  ]);
}

export class TgError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

/** Telegram's error codes in words for a person. */
export function tgError(e: unknown): Error {
  const raw = (e as { errorMessage?: string; message?: string })?.errorMessage ?? (e as Error)?.message ?? String(e);
  // teleproto's waits: errorMessage «FLOOD», the seconds in its words («Please wait 40 seconds…», «Slowmode is enabled…»).
  const said = `${raw} ${(e as Error)?.message ?? ''}`;
  const slow = /SLOWMODE_WAIT_(\d+)/.exec(said) ?? /Slowmode is enabled in this chat: wait (\d+) seconds/.exec(said);
  if (slow) return new TgError(`В этом чате медленный режим: следующее сообщение — через ${slow[1]} с`, 'SLOWMODE_WAIT');
  const flood = /FLOOD_WAIT_(\d+)/.exec(said) ?? /(?:A wait of|Please wait) (\d+) seconds/.exec(said);
  if (flood) return new TgError(`Telegram просит подождать ${flood[1]} с — попробуйте позже`, 'FLOOD_WAIT');
  const words: Record<string, string> = {
    PHONE_NUMBER_INVALID: 'Неверный номер телефона: нужен полный номер с кодом страны, например +79991234567',
    PHONE_NUMBER_BANNED: 'Этот номер заблокирован в Telegram',
    PHONE_NUMBER_UNOCCUPIED: 'На этот номер нет аккаунта Telegram',
    PHONE_CODE_INVALID: 'Неверный код',
    PHONE_CODE_EMPTY: 'Введите код из Telegram',
    PHONE_CODE_EXPIRED: 'Код устарел — запросите новый',
    PASSWORD_HASH_INVALID: 'Неверный облачный пароль',
    API_ID_INVALID: 'Неверные api_id или api_hash — проверьте их на my.telegram.org',
    API_ID_PUBLISHED_FLOOD: 'Эти api_id и api_hash заблокированы Telegram — создайте свои на my.telegram.org',
    AUTH_KEY_UNREGISTERED: 'Сессия больше не действует — войдите заново',
    SESSION_REVOKED: 'Сессию закрыли в Telegram — войдите заново',
    USER_DEACTIVATED: 'Аккаунт удалён или заблокирован',
    CHANNEL_PRIVATE: 'Нет доступа к этому чату',
    CHAT_ADMIN_REQUIRED: 'Нет прав на это в чате',
    MSG_ID_INVALID: 'Нет такого сообщения',
    REPLY_MESSAGE_ID_INVALID: 'Нет сообщения, на которое нужно ответить',
    CHAT_WRITE_FORBIDDEN: 'В этот чат писать нельзя: нет прав',
    CHAT_SEND_PLAIN_FORBIDDEN: 'В этом чате нельзя отправлять текст',
    CHAT_RESTRICTED: 'Чат ограничен — писать в него нельзя',
    USER_BANNED_IN_CHANNEL: 'Этому аккаунту запрещено писать в группы и каналы',
    PEER_FLOOD: 'Telegram ограничил отправку с этого аккаунта (похоже на спам) — подождите и не отправляйте много подряд',
    MESSAGE_TOO_LONG: 'Сообщение длиннее, чем позволяет Telegram',
    YOU_BLOCKED_USER: 'Владелец заблокировал этого человека — сообщение не отправить',
    USER_IS_BLOCKED: 'Этот человек заблокировал владельца — сообщение не отправить',
    PRIVACY_PREMIUM_REQUIRED: 'Этот человек принимает сообщения только от Telegram Premium',
  };
  // Paid messages: teleproto says «FORBIDDEN» with the words «…per message, but the `allow_paid_stars`…». Never paid by the AI.
  if (/ALLOW_PAYMENT_REQUIRED|allow_paid_stars/.test(said)) return new TgError('Этот человек берёт плату (звёзды Telegram) за сообщения — такое сообщение отправляет только сам владелец', 'ALLOW_PAYMENT_REQUIRED');
  for (const [code, text] of Object.entries(words)) if (raw.includes(code)) return new TgError(text, code);
  return e instanceof Error ? e : new Error(raw);
}

const iso = (unixSec?: number) => (unixSec ? new Date(unixSec * 1000).toISOString() : undefined);
const str = (v: unknown) => (v == null ? '' : String(v));

export function inputPeer(p: PeerRef): Api.TypeInputPeer {
  if (p.type === 'user') return new Api.InputPeerUser({ userId: bigInt(p.id), accessHash: bigInt(p.accessHash ?? '0') });
  if (p.type === 'chat') return new Api.InputPeerChat({ chatId: bigInt(p.id) });
  return new Api.InputPeerChannel({ channelId: bigInt(p.id), accessHash: bigInt(p.accessHash ?? '0') });
}

function nameOf(e: unknown): string {
  if (e instanceof Api.User) return [e.firstName, e.lastName].filter(Boolean).join(' ') || (e.username ? `@${e.username}` : `id${str(e.id)}`);
  if (e instanceof Api.Chat || e instanceof Api.Channel) return e.title;
  return '';
}

/** Our chat id (as chatOf makes it) of a message's or dialog's peer. */
export function peerChatId(p: unknown): string | null {
  if (p instanceof Api.PeerUser) return str(p.userId);
  if (p instanceof Api.PeerChat) return `-${str(p.chatId)}`;
  if (p instanceof Api.PeerChannel) return `-100${str(p.channelId)}`;
  return null;
}

export function chatOf(entity: unknown, extra: { unread?: number; date?: number } = {}): TgChat | null {
  let kind: ChatKind;
  let peer: PeerRef;
  let id: string;
  let username: string | undefined;
  if (entity instanceof Api.User) {
    kind = entity.bot ? 'bot' : 'user';
    peer = { type: 'user', id: str(entity.id), accessHash: str(entity.accessHash) };
    id = str(entity.id);
    username = entity.username ?? undefined;
  } else if (entity instanceof Api.Chat) {
    kind = 'group';
    peer = { type: 'chat', id: str(entity.id) };
    id = `-${str(entity.id)}`;
  } else if (entity instanceof Api.Channel) {
    kind = entity.megagroup || entity.gigagroup ? 'group' : 'channel';
    peer = { type: 'channel', id: str(entity.id), accessHash: str(entity.accessHash) };
    id = `-100${str(entity.id)}`;
    username = entity.username ?? undefined;
  } else return null;
  return { id, kind, title: nameOf(entity), ...(username ? { username } : {}), ...(extra.unread ? { unread: extra.unread } : {}), ...(extra.date ? { lastAt: iso(extra.date) } : {}), peer };
}

function attachmentsOf(m: Api.Message): TgAttachment[] {
  const media = m.media;
  if (!media || media instanceof Api.MessageMediaEmpty) return [];
  if (media instanceof Api.MessageMediaPhoto) return [{ kind: 'photo', mime: 'image/jpeg', downloadable: !!media.photo }];
  if (media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
    const d = media.document;
    let kind: AttachmentKind = 'document';
    let name: string | undefined;
    for (const a of d.attributes) {
      if (a instanceof Api.DocumentAttributeFilename) name = a.fileName;
      if (a instanceof Api.DocumentAttributeVideo) kind = 'video';
      if (a instanceof Api.DocumentAttributeAudio) kind = a.voice ? 'voice' : 'audio';
      if (a instanceof Api.DocumentAttributeSticker) kind = 'sticker';
    }
    if (kind === 'document' && d.mimeType.startsWith('image/')) kind = 'image';
    return [{ kind, ...(name ? { name } : {}), mime: d.mimeType, size: Number(str(d.size)), downloadable: true }];
  }
  if (media instanceof Api.MessageMediaWebPage) {
    const w = media.webpage;
    if (w instanceof Api.WebPage) return [{ kind: 'webpage', url: w.url, ...(w.title ? { title: w.title } : {}), ...(w.description ? { description: w.description.slice(0, 500) } : {}), downloadable: !!w.photo }];
    return 'url' in w && typeof w.url === 'string' ? [{ kind: 'webpage', url: w.url, downloadable: false }] : [];
  }
  if (media instanceof Api.MessageMediaContact) return [{ kind: 'contact', title: [media.firstName, media.lastName].filter(Boolean).join(' '), description: media.phoneNumber ? 'есть номер телефона' : '', downloadable: false }];
  if (media instanceof Api.MessageMediaGeo || media instanceof Api.MessageMediaVenue || media instanceof Api.MessageMediaGeoLive) return [{ kind: 'location', downloadable: false }];
  if (media instanceof Api.MessageMediaPoll) return [{ kind: 'poll', title: media.poll.question.text, downloadable: false }];
  return [{ kind: 'other', title: media.className, downloadable: false }];
}

/** A service message in a few words. */
function serviceText(action: Api.TypeMessageAction): string {
  const words: Record<string, string> = {
    MessageActionChatAddUser: 'добавил участника',
    MessageActionChatDeleteUser: 'участник вышел',
    MessageActionChatJoinedByLink: 'вошёл по ссылке',
    MessageActionChatEditTitle: 'сменил название',
    MessageActionChatEditPhoto: 'сменил фото',
    MessageActionPinMessage: 'закрепил сообщение',
    MessageActionChatCreate: 'создал группу',
    MessageActionChannelCreate: 'создал канал',
    MessageActionPhoneCall: 'звонок',
    MessageActionPaymentSent: 'оплата',
    MessageActionGiftPremium: 'подарок Premium',
  };
  return words[action.className] ?? action.className.replace(/^MessageAction/, '');
}

export function messageOf(m: Api.TypeMessage): TgMessage | null {
  if (m instanceof Api.MessageEmpty) return null;
  const sender = (m as Api.Message).sender as unknown;
  const from = sender ? { id: str((sender as { id?: unknown }).id), name: nameOf(sender), ...((sender as { username?: string }).username ? { username: (sender as { username: string }).username } : {}) } : null;
  const base = { id: m.id, date: iso(m.date) ?? '', from, replyTo: m.replyTo instanceof Api.MessageReplyHeader ? m.replyTo.replyToMsgId : undefined };
  if (m instanceof Api.MessageService) return { ...base, text: '', links: [], attachments: [], service: serviceText(m.action) };
  const msg = m as Api.Message;
  const buttons: string[] = [];
  if (msg.replyMarkup instanceof Api.ReplyInlineMarkup)
    for (const row of msg.replyMarkup.rows) for (const b of row.buttons) if (b.type instanceof Api.InlineButtonTypeUrl || b.type instanceof Api.InlineButtonTypeUrlAuth) buttons.push(b.type.url);
  const attachments = attachmentsOf(msg);
  const links = linksOf(msg.message ?? '', (msg.entities ?? []).map((e) => ({ kind: e.className, offset: e.offset, length: e.length, url: (e as { url?: string }).url })), [...buttons, ...attachments.flatMap((a) => (a.url ? [a.url] : []))]);
  const fwd = msg.fwdFrom;
  return {
    ...base,
    ...(msg.editDate ? { editDate: iso(msg.editDate) } : {}),
    text: msg.message ?? '',
    links,
    attachments,
    ...(fwd ? { forwardedFrom: fwd.fromName ?? (fwd.postAuthor || 'переслано') } : {}),
    ...(msg.groupedId ? { groupId: str(msg.groupedId) } : {}),
  };
}

export interface ClientOptions {
  apiId: number;
  apiHash: string;
  session: string;
  openSocket: OpenSocket;
}

export async function mtprotoClient(o: ClientOptions): Promise<TgApi> {
  const client = new TelegramClient(new StringSession(o.session), o.apiId, o.apiHash, {
    transport: new ProgramWebSocket(o.openSocket),
    connectionRetries: 3,
    requestRetries: 2,
    floodSleepThreshold: 15,
    deviceModel: 'Quadro Hub',
    systemVersion: 'Windows',
    appVersion: '1.0',
    langCode: 'ru',
    systemLangCode: 'ru',
    baseLogger: new Logger(LogLevel.NONE),
  });
  // A failed connection may come back as `false` (GramJS, and its calls then waited for ever): no link — say so, stop its loops.
  let ok = false;
  try {
    ok = (await within(client.connect(), CONNECT_MS)) !== false && !!client.connected;
  } catch (e) {
    await client.destroy().catch(() => undefined);
    throw tgError(e);
  }
  if (!ok) {
    await client.destroy().catch(() => undefined);
    throw new TgError('Нет связи с Telegram — проверьте интернет и попробуйте снова', 'OFFLINE');
  }
  let alive = true;
  let login: { phone: string; hash: string } | null = null;

  const passwordHint = async (): Promise<LoginState> => {
    const pwd = await client.invoke(new Api.account.GetPassword());
    return { step: 'password', ...(pwd.hint ? { hint: pwd.hint } : {}) };
  };
  const guard = async <T>(fn: () => Promise<T>, ms = CALL_MS): Promise<T> => {
    if (!alive) throw new TgError('Соединение с Telegram прервано — повторите', 'OFFLINE');
    try {
      return await within(fn(), ms);
    } catch (e) {
      const err = tgError(e);
      // A call that never came back or a dropped link: this client is done, the service makes a new one.
      if (err instanceof TgError && (err.code === 'TIMEOUT' || err.code === 'OFFLINE')) alive = false;
      if (/disconnected|Not connected|closed/i.test(err.message)) alive = false;
      throw err;
    }
  };

  const api: TgApi = {
    alive: () => alive && !!client.connected,
    authorized: () => guard(() => client.checkAuthorization()),
    me: () =>
      guard(async () => {
        const me = await client.getMe();
        return { id: str(me.id), name: nameOf(me), ...(me.username ? { username: me.username } : {}) } satisfies Me;
      }),
    sendCode: (phone) =>
      guard(async () => {
        const r = await client.sendCode({ apiId: o.apiId, apiHash: o.apiHash }, phone);
        login = { phone, hash: r.phoneCodeHash };
        return { step: 'code', viaApp: r.isCodeViaApp };
      }),
    signIn: (code) =>
      guard(async () => {
        if (!login) throw new TgError('Сначала запросите код', 'NO_CODE');
        try {
          const r = await client.invoke(new Api.auth.SignIn({ phoneNumber: login.phone, phoneCodeHash: login.hash, phoneCode: code }));
          if (r instanceof Api.auth.AuthorizationSignUpRequired) throw new TgError('На этот номер нет аккаунта Telegram', 'SIGN_UP');
          login = null;
          return { step: 'done' };
        } catch (e) {
          if (str((e as { errorMessage?: string }).errorMessage).includes('SESSION_PASSWORD_NEEDED')) return passwordHint();
          throw e;
        }
      }),
    checkPassword: (pass) =>
      guard(async () => {
        const pwd = await client.invoke(new Api.account.GetPassword());
        await client.invoke(new Api.auth.CheckPassword({ password: await password.computeCheck(pwd, pass) }));
        login = null;
        return { step: 'done' };
      }),
    qrLogin: async (q) => {
      // Not under `guard`: it waits for the person as long as they need (each code lives about 30 s, a new one follows).
      if (!alive) throw new TgError('Соединение с Telegram прервано — повторите', 'OFFLINE');
      let wrong = false;
      try {
        await client.signInUserWithQrCode(
          { apiId: o.apiId, apiHash: o.apiHash },
          {
            qrCode: async ({ token, expires }) => q.onQr(`tg://login?token=${Buffer.from(token).toString('base64url')}`, expires * 1000),
            password: async (hint) => {
              const p = await q.password({ ...(hint ? { hint } : {}), wrong });
              wrong = true;
              return p;
            },
            onError: async (e) => {
              // A wrong password: asked again (the screen says it was wrong). Anything else: stop.
              if (/PASSWORD_HASH_INVALID/.test(String((e as { errorMessage?: string }).errorMessage ?? e.message))) return false;
              return true;
            },
            abortSignal: q.signal,
          },
        );
        login = null;
      } catch (e) {
        throw tgError(e);
      }
    },
    logOut: () =>
      guard(async () => {
        await client.invoke(new Api.auth.LogOut());
      }),
    session: () => String(client.session.save()),
    chats: (limit) =>
      guard(async () => {
        const dialogs = await client.getDialogs({ limit });
        const out: TgChat[] = [];
        for (const d of dialogs) {
          const c = chatOf(d.entity, { unread: d.unreadCount, date: d.date });
          if (c) out.push(c);
        }
        return out;
      }),
    read: (peer, r: ReadOptions) =>
      guard(async () => {
        const list = await client.getMessages(inputPeer(peer), {
          limit: r.limit,
          reverse: true,
          ...(r.afterId ? { offsetId: r.afterId } : { offsetDate: Math.floor(r.fromMs / 1000) }),
        });
        const out: TgMessage[] = [];
        for (const m of list) {
          const t = (m.date ?? 0) * 1000;
          if (t < r.fromMs) continue;
          if (t > r.toMs) break;
          const x = messageOf(m);
          if (x) out.push(x);
        }
        return out;
      }),
    search: (peer, query, s: SearchOptions) =>
      guard(async () => {
        const list = await client.getMessages(inputPeer(peer), { search: query, limit: s.limit, ...(s.toMs ? { offsetDate: Math.floor(s.toMs / 1000) } : {}) });
        return list.flatMap((m) => {
          if (s.fromMs && (m.date ?? 0) * 1000 < s.fromMs) return [];
          const x = messageOf(m);
          return x ? [x] : [];
        });
      }),
    searchAll: (query, s: SearchOptions) =>
      guard(async () => {
        // messages.searchGlobal (no chat): private chats, groups and channels of the account, each message with its chat.
        const list = await client.getMessages(undefined, { search: query, limit: s.limit, ...(s.toMs ? { offsetDate: Math.floor(s.toMs / 1000) } : {}) });
        const out: TgFound[] = [];
        for (const m of list) {
          if (s.fromMs && (m.date ?? 0) * 1000 < s.fromMs) continue;
          const chat = chatOf((m as unknown as { chat?: unknown }).chat);
          const message = messageOf(m);
          if (chat && message) out.push({ chat, message });
        }
        return out;
      }),
    message: (peer, id) =>
      guard(async () => {
        const [m] = await client.getMessages(inputPeer(peer), { ids: [id] });
        return m ? messageOf(m) : null;
      }),
    send: (peer, text, s) =>
      guard(async () => {
        // The text as it is (parseMode false): what the AI wrote is what the chat gets, no Markdown turned into formatting.
        const m = await client.sendMessage(inputPeer(peer), { message: text, parseMode: false, ...(s.replyTo ? { replyTo: s.replyTo } : {}) });
        return { id: m.id, date: iso(m.date) ?? new Date().toISOString() };
      }),
    draft: (peer) =>
      guard(async () => {
        const r = await client.invoke(new Api.messages.GetPeerDialogs({ peers: [inputPeer(peer)] }));
        const d = r.dialogs[0];
        const draft = d instanceof Api.Dialog ? d.draft : undefined;
        return draft instanceof Api.DraftMessage ? draft.message : '';
      }),
    saveDraft: (peer, text, s) =>
      guard(async () => {
        await client.invoke(new Api.messages.SaveDraft({ peer: inputPeer(peer), message: text, ...(s.replyTo ? { replyTo: new Api.InputReplyToMessage({ replyToMsgId: s.replyTo }) } : {}) }));
      }),
    download: (peer, id, d) =>
      guard(async () => {
        const [m] = await client.getMessages(inputPeer(peer), { ids: [id] });
        if (!(m instanceof Api.Message) || !m.media) return null;
        const [att] = attachmentsOf(m);
        if (!att) return null;
        let media: Api.TypeMessageMedia = m.media;
        let kind: AttachmentKind = att.kind;
        // A link preview's picture.
        if (media instanceof Api.MessageMediaWebPage && media.webpage instanceof Api.WebPage && media.webpage.photo) {
          media = new Api.MessageMediaPhoto({ photo: media.webpage.photo });
          kind = 'photo';
        }
        const thumbs = media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document ? (media.document.thumbs ?? []) : [];
        if (d.thumb) {
          if (!thumbs.length) return null;
          const bytes = await client.downloadMedia(media, { thumb: thumbs.length - 1 });
          return Buffer.isBuffer(bytes) ? { bytes, mime: 'image/jpeg', name: `${id}-preview.jpg`, kind: 'photo' } : null;
        }
        if (att.size && att.size > d.maxBytes) throw new TgError(`Файл ${Math.round(att.size / 1048576)} МБ — больше предела ${Math.round(d.maxBytes / 1048576)} МБ`, 'TOO_LARGE');
        const bytes = await client.downloadMedia(media, {});
        if (!Buffer.isBuffer(bytes)) return null;
        const mime = kind === 'photo' ? 'image/jpeg' : (att.mime ?? 'application/octet-stream');
        return { bytes, mime, name: att.name ?? `${id}${kind === 'photo' ? '.jpg' : ''}`, kind } satisfies Downloaded;
      }),
    onMessage: (fn) => {
      // teleproto's updates (its update manager catches up after a reconnect by pts); errors never leave the handler.
      const event = new NewMessage({});
      const handler = async (e: NewMessageEvent) => {
        try {
          const m = e.message;
          const chatId = peerChatId(m.peerId);
          if (!chatId) return;
          // The sender's name: from the update's entities, else one lookup — not waited for long.
          await within(m.getSender(), 10_000).catch(() => undefined);
          const x = messageOf(m);
          if (x) fn(chatId, x, !!m.out);
        } catch {
          // A message that cannot be read here: the watcher's minute check takes it from the history.
        }
      };
      client.addEventHandler(handler, event);
      return () => {
        try {
          client.removeEventHandler(handler, event);
        } catch {
          // a destroyed client
        }
      };
    },
    tops: (peers) =>
      guard(async () => {
        const out = new Map<string, number>();
        if (!peers.length) return out;
        // messages.getPeerDialogs: exactly these chats (archived ones too), each with its top message — one call.
        const r = await client.invoke(new Api.messages.GetPeerDialogs({ peers: peers.slice(0, 100).map((p) => inputPeer(p)) }));
        for (const d of r.dialogs) {
          const id = d instanceof Api.Dialog ? peerChatId(d.peer) : null;
          if (id && d instanceof Api.Dialog) out.set(id, d.topMessage);
        }
        return out;
      }),
    close: async () => {
      alive = false;
      await client.destroy().catch(() => undefined);
    },
  };
  return api;
}

export const mtprotoFactory =
  (openSocket: OpenSocket): TgFactory =>
  (o) =>
    mtprotoClient({ ...o, openSocket });

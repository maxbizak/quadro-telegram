import { describe, expect, it } from 'vitest';
import * as tl from 'teleproto/errors';
import { tgError } from '../pc/mtproto';

// Telegram's refusals of telegram_send in words for the AI and the person — made with teleproto's own error classes, so the
// words match what the library really says (its waits come as «FLOOD» with the seconds in English, paid messages as «FORBIDDEN»).

type ErrorClass = new (a: { request?: unknown; capture?: string }) => Error;
const make = (name: string, capture?: string) => new ((tl as unknown as Record<string, ErrorClass>)[name]!)({ ...(capture ? { capture } : {}) });

describe('Telegram’s refusals in words', () => {
  it('waits: a flood wait and a chat’s slow mode, with their seconds', () => {
    expect(tgError(make('FloodWaitError', '40'))).toMatchObject({ code: 'FLOOD_WAIT', message: 'Telegram просит подождать 40 с — попробуйте позже' });
    expect(tgError(make('SlowModeWaitError', '30'))).toMatchObject({ code: 'SLOWMODE_WAIT', message: 'В этом чате медленный режим: следующее сообщение — через 30 с' });
  });

  it('a chat closed for writing, a block either way, spam limits, paid messages', () => {
    expect(tgError(make('ChatWriteForbiddenError'))).toMatchObject({ code: 'CHAT_WRITE_FORBIDDEN' });
    expect(tgError(make('YouBlockedUserError'))).toMatchObject({ code: 'YOU_BLOCKED_USER' });
    expect(tgError(make('UserIsBlockedError'))).toMatchObject({ code: 'USER_IS_BLOCKED' });
    expect(tgError(make('PeerFloodError')).message).toMatch(/похоже на спам/);
    expect(tgError(make('AllowPaymentRequiredError', '10'))).toMatchObject({ code: 'ALLOW_PAYMENT_REQUIRED', message: expect.stringMatching(/только сам владелец/) });
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// «Работает без интернета» (offline, kernel §12у): Telegram works partly — the exports of Telegram Desktop, «Доступ для ИИ»,
// «Работы» and the journal are on the PC; signing in and the account's chats need the network (the screen says so: useOnline).
const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'manifest.json'), 'utf8')) as { offline?: string; parts: Record<string, unknown> };

describe('manifest', () => {
  it('offline partial: the exports and the ledger work without the network, the account does not', () => {
    expect(manifest.offline).toBe('partial');
    expect(manifest.parts.server).toBeUndefined();
  });
});

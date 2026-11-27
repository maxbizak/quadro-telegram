declare module '*/listen.mjs' {
  export interface Line {
    v: 1;
    at: string;
    chat: { id: string; title: string; kind: string };
    from: { name: string; username?: string };
    id: number;
    text: string;
    attachments: string[];
    replyTo?: number;
    write?: boolean;
  }
  export const LISTEN: { file: string; rotated: string; alive: string; pollMs: number; groupMs: number; maxChars: number; staleMs: number; staleEveryMs: number; staleConfirmMs: number; retries: number; retryMs: number; connectMs: number };
  export const HEAD: string;
  export const FOOT: string;
  export const NO_WRITE: string;
  export const STALE: string;
  export function clean(text: unknown): string;
  export function hhmm(iso: string, offsetMin?: number): string;
  export function entry(l: Line, offsetMin?: number): string;
  export function delivery(lines: Line[], o?: { maxChars?: number; offsetMin?: number }): string;
  export function readNew(dir: string, cur: { pos: number; ino: number | null }): { lines: Line[]; pos: number; ino: number | null };
  export function aliveOk(dir: string, now?: number): boolean;
  export function lockPath(socket: string): string;
  export function takeLock(socket: string, pid?: number): boolean;
  export function dropLock(socket: string, pid?: number): void;
  export function deliver(socket: string, token: string, content: string, o?: { timeoutMs?: number }): Promise<void>;
  export function deliverRetry(socket: string, token: string, content: string, o?: { timeoutMs?: number; retries?: number; retryMs?: number }): Promise<void>;
  export function listen(o: {
    dir: string;
    socket: string;
    token: string;
    say?: (text: string) => void;
    now?: () => number;
    offsetMin?: number;
    pollMs?: number;
    staleConfirmMs?: number;
    groupMs?: number;
    retries?: number;
    retryMs?: number;
    timeoutMs?: number;
  }): { stop(): void; tick(): Promise<void>; ready: Promise<void> };
}

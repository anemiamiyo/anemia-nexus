declare module 'proper-lockfile' {
  export interface RetryOptions {
    retries?: number;
    factor?: number;
    minTimeout?: number;
    maxTimeout?: number;
    randomize?: boolean;
  }

  export interface LockOptions {
    stale?: number;
    update?: number;
    retries?: number | RetryOptions;
    realpath?: boolean;
    lockfilePath?: string;
    onCompromised?: (error: Error) => void;
  }

  export function lock(file: string, options?: LockOptions): Promise<() => Promise<void>>;
  export function lockSync(file: string, options?: Omit<LockOptions, 'update'>): () => void;
  export function unlock(file: string, options?: LockOptions): Promise<void>;
  export function unlockSync(file: string, options?: Omit<LockOptions, 'update'>): void;
  export function check(file: string, options?: { stale?: number }): Promise<boolean>;
  export function checkSync(file: string, options?: { stale?: number }): boolean;

  const defaultExport: {
    lock: typeof lock;
    lockSync: typeof lockSync;
    unlock: typeof unlock;
    unlockSync: typeof unlockSync;
    check: typeof check;
    checkSync: typeof checkSync;
  };
  export default defaultExport;
}

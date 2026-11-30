export interface DecryptorOptions {
  threads?: number;
  queue?: number;
  deadlineMs?: number;
  memoryMiB?: number;
  modules?: number;
  fuel?: number;
}

export const available: boolean;
export function engineName(): string;
export function configure(options?: DecryptorOptions): void;
export function compileModule(wasm: Buffer): Promise<number>;
export function decrypt(moduleId: number, input: Buffer, nonceBytes: number): Promise<Buffer>;

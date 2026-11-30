import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 按文件键合并待执行增量更新，分批且限制并发，避免文件监听事件连续触发大量读取。
 * 尚未执行的同键任务以后一次为准；处理期间的新事件仍需留给后续批次，不能在完成时顺手清掉。
 * 此队列不替代 registerTodo 的全量刷新串行控制；dispose 清理待执行任务，但不强制中断已经运行的 Promise。
 */
export interface TodoUpdateQueueOptions {
  readonly delayMs?: number;
  readonly batchDelayMs?: number;
  readonly batchSize?: number;
  readonly concurrency?: number;
  readonly onError?: (key: string, error: unknown) => void;
}

interface PendingUpdate<T> {
  readonly key: string;
  readonly value: T;
  readonly priority: number;
  readonly sequence: number;
}

const MAX_PENDING = 512;

/** 只在事件积压时写临时分页。用连续页号定位，内存无需保存溢出路径清单。 */
class OverflowPages<T> {
  private directory: string | undefined;
  private readPage = 0;
  private writePage = 0;

  get hasPages(): boolean { return this.readPage < this.writePage; }

  append(items: PendingUpdate<T>[]): void {
    this.directory ??= mkdtempSync(join(tmpdir(), 'catlas-todo-'));
    const file = join(this.directory, String(this.writePage));
    writeFileSync(file, JSON.stringify(items.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence)), { mode: 0o600 });
    this.writePage++;
  }

  take(): PendingUpdate<T>[] {
    const file = join(this.directory!, String(this.readPage));
    const items: PendingUpdate<T>[] = JSON.parse(readFileSync(file, 'utf8'));
    unlinkSync(file);
    this.readPage++;
    return items;
  }

  dispose(): void {
    if (!this.directory) return;
    rmSync(this.directory, { recursive: true, force: true });
    this.directory = undefined;
    this.readPage = this.writePage = 0;
  }
}

/** 内存保留当前接收页和正在处理的页，每页最多 512 条。 */
export class TodoUpdateQueue<T extends boolean | string> {
  private readonly pending = new Map<string, PendingUpdate<T>>();
  private readonly overflow = new OverflowPages<T>();
  private reading: PendingUpdate<T>[] = [];
  private storageErrorReported = false;
  private readonly idleResolvers = new Set<() => void>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private processing = false;
  private disposed = false;
  private sequence = 0;

  public constructor(
    private readonly processUpdate: (key: string, value: T) => Promise<void>,
    private readonly options: TodoUpdateQueueOptions = {},
  ) {}

  public enqueue(key: string, value: T, priority = 0): void {
    if (this.disposed) return;
    if (this.pending.size >= MAX_PENDING && !this.pending.has(key)) {
      try {
        this.overflow.append([...this.pending.values()]);
      } catch (error) {
        this.reportStorageError(key, error);
        return;
      }
      this.pending.clear();
    }
    this.pending.set(key, { key, value, priority, sequence: ++this.sequence });
    this.schedule(priority > 0 ? 0 : this.options.delayMs ?? 120);
  }

  private get hasWork(): boolean {
    return this.pending.size > 0 || this.reading.length > 0 || this.overflow.hasPages;
  }

  private reportStorageError(key: string, error: unknown): void {
    if (this.storageErrorReported) return;
    this.storageErrorReported = true;
    this.options.onError?.(key, error);
  }

  public async whenIdle(): Promise<void> {
    if (!this.processing && this.timer === undefined && !this.hasWork) return;
    await new Promise<void>((resolve) => this.idleResolvers.add(resolve));
  }

  public dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.pending.clear();
    this.reading = [];
    this.overflow.dispose();
    this.resolveIdle();
  }

  private schedule(delay: number): void {
    if (this.processing || this.timer !== undefined || this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.drain();
    }, delay);
  }

  private async drain(): Promise<void> {
    if (this.processing || this.disposed) return;
    this.processing = true;
    let retry = false;
    try {
      if (!this.reading.length && this.overflow.hasPages) this.reading = this.overflow.take();
      const fromDisk = this.reading.length > 0;
      const limit = this.options.batchSize ?? 8;
      const batch = fromDisk ? this.reading.splice(0, limit) : [...this.pending.values()]
        .sort((left, right) => right.priority - left.priority || left.sequence - right.sequence)
        .slice(0, limit);
      if (!fromDisk) for (const item of batch) this.pending.delete(item.key);
      await this.runBatch(fromDisk ? batch.filter(item => !this.pending.has(item.key)) : batch);
      if (!this.overflow.hasPages) this.overflow.dispose();
      this.storageErrorReported = false;
    } catch (error) {
      retry = true;
      this.reportStorageError('临时事件队列', error);
    } finally {
      this.processing = false;
      if (this.hasWork) this.schedule(retry ? 1000 : this.reading.length || this.overflow.hasPages ? 0 : this.options.batchDelayMs ?? 50);
      else this.resolveIdle();
    }
  }

  private async runBatch(batch: readonly PendingUpdate<T>[]): Promise<void> {
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (!this.disposed && cursor < batch.length) {
        const item = batch[cursor];
        cursor += 1;
        if (item === undefined) return;
        try {
          await this.processUpdate(item.key, item.value);
        } catch (error) {
          this.options.onError?.(item.key, error);
        }
      }
    };
    const concurrency = Math.max(1, Math.min(this.options.concurrency ?? 2, batch.length));
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
  }

  private resolveIdle(): void {
    if (this.processing || this.timer !== undefined || this.hasWork) return;
    for (const resolve of this.idleResolvers) resolve();
    this.idleResolvers.clear();
  }
}
